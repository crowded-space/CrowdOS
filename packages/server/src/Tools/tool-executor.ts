import fsp from "node:fs/promises";
import path from "node:path";
import { Guard } from "./safety/guard.js";
import { toolRegistry, resolveToolRoot } from "./tool-registry.js";
import { validateAndCoerceToolArgs } from "./tool-arg-validator.js";
import { skillsGate } from "../Skills/skills-gate.js";
import { timeAsync, recordTiming } from "../shared/core/perf-metrics.js";
import type { ToolResult, ToolExecutionContext, ToolEffectClass } from "./tool-types.js";
import { ToolTimeoutError } from "./tool-types.js";
import { approvalGate, APPROVAL_REUSABLE_TTL_MS } from "../Approvals/approval-gate.js";
import { runsGate } from "../Runs/runs-gate.js";

/**
 * PERF-8 static read/write classifier. Registration metadata (ToolDefinition /
 * CrowdToolMetadata `effectClass`) wins; otherwise this name map applies;
 * unknown tools default conservatively to 'write' (serialized).
 */
const STATIC_TOOL_EFFECT_CLASSES: Record<string, ToolEffectClass> = {
  read_file: "read",
  list_directory: "read",
  grep_files: "read",
  glob_files: "read",
  web_search: "read",
  search_all_channels: "read",
  open_memory: "read",
  open_detail: "read",
  load_skill: "read",
  query_database: "read",
  write_file: "write",
  edit_file: "write",
  delete_file: "write",
  remember: "write",
  discard_memory_from_context: "write",
  lock_in: "write",
  lock_out: "write",
  execute_bash: "side-effect",
  execute_safe: "side-effect",
  system_scheduler: "side-effect",
};

export function classifyToolEffect(toolName: string, def?: { effectClass?: ToolEffectClass }): ToolEffectClass {
  if (def?.effectClass) return def.effectClass;
  return STATIC_TOOL_EFFECT_CLASSES[toolName] ?? "write";
}

export interface BatchedToolCall {
  toolId: string;
  args: Record<string, unknown>;
  callId?: string;
}

const DEFAULT_MAX_PARALLEL_READS = 4;

/**
 * §31 stateless workers: tools that durably mutate private agent memory.
 *
 * A worker is defined as stateless — "no private memory carried between
 * tasks". Suppressing only the reflection note (BaseRuntime) left the `remember`
 * TOOL reachable, so a worker could still write a permanent note and the tier
 * rule would hold on one path and leak on another. Authorization is enforced
 * here, where every other tool rule is enforced, so the guarantee is total.
 */
const MEMORY_WRITE_TOOL_IDS: ReadonlySet<string> = new Set<string>([
  "remember",
  "discard_memory_from_context",
]);

// Approval fallback poll (one DB getById per tick while a run waits, up to ~5min).
// Slow on purpose: the broker event is the fast path, this is only the fallback.
const APPROVAL_FALLBACK_POLL_INITIAL_MS = 1000;
const APPROVAL_FALLBACK_POLL_MAX_MS = 5000;

type ApprovalRow = Awaited<ReturnType<typeof approvalGate.getById>>;

// Hybrid event-driven + bounded-poll approval wait — shared by the bash and FS
// approval paths (one implementation, both get the broker fast path). Holds 1
// run-worker slot while waiting (suspend-and-resume would fix that but is a
// bigger redesign — skipped); broker 'approval.decided' is the fast path, DB
// fallback poll runs 1s→5s backoff so a 5min wait costs ~10² queries, not ~10³.
function waitForApprovalDecision(opts: {
  pendingId: string;
  pendingTtl: number;
  startWait: number;
  abortSignal?: AbortSignal;
  partialCtx: unknown;
  onPoll?: () => void;
  agentDb?: unknown;
  runWithDb?: (db: unknown, fn: () => Promise<ApprovalRow>) => Promise<ApprovalRow>;
}): Promise<{ row: ApprovalRow; fromBroker: boolean }> {
  const { pendingId, pendingTtl, startWait, abortSignal, partialCtx, onPoll, agentDb, runWithDb } = opts;
  const readApproval = (): Promise<ApprovalRow> =>
    agentDb && runWithDb
      ? runWithDb(agentDb, () => approvalGate.getById(pendingId))
      : approvalGate.getById(pendingId);
  let settled = false;
  let off: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pollBackoff = APPROVAL_FALLBACK_POLL_INITIAL_MS;

  const cleanup = () => {
    settled = true;
    if (off) try { off(); } catch {}
    if (timer) clearTimeout(timer);
  };

  return new Promise<{ row: ApprovalRow; fromBroker: boolean }>((resolve) => {
    if (abortSignal?.aborted) {
      resolve({ row: null, fromBroker: false });
      return;
    }
    const onAbort = () => {
      cleanup();
      resolve({ row: null, fromBroker: false });
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    // Primary: broker event for this approvalId
    const tryAttachBroker = async () => {
      try {
        const brokerEvt = (partialCtx as { broker?: { on?: (t: string, cb: (p: any) => void) => string | void; off?: (t: string, id: string | (() => void)) => void } })?.broker as any;
        const globalMod = brokerEvt?.on ? null : await import("../shared/sockets/register-socket-server.js").then(m => (m as unknown as { globalBroker?: any }).globalBroker).catch(() => null);
        const evtBroker = brokerEvt?.on ? brokerEvt : (globalMod as any);
        // Shared instance for the fast-path subscription: subscribing
        // on a fresh EventBroker would never see the decision event.
        // No shared broker → poll-only (no orphan subscription).
        const sharedMod = !evtBroker?.on ? await import("../EventBroker/event-broker-gate.js").then(m => (m as any).getSharedBroker?.() ?? null).catch(() => null) : null;
        const targetBroker = evtBroker?.on ? evtBroker : (sharedMod as any)?.on ? sharedMod : null;
        if (targetBroker && typeof targetBroker.on === 'function') {
          const handler = (payload: any) => {
            const pid =
              payload?.payload?.approvalId ?? payload?.payload?.id ??
              payload?.approvalId ?? payload?.id ?? payload?.eventId;
            if (pid !== pendingId) return;
            if (settled) return;
            cleanup();
            abortSignal?.removeEventListener('abort', onAbort);
            readApproval().then(r => resolve({ row: r, fromBroker: true })).catch(() => resolve({ row: null, fromBroker: true }));
          };
          try {
            const subId = targetBroker.on('approval.decided', undefined, handler as any);
            off = () => {
              try {
                if (typeof targetBroker.off === 'function') {
                  if (typeof subId === 'string') targetBroker.off(subId);
                }
              } catch {}
            };
          } catch {
            // fallback to poll only
          }
        }
      } catch {}
    };
    void tryAttachBroker();

    // Fallback: exponential poll (starts 1s, ×1.6 to max 5s)
    const poll = async () => {
      if (settled) return;
      if (abortSignal?.aborted) {
        cleanup();
        resolve({ row: null, fromBroker: false });
        return;
      }
      // ponytail: sweeper-only expiry — executor never writes expire, resolves locally and lets sweeper persist.
      if (Date.now() - startWait > pendingTtl + 2000) {
        const after = await readApproval().catch(() => null);
        cleanup();
        abortSignal?.removeEventListener('abort', onAbort);
        resolve({
          row: after && after.status !== "pending" ? after : after ? ({ ...after, status: "expired" as const } as ApprovalRow) : null,
          fromBroker: false,
        });
        return;
      }
      const current = await readApproval().catch(() => null);
      onPoll?.();
      if (!current) {
        cleanup();
        abortSignal?.removeEventListener('abort', onAbort);
        resolve({ row: null, fromBroker: false });
        return;
      }
      if (current.status === 'approved' || current.status === 'denied' || current.status === 'expired') {
        cleanup();
        abortSignal?.removeEventListener('abort', onAbort);
        resolve({ row: current, fromBroker: false });
        return;
      }
      if (current.expiresAt && Date.now() >= new Date(current.expiresAt).getTime()) {
        cleanup();
        abortSignal?.removeEventListener('abort', onAbort);
        resolve({ row: { ...current, status: 'expired' as const } as ApprovalRow, fromBroker: false });
        return;
      }
      timer = setTimeout(poll, pollBackoff);
      pollBackoff = Math.min(APPROVAL_FALLBACK_POLL_MAX_MS, Math.round(pollBackoff * 1.6));
    };
    // Kick first poll quickly then backoff
    timer = setTimeout(poll, APPROVAL_FALLBACK_POLL_INITIAL_MS);
    // Also hard TTL guard
    setTimeout(() => {
      if (settled) return;
      poll();
    }, pendingTtl + 2500).unref?.();
  });
}

/**
 * Route ToolExecutor approval pause/resume transitions through stateGate
 * (CrowdOS §28 Invariant #1) so `run.status_changed` (`waiting_for_approval`
 * <-> `running`) reaches subscribed clients immediately.
 */
async function transitionRunForApproval(
  runId: string,
  to: "waiting_for_approval" | "running",
  reason: string,
  partialCtx: Partial<ToolExecutionContext> | undefined,
  workspaceId: string | null | undefined,
): Promise<void> {
  try {
    const { stateGate } = await import("../State/state-gate.js");
    const { getSharedBroker } = await import("../EventBroker/event-broker-gate.js");
    const { globalBroker } = await import("../shared/sockets/register-socket-server.js").catch(() => ({ globalBroker: null }));
    const broker =
      ((partialCtx as unknown as { broker?: unknown })?.broker as any) ??
      (globalBroker as any) ??
      (getSharedBroker() as any) ??
      null;
    await stateGate.applyRunTransition({
      runId,
      to,
      reason,
      broker,
      workspaceId: workspaceId ?? null,
    });
  } catch (terr: any) {
    console.warn(`[ToolExecutor] transition to ${to} failed for run ${runId}:`, terr?.message ?? terr);
  }
}

async function runBoundedPool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      await worker(item);
    }
  });
  await Promise.all(runners);
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export class ToolExecutor {
  static async execute(
    agentId: string,
    toolId: string,
    args: any,
    partialCtx?: Partial<ToolExecutionContext>
  ): Promise<ToolResult> {
    const instance = new ToolExecutor();
    return timeAsync(`tool.execute:${toolId}`, () => instance.execute(agentId, toolId, args, partialCtx));
  }

  /**
   * PERF-8 batch scheduling. TOOL_RWP !== 'false': read-classified calls run
   * concurrently (bounded) while write/side-effect calls run sequentially in
   * their original relative order; the results array is always in request
   * order. TOOL_RWP === 'false': legacy all-or-nothing — a batch parallelizes
   * only when EVERY call is read-classified, otherwise fully serial.
   */
  static async executeBatch(
    agentId: string,
    calls: BatchedToolCall[],
    partialCtx?: Partial<ToolExecutionContext>
  ): Promise<ToolResult[]> {
    const results: ToolResult[] = new Array(calls.length);
    if (calls.length === 0) return results;

    const runOne = (index: number): Promise<ToolResult> => {
      const call = calls[index];
      const callCtx = call.callId ? { ...partialCtx, callId: call.callId } : partialCtx;
      return ToolExecutor.execute(agentId, call.toolId, call.args, callCtx);
    };

    const classes = calls.map((c) => classifyToolEffect(c.toolId, toolRegistry.get(c.toolId)));

    if (process.env.TOOL_RWP === "false") {
      const legacyParallel = calls.length > 1 && classes.every((k) => k === "read");
      if (legacyParallel) {
        return Promise.all(calls.map((_, i) => runOne(i)));
      }
      for (let i = 0; i < calls.length; i++) {
        results[i] = await runOne(i);
      }
      return results;
    }

    const readIndexes: number[] = [];
    const serialIndexes: number[] = [];
    classes.forEach((k, i) => {
      if (k === "read") readIndexes.push(i);
      else serialIndexes.push(i);
    });

    const maxReadConcurrency =
      parsePositiveIntEnv(process.env.TOOL_RWP_MAX_READ_CONCURRENCY, DEFAULT_MAX_PARALLEL_READS);

    // Preserve program order for read-after-write: reads before first write can run in parallel,
    // reads after first write must run serially in original order to see prior writes.
    const firstSerial = serialIndexes.length > 0 ? Math.min(...serialIndexes) : Infinity;
    const earlyReads = readIndexes.filter((i) => i < firstSerial);
    const lateReads = new Set(readIndexes.filter((i) => i >= firstSerial));
    await runBoundedPool(earlyReads, maxReadConcurrency, async (i) => {
      results[i] = await runOne(i);
    });
    // Serial tail: interleave late reads and writes in original order
    const serialTail: number[] = [];
    for (let i = 0; i < calls.length; i++) {
      if (serialIndexes.includes(i) || lateReads.has(i)) serialTail.push(i);
    }
    serialTail.sort((a, b) => a - b);
    for (const i of serialTail) {
      results[i] = await runOne(i);
    }
    return results;
  }

  async execute(
    agentId: string,
    toolId: string,
    args: any,
    partialCtx?: Partial<ToolExecutionContext>
  ): Promise<ToolResult> {
    // §31 stateless worker: refuse durable private-memory writes.
    //
    // This is a POLICY decision — it depends on nothing but the call context and
    // the tool id — so it is checked before ANY dependency is touched. That keeps
    // the guarantee total (it holds with no database, no agent row, no skills)
    // and fails fast instead of paying a DB round trip to reject the call.
    //
    // An L3 worker's scope is one narrow subtask; memory that outlives the task
    // is exactly what the tier forbids. Refused with a reason rather than
    // silently succeeding, so the worker adapts instead of believing it
    // persisted something it did not.
    // Refused as a ToolResult (not a throw): executeBatch fans out with
    // Promise.all / bounded pool, where one throw rejects the whole batch and
    // loses every sibling result. The contract is ToolResult per call.
    if (partialCtx?.stateless === true && MEMORY_WRITE_TOOL_IDS.has(toolId)) {
      return {
        success: false,
        output: "",
        error: `Stateless worker: tool "${toolId}" writes private agent memory, which an L3 worker must not accumulate (CrowdOS §31). Complete the subtask and return your findings in the task result instead.`,
      };
    }

    // getDb inside try: a missing DB config now fails the same way every other
    // dependency failure does — { success: false } — instead of throwing past
    // the executor's no-throw contract.
    const startTime = Date.now();
    const __runId = (partialCtx as unknown as { runId?: string | null })?.runId ?? null;
    const __channelId = (partialCtx as unknown as { channelId?: string })?.channelId ?? "general";
    const __obsMod: typeof import("../Observability/observability-gate.js") | null = await import("../Observability/observability-gate.js").catch(() => null);
    const __tracing = __obsMod?.observabilityGate ?? null;
    const __span = __tracing ? __tracing.startSpan("tool", { runId: __runId, channelId: __channelId, agentId, attributes: { tool: toolId } }) : null;

    try {
      // 1. Fetch Agent Identity. Tenant routing: prefer the workspace
      // handle when one resolves (split-DB tenant scope binds it and the
      // ambient handle cannot see workspace-record rows); fall back to the
      // ambient handle, then to the owning gate so Local-only tool calls
      // never require a database handle up front.
      const ctxWorkspaceId = (partialCtx as unknown as { workspaceId?: string })?.workspaceId;
      let agent: { id: string; name: string; authorityLevel: number; isOmniscient?: boolean } | null = null;
      let agentDb: unknown = null;
      if (ctxWorkspaceId) {
        try {
          const { getWorkspaceDb } = await import("../Workspace/workspace-gate.js");
          const resolved = await getWorkspaceDb(ctxWorkspaceId);
          if (resolved?.db) agentDb = resolved.db;
        } catch {
          // local-only workspace or resolution failure: ambient, then gate
        }
      }
      if (!agentDb) {
        try {
          const { getDb } = await import("../shared/config/database.js");
          agentDb = getDb();
        } catch {
          agentDb = null;
        }
      }
      if (agentDb) {
        try {
          const { eq: eqAgent } = await import("drizzle-orm");
          const { agents: agentsTable } = await import("../db/schema.js");
          const row = await (agentDb as any).query.agents.findFirst({
            where: eqAgent(agentsTable.id, agentId),
          });
          if (row) {
            agent = {
              id: row.id,
              name: row.name,
              authorityLevel: row.authorityLevel as number,
              isOmniscient: (row as { isOmniscient?: boolean }).isOmniscient,
            };
          }
        } catch {
          agent = null;
        }
      }
      if (!agent) {
        const { agentGate } = await import("../Agents/agent-gate.js");
        agent = await agentGate.getById(agentId, agentDb as any, ctxWorkspaceId);
      }

      if (!agent) {
        throw new Error(`Agent not found with id: ${agentId}`);
      }

      // §31 defense-in-depth: even if a caller omitted partialCtx.stateless,
      // an L3 (non-omniscient) agent loaded from DB/gate must never write private memory.
      if (agent.authorityLevel === 3 && !agent.isOmniscient && MEMORY_WRITE_TOOL_IDS.has(toolId)) {
        return {
          success: false,
          output: "",
          error: `Stateless worker: tool "${toolId}" writes private agent memory, which an L3 worker (@${agent.name}, Level 3) must not accumulate (CrowdOS §31). Complete the subtask and return your findings in the task result instead.`,
        };
      }

      // 2. Authorize Tool (Resolves direct grants + active skill tools + universal tools)
      // SK-002: authorize inside the SAME workspace handle the agent row
      // came from. Ambient authz disagreed with tenant identity in split-DB.
      // Local-only calls pass no handle, and resolution degrades through
      // the owning gates without requiring a database.
      const { runWithDb } = await import("../shared/config/database.js");
      const withAgentDb = <T>(fn: () => Promise<T>): Promise<T> =>
        agentDb
          ? (runWithDb as (db: unknown, cb: () => Promise<T>) => Promise<T>)(agentDb, fn)
          : fn();
      const { skillsGate } = await import("../Skills/skills-gate.js");
      const allowedTools = await withAgentDb(() =>
        skillsGate.getResolvedToolsForAgent(agentId, ctxWorkspaceId),
      );
      // SK-008: fallback list is the shared constant (was a 5-id copy
      // missing lock_in/lock_out).
      const { UNIVERSAL_TOOL_IDS } = await import("./tools-gate.js");
      const isAllowed = allowedTools.includes(toolId) || (UNIVERSAL_TOOL_IDS as string[]).includes(toolId);

      if (!isAllowed) {
        throw new Error(`Security breach: Tool "${toolId}" is not authorized for @${agent.name}. Please grant it via ToolkitModule or attach a relevant Skill.`);
      }

      // 3. Retrieve tool definition from central registry
      const toolDef = toolRegistry.get(toolId);
      if (!toolDef) {
        throw new Error(`System Error: Tool "${toolId}" not found in central tool registry.`);
      }

      // 4. Enforce authLevelRequired — fail-closed default: no explicit level
      // means L0-only (same as 0), never "usable by anyone" (Tools.md target).
      const requiredAuthLevel = toolDef.authLevelRequired ?? 0;
      if (agent.authorityLevel > requiredAuthLevel && !agent.isOmniscient) {
        throw new Error(`Security breach: Tool "${toolId}" requires Level ${requiredAuthLevel} authority. @${agent.name} is Level ${agent.authorityLevel} (Non-Omniscient).`);
      }

      // 4b. Central JSON-Schema argument validation & safe scalar coercion
      // runs before Guard checks or handler side effects.
      const argValidation = validateAndCoerceToolArgs(toolId, args, toolDef.parameters);
      if (!argValidation.ok) {
        const durationMs = Date.now() - startTime;
        if (__span && __tracing) {
          __tracing.endSpan(__span, { attributes: { durationMs, success: false, validationFailed: true } });
        }
        return {
          success: false,
          output: "",
          error: argValidation.error,
          durationMs,
        };
      }
      args = argValidation.args;

      // 5. Run Safety Guards — APR-1 tri-state: DENY always blocks, ASK blocks only
      // when APPROVALS_ENABLED=false (legacy). When enabled, ASK triggers the
      // Approvals domain pause flow (WAITING_FOR_APPROVAL → grant/deny).
      if (toolId === "execute_bash") {
        if (typeof args?.command !== "string") {
          throw new Error(`Safety DENY: execute_bash requires a string command, got ${typeof args?.command}.`);
        }
        const verdict = Guard.evaluateCommand(args.command);
        if (verdict.decision === "DENY") {
          throw new Error(`Safety DENY: ${verdict.reason}. Command blocked: "${args.command.slice(0, 120)}"`);
        }
        if (verdict.decision === "ASK") {
          const approvalsEnabled = process.env.APPROVALS_ENABLED === "true";
          if (!approvalsEnabled) {
            throw new Error(
              `Safety ASK: ${verdict.reason}. Command requires approval (not yet granted): "${args.command.slice(0, 120)}"`
            );
          }
          // Approvals enabled — handle pause flow synchronously (not queued).
          const runId = (partialCtx as unknown as { runId?: string })?.runId ?? (partialCtx as unknown as { runId?: string | null })?.runId ?? null;
          const channelIdForEvent = (partialCtx as unknown as { channelId?: string })?.channelId || "general";
          const workspaceIdForEvent = (partialCtx as unknown as { workspaceId?: string })?.workspaceId || "default";
          const requestedBy = agentId;
          if (!runId) {
            throw new Error(
              `Safety ASK: ${verdict.reason}. Command requires approval but no run context: "${args.command.slice(0, 120)}"`
            );
          }
          const riskClass = approvalGate.mapRisk(verdict.reason, toolId);
          const argsPreview = approvalGate.argsPreview(toolId, args as Record<string, unknown>) ?? { command: String(args.command).slice(0, 500) };
          // Scope hashes the FULL args, never the 500-char preview — otherwise
          // two commands sharing a 500-char prefix collide into one reusable
          // grant and the tail of a later command executes unreviewed.
          const scopeHash = approvalGate.computeScopeHash(toolId, args as Record<string, unknown>);

          // Reusable grant check — auto-approve without new pending row if a
          // still-valid grant exists for (tool, scopeHash, requester). Audit
          // still logs a new approved row.
          await withAgentDb(async () => {
          const reusable = await approvalGate.findReusableGrant(toolId, scopeHash, requestedBy);
          if (reusable) {
            try {
              const autoRow = await approvalGate.createApproved({
                runId,
                toolName: toolId,
                argsPreview: argsPreview as Record<string, unknown>,
                riskClass,
                requestedBy,
                scope: scopeHash,
                decidedBy: reusable.decidedBy ?? requestedBy,
                expiresAt: new Date(Date.now() + APPROVAL_REUSABLE_TTL_MS),
              });
              // Emit audit events for the auto-approved path (fire-and-forget)
              try {
                const { emitDecided } = await import("../Approvals/approval-gate.js");
                const { getSharedBroker } = await import("../EventBroker/event-broker-gate.js");
                const { globalBroker } = await import("../shared/sockets/register-socket-server.js").catch(() => ({ globalBroker: null }));
                const emitVia = ((partialCtx as unknown as { broker?: unknown })?.broker as { emit: (t: string, p: unknown, o?: unknown) => void } | undefined) ?? (globalBroker as unknown as { emit: (t: string, p: unknown, o?: unknown) => void } | null) ?? (getSharedBroker() as unknown as { emit: (t: string, p: unknown, o?: unknown) => void } | null);
                const payloadRequested = { runId, approvalId: autoRow.id, tool: toolId, argsPreview, riskClass, scope: scopeHash, autoApproved: true };
                try {
                  (emitVia as { emit?: (t: string, p: unknown, o?: unknown) => void } | null)?.emit?.("approval.requested" as never, payloadRequested as never, { channelId: channelIdForEvent } as never);
                } catch {}
                emitDecided(emitVia, {
                  runId,
                  approvalId: autoRow.id,
                  tool: toolId,
                  decision: "approved",
                  decidedBy: autoRow.decidedBy,
                  scope: scopeHash,
                  autoApproved: true,
                  channelId: channelIdForEvent,
                  workspaceId: partialCtx?.workspaceId ?? undefined,
                });
              } catch {}
              // Fall through to handler execution — approval granted via reusable grant
            } catch (e) {
              // If audit row fails, still allow execution (grant was valid); log only
              console.warn(`[ToolExecutor] reusable grant audit failed for ${toolId}:`, (e as Error)?.message || e);
            }
          } else {
            // Create pending approval, pause run, emit, and block until decision
            const ttlRaw = process.env.APPROVAL_TTL_MS ?? process.env.APPROVAL_PENDING_TTL_MS;
            const ttlMs = ttlRaw ? Number(ttlRaw) : NaN;
            const pendingTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 5 * 60 * 1000;
            const expiresAt = new Date(Date.now() + pendingTtl);
            let pendingRow: Awaited<ReturnType<typeof approvalGate.createPending>>;
            try {
              pendingRow = await approvalGate.createPending({
                runId,
                toolName: toolId,
                argsPreview: argsPreview as Record<string, unknown>,
                riskClass,
                requestedBy,
                scope: scopeHash,
                expiresAt,
              });
            } catch (e) {
              throw new Error(`Failed to create approval request: ${(e as Error)?.message || String(e)}`);
            }

            // Transition run WAITING_FOR_APPROVAL via stateGate (§28 Invariant #1)
            await transitionRunForApproval(
              runId,
              "waiting_for_approval",
              `approval_required:${toolId}:${riskClass}`,
              partialCtx,
              workspaceIdForEvent,
            );

            // Emit approval.requested (room-scoped)
            try {
              const { getSharedBroker } = await import("../EventBroker/event-broker-gate.js");
              const { globalBroker } = await import("../shared/sockets/register-socket-server.js").catch(() => ({ globalBroker: null }));
              const emitVia = ((partialCtx as unknown as { broker?: unknown })?.broker as { emit?: (t: string, p: unknown, o?: unknown) => void } | undefined) ?? (globalBroker as unknown as { emit?: (t: string, p: unknown, o?: unknown) => void } | null) ?? (getSharedBroker() as unknown as { emit?: (t: string, p: unknown, o?: unknown) => void } | null);
              const payload = { runId, approvalId: pendingRow.id, tool: toolId, argsPreview, riskClass, scope: scopeHash, requestedBy, expiresAt: expiresAt.toISOString(), workspaceId: workspaceIdForEvent };
              if (emitVia && typeof emitVia.emit === "function") {
                emitVia.emit("approval.requested" as never, payload as never, { channelId: channelIdForEvent } as never);
              } else {
                console.warn("[ToolExecutor] dropped approval.requested: no shared broker registered");
              }
            } catch (e) {
              console.warn("[ToolExecutor] approval.requested emit failed:", (e as Error)?.message || e);
            }

            // Hybrid wait — shared implementation in waitForApprovalDecision().
            const abortSignal = (partialCtx as unknown as { abortSignal?: AbortSignal })?.abortSignal;
            const startWait = Date.now();
            let decidedRow: ApprovalRow = null;
            let approvalWaitPolls = 0;
            // P20: wait-timeout observability. The wait below holds a run-worker
            // slot while sleeping but NOT a PG conn (one short getById per tick);
            // record wait latency + poll count so slot exhaustion is visible in
            // perf-metrics. True suspend-and-resume (job.moveToDelayed + requeue)
            // would free the slot but needs the BullMQ Job handle threaded
            // through runtime → executor — bigger redesign, deliberately skipped.

            const awaited = await waitForApprovalDecision({
              pendingId: pendingRow.id,
              pendingTtl,
              startWait,
              abortSignal,
              partialCtx,
              onPoll: () => {
                approvalWaitPolls += 1;
              },
              agentDb,
              runWithDb: runWithDb as unknown as (db: unknown, fn: () => Promise<ApprovalRow>) => Promise<ApprovalRow>,
            });
            try {
              recordTiming("approval.wait_ms", Date.now() - startWait);
              recordTiming("approval.wait_polls", approvalWaitPolls);
            } catch {}
            if (abortSignal?.aborted || awaited.row === null) {
              // Distinguish abort vs disappeared
              const check = awaited.row === null && abortSignal?.aborted ? 'approval_cancelled' : 'approval_not_found';
              await transitionRunForApproval(runId, "running", check, partialCtx, workspaceIdForEvent);
              if (abortSignal?.aborted) throw new Error(`Tool "${toolId}" approval wait cancelled by user.`);
              throw new Error(`Approval ${pendingRow.id} disappeared — denying command.`);
            }
            decidedRow = awaited.row;

            // Emit approval.decided for observers unless already delivered by a live broker event
            if (!awaited.fromBroker) {
              try {
                const { emitDecided } = await import("../Approvals/approval-gate.js");
                const { getSharedBroker } = await import("../EventBroker/event-broker-gate.js");
                const { globalBroker } = await import("../shared/sockets/register-socket-server.js").catch(() => ({ globalBroker: null }));
                const emitVia = ((partialCtx as unknown as { broker?: unknown })?.broker as { emit: (t: string, p: unknown, o?: unknown) => void } | undefined) ?? (globalBroker as unknown as { emit: (t: string, p: unknown, o?: unknown) => void } | null) ?? (getSharedBroker() as unknown as { emit: (t: string, p: unknown, o?: unknown) => void } | null);
                const decidedStatus = decidedRow!.status;
                emitDecided(emitVia, {
                  runId,
                  approvalId: pendingRow.id,
                  tool: toolId,
                  decision: decidedStatus === "approved" ? "approved" : decidedStatus === "denied" ? "denied" : "expired",
                  decidedBy: (decidedRow as unknown as { decidedBy?: string | null })?.decidedBy ?? null,
                  scope: scopeHash,
                  riskClass,
                  channelId: channelIdForEvent,
                  workspaceId: partialCtx?.workspaceId ?? undefined,
                });
              } catch {}
            }

            if (decidedRow!.status === "approved") {
              // Resume run RUNNING and fall through to handler execution
              await transitionRunForApproval(runId, "running", "approval_granted", partialCtx, workspaceIdForEvent);
            } else {
              // DENY / EXPIRED: resume RUNNING but fail the tool safely; run continues per APR-1 policy (documented)
              await transitionRunForApproval(runId, "running", `approval_${decidedRow!.status}`, partialCtx, workspaceIdForEvent);
              const reasonMap: Record<string, string> = {
                denied: `approval denied by operator`,
                expired: `approval expired (TTL default-deny)`,
              };
              const why = reasonMap[decidedRow!.status] ?? `approval ${decidedRow!.status}`;
              throw new Error(`Safety ASK denied: ${verdict.reason}. ${why} — command "${args.command.slice(0, 120)}" not executed (run ${runId} resumed, tool failed safely)`);
            }
          }
          });
        }
      } else if (toolId === "execute_safe") {
        if (typeof args?.command !== "string") {
          throw new Error(`Safety DENY: execute_safe requires a string command, got ${typeof args?.command}.`);
        }
        if (!Guard.isCommandWhitelisted(args.command)) {
          throw new Error(`Safety Alert: Command "${args.command}" is not in the system safe whitelist.`);
        }
      } else if (["write_file", "delete_file", "edit_file"].includes(toolId)) {
        // FS safety gate — check per-channel/workspace policy, then run approval flow if required.
        // 2026-09-26 audit fix: the full fsPolicy (blockPaths/autoAllowPaths) is read here —
        // the one place the policy is resolved — instead of requireApprovalFor alone.
        type FsPolicy = { requireApprovalFor: string[]; autoAllowPaths: string[]; blockPaths: string[] };
        const fsPolicy: FsPolicy = await withAgentDb(async () => {
          const defaults: FsPolicy = { requireApprovalFor: ["delete", "execute"], autoAllowPaths: [], blockPaths: [] };
          try {
            const chId = (partialCtx as unknown as { channelId?: string })?.channelId;
            const wsId = (partialCtx as unknown as { workspaceId?: string })?.workspaceId;
            const { getDb } = await import("../shared/config/database.js");
            const { channelSettings, workspaceSafetySettings } = await import("../db/schema.js");
            const { eq, and } = await import("drizzle-orm");
            const db = getDb();
            const toPolicy = (raw: any): FsPolicy | null => {
              if (!raw || typeof raw !== "object") return null;
              if (!("requireApprovalFor" in raw) && !("autoAllowPaths" in raw) && !("blockPaths" in raw)) return null;
              return {
                requireApprovalFor: Array.isArray(raw.requireApprovalFor) ? raw.requireApprovalFor : defaults.requireApprovalFor,
                autoAllowPaths: Array.isArray(raw.autoAllowPaths) ? raw.autoAllowPaths : [],
                blockPaths: Array.isArray(raw.blockPaths) ? raw.blockPaths : [],
              };
            };
            const wsPolicy = wsId
              ? toPolicy((await db.query.workspaceSafetySettings.findFirst({ where: eq(workspaceSafetySettings.workspaceId, wsId) }))?.fsPolicy as any)
              : null;
            const chPolicy = chId
              ? toPolicy(
                  (
                    await db.query.channelSettings.findFirst({
                      where: and(
                        eq(channelSettings.channelId, chId),
                        eq(channelSettings.workspaceId, wsId ?? "default"),
                      ),
                    })
                  )?.fsPolicy as any,
                )
              : null;
            if (chPolicy && wsPolicy) {
              return {
                requireApprovalFor: chPolicy.requireApprovalFor,
                autoAllowPaths: chPolicy.autoAllowPaths,
                blockPaths: Array.from(new Set([...wsPolicy.blockPaths, ...chPolicy.blockPaths])),
              };
            }
            return chPolicy ?? wsPolicy ?? defaults;
          } catch {
            return defaults;
          }
        });
        const requiresApprovalFor = fsPolicy.requireApprovalFor;
        const toolOp = toolId === "delete_file" ? "delete" : toolId === "write_file" || toolId === "edit_file" ? "write" : "general";
        const targetPath = String((args as any)?.path ?? "");
        const resolveRealOrParent = async (p: string): Promise<string> => {
          try {
            return await fsp.realpath(p);
          } catch {
            const parent = path.dirname(p);
            try {
              return path.join(await fsp.realpath(parent), path.basename(p));
            } catch {
              return path.resolve(p);
            }
          }
        };
        let pathInList: (list: string[]) => Promise<boolean> = async () => false;
        if (targetPath) {
          try {
            const root = await resolveToolRoot({
              channelId: (partialCtx as unknown as { channelId?: string })?.channelId,
              workspaceId: (partialCtx as unknown as { workspaceId?: string })?.workspaceId,
            });
            const abs = await resolveRealOrParent(path.resolve(root, targetPath));
            pathInList = async (list) => {
              for (const entry of list) {
                if (typeof entry !== "string" || !entry) continue;
                const e = await resolveRealOrParent(path.resolve(root, entry));
                if (abs === e || Guard.isInsideRoot(abs, e)) return true;
              }
              return false;
            };
          } catch (rootErr) {
            // Fail closed when operator-configured blockPaths cannot be checked against a resolved root.
            if (fsPolicy.blockPaths.length > 0) {
              throw new Error(
                `Safety DENY: FS ${toolOp} on "${targetPath}" cannot verify fsPolicy.blockPaths — ${rootErr instanceof Error ? rootErr.message : String(rootErr)}`,
              );
            }
          }
        }
        // blockPaths = hard deny, checked before the approval flow.
        if (fsPolicy.blockPaths.length > 0 && targetPath && (await pathInList(fsPolicy.blockPaths))) {
          throw new Error(`Safety DENY: FS ${toolOp} on "${targetPath}" hits fsPolicy.blockPaths — path blocked by operator policy.`);
        }
        // autoAllowPaths skips the approval flow only; Guard.validatePath still applies.
        const autoAllowed = fsPolicy.autoAllowPaths.length > 0 && !!targetPath && (await pathInList(fsPolicy.autoAllowPaths));
        const needsApproval = !autoAllowed && requiresApprovalFor.includes(toolOp as any);
        if (needsApproval) {
          // Check hierarchical grants first (channel > workspace > global)
          const approvalsEnabled = process.env.APPROVALS_ENABLED === "true";
          // Even if approvalsEnabled false, we still surface ASK as DENY for FS safety transparency
          const runId = (partialCtx as unknown as { runId?: string })?.runId ?? null;
          const channelIdForEvent = (partialCtx as unknown as { channelId?: string })?.channelId || "general";
          const workspaceIdForEvent = (partialCtx as unknown as { workspaceId?: string })?.workspaceId || "default";
          const requestedBy = agentId;
          const argsPreview = approvalGate.argsPreview(toolId, args as Record<string, unknown>) ?? { path: String((args as any).path ?? "").slice(0, 500) };
          // Full-args scope (bash parity): preview truncation must not create
          // reusable-grant prefix collisions (see bash path).
          const scopeHash = approvalGate.computeScopeHash(toolId, args as Record<string, unknown>);
          // Try grant lookup (typed gate port — reusable audit mirrors bash path)
          await withAgentDb(async () => {
          let reusable: Awaited<ReturnType<typeof approvalGate.findReusableGrant>> = null;
          try {
            reusable = await approvalGate.findReusableGrant(toolId, scopeHash, requestedBy);
          } catch {}
          if (reusable) {
            // Reusable-grant audit so FS auto-approvals leave a trail (bash parity).
            // No runId → nothing to attach the audit row to; still allow execution.
            if (runId) {
              try {
                const autoRow = await approvalGate.createApproved({
                  runId,
                  toolName: toolId,
                  argsPreview: argsPreview as Record<string, unknown>,
                  riskClass: approvalGate.mapRisk("destructive", toolId),
                  requestedBy,
                  scope: scopeHash,
                  decidedBy: reusable.decidedBy ?? requestedBy,
                  expiresAt: new Date(Date.now() + APPROVAL_REUSABLE_TTL_MS),
                });
                try {
                  const { emitDecided } = await import("../Approvals/approval-gate.js");
                  const { getSharedBroker } = await import("../EventBroker/event-broker-gate.js");
                  const { globalBroker } = await import("../shared/sockets/register-socket-server.js").catch(() => ({ globalBroker: null }));
                  const emitVia = ((partialCtx as unknown as { broker?: unknown })?.broker as { emit: (t: string, p: unknown, o?: unknown) => void } | undefined) ?? (globalBroker as unknown as { emit: (t: string, p: unknown, o?: unknown) => void } | null) ?? (getSharedBroker() as unknown as { emit: (t: string, p: unknown, o?: unknown) => void } | null);
                  try {
                    (emitVia as { emit?: (t: string, p: unknown, o?: unknown) => void } | null)?.emit?.("approval.requested" as never, { runId, approvalId: autoRow.id, tool: toolId, argsPreview, riskClass: autoRow.riskClass, scope: scopeHash, autoApproved: true } as never, { channelId: channelIdForEvent } as never);
                  } catch {}
                  emitDecided(emitVia, {
                    runId,
                    approvalId: autoRow.id,
                    tool: toolId,
                    decision: "approved",
                    decidedBy: autoRow.decidedBy,
                    scope: scopeHash,
                    autoApproved: true,
                    channelId: channelIdForEvent,
                    workspaceId: partialCtx?.workspaceId ?? undefined,
                  });
                } catch {}
              } catch (e) {
                console.warn(`[ToolExecutor] reusable grant audit failed for ${toolId}:`, (e as Error)?.message || e);
              }
            }
            // auto-allow via grant, continue to handler
          } else if (!approvalsEnabled) {
            throw new Error(`Safety ASK: FS ${toolOp} on "${(args as any).path}" requires approval for channel #${channelIdForEvent} (policy: ${requiresApprovalFor.join(",")})`);
          } else {
            if (!runId) throw new Error(`Safety ASK: FS ${toolOp} requires approval but no run context`);
            const riskClass = approvalGate.mapRisk(`destructive`, toolId);
            const ttlRaw = process.env.APPROVAL_TTL_MS ?? process.env.APPROVAL_PENDING_TTL_MS;
            const ttlMs = ttlRaw ? Number(ttlRaw) : NaN;
            const pendingTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 5 * 60 * 1000;
            const expiresAt = new Date(Date.now() + pendingTtl);
            const pendingRow = await approvalGate.createPending({
              runId,
              toolName: toolId,
              argsPreview: argsPreview as Record<string, unknown>,
              riskClass,
              requestedBy,
              scope: scopeHash,
              expiresAt,
            });
            await transitionRunForApproval(
              runId,
              "waiting_for_approval",
              `approval_required:${toolId}:${riskClass}`,
              partialCtx,
              workspaceIdForEvent,
            );
            // Emit approval.requested
            try {
              const { getSharedBroker } = await import("../EventBroker/event-broker-gate.js");
              const { globalBroker } = await import("../shared/sockets/register-socket-server.js").catch(() => ({ globalBroker: null }));
              const emitVia = ((partialCtx as unknown as { broker?: unknown })?.broker as { emit?: (t: string, p: unknown, o?: unknown) => void } | undefined) ?? (globalBroker as unknown as { emit?: (t: string, p: unknown, o?: unknown) => void } | null) ?? (getSharedBroker() as unknown as { emit?: (t: string, p: unknown, o?: unknown) => void } | null);
              const payload = { runId, approvalId: pendingRow.id, tool: toolId, argsPreview, riskClass, scope: scopeHash, requestedBy, expiresAt: expiresAt.toISOString(), workspaceId: workspaceIdForEvent };
              try {
                (emitVia as { emit?: (t: string, p: unknown, o?: unknown) => void } | null)?.emit?.("approval.requested" as never, payload as never, { channelId: channelIdForEvent } as never);
              } catch {}
              if (!emitVia) console.warn("[ToolExecutor] dropped approval.requested: no shared broker registered");
            } catch {}
            // Shared hybrid wait — broker 'approval.decided' fast path + bounded
            // poll fallback (same implementation as the bash path).
            const abortSignal = (partialCtx as unknown as { abortSignal?: AbortSignal })?.abortSignal;
            const startWait = Date.now();
            const awaitedFs = await waitForApprovalDecision({
              pendingId: pendingRow.id,
              pendingTtl,
              startWait,
              abortSignal,
              partialCtx,
              agentDb,
              runWithDb: runWithDb as unknown as (db: unknown, fn: () => Promise<ApprovalRow>) => Promise<ApprovalRow>,
            });
            const decidedRow: ApprovalRow = awaitedFs.row;
            if (abortSignal?.aborted || !decidedRow) {
              await transitionRunForApproval(
                runId,
                "running",
                abortSignal?.aborted ? "approval_cancelled" : "approval_not_found",
                partialCtx,
                workspaceIdForEvent,
              );
              throw new Error(decidedRow === null && abortSignal?.aborted ? `Tool "${toolId}" approval wait cancelled by user.` : `Approval ${pendingRow.id} disappeared — denying FS operation.`);
            }
            if (!awaitedFs.fromBroker) {
              try {
                const { emitDecided } = await import("../Approvals/approval-gate.js");
                const { getSharedBroker } = await import("../EventBroker/event-broker-gate.js");
                const { globalBroker } = await import("../shared/sockets/register-socket-server.js").catch(() => ({ globalBroker: null }));
                const emitVia = ((partialCtx as unknown as { broker?: unknown })?.broker as { emit: (t: string, p: unknown, o?: unknown) => void } | undefined) ?? (globalBroker as unknown as { emit: (t: string, p: unknown, o?: unknown) => void } | null) ?? (getSharedBroker() as unknown as { emit: (t: string, p: unknown, o?: unknown) => void } | null);
                emitDecided(emitVia, {
                  runId,
                  approvalId: pendingRow.id,
                  tool: toolId,
                  decision: decidedRow.status === "approved" ? "approved" : decidedRow.status === "denied" ? "denied" : "expired",
                  decidedBy: (decidedRow as any)?.decidedBy ?? null,
                  scope: scopeHash,
                  riskClass,
                  channelId: channelIdForEvent,
                  workspaceId: partialCtx?.workspaceId ?? undefined,
                });
              } catch {}
            }
            if (decidedRow.status === "approved") {
              await transitionRunForApproval(runId, "running", "approval_granted", partialCtx, workspaceIdForEvent);
            } else {
              await transitionRunForApproval(runId, "running", `approval_${decidedRow.status}`, partialCtx, workspaceIdForEvent);
              const why = decidedRow.status === "denied" ? "approval denied by operator" : `approval ${decidedRow.status}`;
              throw new Error(`Safety ASK denied: FS ${toolOp} on "${(args as any).path}" — ${why} (run ${runId} resumed, tool failed safely)`);
            }
          }
          });
        }
      }

      // 6. Build execution context
      const ctx: ToolExecutionContext = {
        agentId,
        channelId: partialCtx?.channelId || "general",
        workspaceId: partialCtx?.workspaceId || "default",
        authorityLevel: agent.authorityLevel,
        // Thread the run through: handlers branch on ctx.runId (FS compensation
        // journaling, open_detail expansion recording, artifact run linkage).
        // The field exists on the type but was never set here, so those paths
        // silently saw null on every call.
        runId: partialCtx?.runId ?? null,
        callId: partialCtx?.callId,
        broker: partialCtx?.broker,
        stateless: partialCtx?.stateless,
        abortSignal: partialCtx?.abortSignal,
        logger: partialCtx?.logger || {
          info: (msg, meta) => console.log(`[ToolExecutor:${toolId}]`, msg, meta ?? ""),
          warn: (msg, meta) => console.warn(`[ToolExecutor:${toolId}]`, msg, meta ?? ""),
          error: (msg, meta) => console.error(`[ToolExecutor:${toolId}]`, msg, meta ?? ""),
        },
      };

      // 7. Execute Tool Handler with Timeout + Abort guard (P0-5, P1-8)
      const timeoutMs = toolDef.timeoutMs || 30000;
      console.log(`[ToolExecutor] [${agent.name}] Calling tool "${toolId}"...`);

      // Combine caller abortSignal with internal timeout signal — timeout now actually aborts underlying work (not just Promise.race leak)
      const abortController = new AbortController();
      const timeoutSignal = abortController.signal;

      // Propagate caller abort to internal controller
      if (partialCtx?.abortSignal) {
        if (partialCtx.abortSignal.aborted) abortController.abort((partialCtx.abortSignal as any).reason);
        else partialCtx.abortSignal.addEventListener("abort", () => abortController.abort((partialCtx.abortSignal as any).reason), { once: true });
      }

      let timeoutId: NodeJS.Timeout | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          const timeoutError = new ToolTimeoutError(
            `Tool "${toolId}" execution timed out after ${timeoutMs}ms.`
          );
          abortController.abort(timeoutError);
          reject(timeoutError);
        }, timeoutMs);

        timeoutSignal.addEventListener("abort", () => {
          if (timeoutId) clearTimeout(timeoutId);
          // Only reject if not already settled and abort reason is caller-initiated before timeout
          const reason = (timeoutSignal as any).reason as Error | undefined;
          if (reason && !(reason instanceof ToolTimeoutError)) {
            reject(new Error(`Tool "${toolId}" execution aborted by caller.`));
          }
        }, { once: true });
      });

      // Guard against unhandled rejection if execution wins the race
      timeoutPromise.catch(() => {});

      // Give handler the combined abortSignal so shell/process/fetch can actually stop (per TO_DO.md Phase 3)
      const executionCtx: ToolExecutionContext = { ...ctx, abortSignal: timeoutSignal };

      const executionPromise = withAgentDb(() => toolDef.handler(args, executionCtx));

      // Swallow-and-log the race loser so timed-out work never surfaces as an orphaned rejection;
      // the loser has already been aborted via abortController above.
      executionPromise.catch((err) => {
        console.warn(`[ToolExecutor] [${agent.name}] Tool "${toolId}" settled after race (ignored):`, err?.message || err);
      });

      let result: ToolResult;
      try {
        result = await Promise.race([executionPromise, timeoutPromise]);
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }

      const durationMs = Date.now() - startTime;
      result.durationMs = durationMs;

      console.log(`[ToolExecutor] [${agent.name}] Tool "${toolId}" finished in ${durationMs}ms (success: ${result.success})`);
      if (__span && __tracing) __tracing.endSpan(__span, { attributes: { durationMs, success: result.success } });
      return result;

    } catch (err: any) {
      const durationMs = Date.now() - startTime;
      console.warn(`[ToolExecutor] Security Blocked / Execution failed for tool "${toolId}" in ${durationMs}ms: ${err.message || err}`);
      if (__span && __tracing) __tracing.endSpan(__span, { error: err, attributes: { durationMs, success: false } });
      return {
        success: false,
        output: "",
        error: err.message || String(err),
        durationMs,
      };
    }
  }
}
