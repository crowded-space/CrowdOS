import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "../shared/config/database.js";
import { logWarn } from "../shared/core/structured-log.js";
import { runs, runsCompensation, type RunStatus, type RunCheckpoint, type CompensationInverseOp } from "../db/schema.js";
import { transition } from "./run-state-machine.js";

export type RunRow = typeof runs.$inferSelect;
export type CompensationRow = typeof runsCompensation.$inferSelect;
export type { RunCheckpoint, CompensationInverseOp } from "../db/schema.js";

export interface CreateRunInput {
  parentRunId?: string | null;
  agentId: string;
  channelId: string;
  workspaceId?: string | null;
  runtimeType: string;
}

export interface CheckpointPatch {
  watermarkSeq?: number;
  completedCallIds?: string[];
  historyRef?: string;
}

export interface TransitionOptions {
  reason?: string | null;
  errorCode?: string | null;
  workspaceId?: string | null;
}

export interface TransitionResult {
  row: RunRow;
  from: RunStatus;
  to: RunStatus;
  changed: boolean;
  reason: string | null;
}

export function isRunsEnabled(): boolean {
  return process.env.RUNS_ENABLED !== "false";
}

// Split-DB routing: ONE resolver for every runs read AND write, so a row can
// never be written to one handle and read from another. A threaded workspaceId
// resolves that workspace's record or keyed-env DB; without one both sides land on getDb()
// (ALS tenant scope when a sweep binds it, the shared pool otherwise).
// Write-side nuance: a workspace with no assigned workspace URL (or no database
// at all) stays record-less — resolveWriteDb returns null there and the caller
// degrades instead of leaking into the shared pool. Reads fall back to
// getDb() so a handle is always returned.
async function resolveWriteDb(workspaceId?: string | null) {
  if (workspaceId) {
    try {
      const dbMod = await import("../shared/config/database.js");
      if ("dbScopeKey" in dbMod && typeof dbMod.dbScopeKey === "function" && dbMod.dbScopeKey() !== "global") {
        return getDb();
      }
      if ("dbForWorkspace" in dbMod && typeof dbMod.dbForWorkspace === "function") {
        return await dbMod.dbForWorkspace(workspaceId);
      }
    } catch (err) {
      try {
        const dbMod = await import("../shared/config/database.js");
        if ("isNoDatabaseError" in dbMod && typeof dbMod.isNoDatabaseError === "function" && dbMod.isNoDatabaseError(err)) {
          return null;
        }
      } catch {}
      if ((err as { code?: unknown })?.code === "NO_DATABASE") return null;
      throw err;
    }
  }
  try {
    return getDb();
  } catch {
    return null;
  }
}

async function resolveOptionalDb(workspaceId?: string | null) {
  return resolveWriteDb(workspaceId);
}

async function resolveDb(workspaceId?: string | null) {
  return (await resolveWriteDb(workspaceId)) ?? getDb();
}

export async function createRun(input: CreateRunInput): Promise<RunRow | null> {
  if (!isRunsEnabled()) return null;
  // C3 local-first: no ledger without the workspace's assigned database — the
  // executor runs run-less (null, never throws for local).
  // Workspace-less creates take the same handle every reader uses, so write
  // and read cannot disagree. Process-wide DATABASE_URL is never a tenant fallback.
  const workspaceId = input.workspaceId?.trim() || null;
  const db = await resolveWriteDb(workspaceId);
  if (!db) return null;
  const [row] = await db
    .insert(runs)
    .values({
      parentRunId: input.parentRunId ?? null,
      agentId: input.agentId,
      channelId: input.channelId,
      workspaceId,
      runtimeType: input.runtimeType,
      status: "created",
    })
    .returning();
  return row ?? null;
}

/**
 * RUN-1: single choke point for every run-status write. Reads the current
 * status, validates the move against runStateMachine, then updates with a
 * WHERE status = from guard so concurrent writers cannot skip the machine.
 * Returns null on illegal transitions and terminal-immutability violations;
 * returns changed=false for idempotent same-state no-ops.
 * A lost WHERE race is not a rejection: it re-reads and retries once, so CAS
 * loss resolves to the real outcome (applied / already-there / now-illegal)
 * instead of being indistinguishable from an illegal move.
 */
export async function applyTransition(
  runId: string,
  to: RunStatus,
  options: TransitionOptions = {}
): Promise<TransitionResult | null> {
  // RUN-008: transport errors (no DB, connection loss) THROW; only
  // missing/illegal/terminal/CAS-rejected transitions return null.
  // Callers must not treat null as covering transport failure.
  if (!isRunsEnabled()) return null;
  const db = await resolveDb(options.workspaceId);
  for (let attempt = 0; attempt < 2; attempt++) {
    const [current] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    if (!current) return null;

    const verdict = transition(current.status, to);
    if (!verdict.ok) return null;
    if (verdict.noop) {
      return { row: current, from: current.status, to, changed: false, reason: options.reason ?? null };
    }

    const [row] = await db
      .update(runs)
      // RUN-001: errorCode is sticky. undefined = leave the stored code
      // untouched (a reason-only hop must not erase the last failure);
      // null = explicit clear; a provided string sets it.
      .set({
        status: to,
        ...(options.errorCode === undefined ? {} : { errorCode: options.errorCode }),
        updatedAt: new Date(),
      })
      .where(and(eq(runs.id, runId), eq(runs.status, current.status)))
      .returning();
    if (row) return { row, from: verdict.from, to, changed: true, reason: options.reason ?? null };
  }
  console.warn(`[runsRepository] CAS conflict on ${runId} -> ${to} survived one retry; treating as rejected`);
  return null;
}

export async function completeRun(runId: string, workspaceId?: string | null): Promise<RunRow | null> {
  const result = await applyTransition(runId, "completed", { workspaceId });
  return result?.row ?? null;
}

export async function failRun(runId: string, errorCode?: string | null, workspaceId?: string | null): Promise<RunRow | null> {
  const result = await applyTransition(runId, "failed", { errorCode: errorCode ?? "RUN_FAILED", workspaceId });
  return result?.row ?? null;
}

export async function cancelRun(runId: string, workspaceId?: string | null): Promise<RunRow | null> {
  const first = await applyTransition(runId, "cancelling", { workspaceId });
  if (!first || !first.changed) return first?.row ?? null;
  const result = await applyTransition(runId, "cancelled", { workspaceId });
  // RUN-002: the two-hop cancel is not atomic. If hop 2 is rejected
  // (concurrent move / CAS loss), the row is still mid-cancel from hop 1 -
  // return that committed row instead of null so callers do not read a
  // committed cancel as a failure. The orphan sweeper heals it from there.
  if (result) return result.row;
  const reread = await getRunById(runId, workspaceId);
  return reread;
}

export async function getRunById(runId: string, workspaceId?: string | null): Promise<RunRow | null> {
  if (!isRunsEnabled()) return null;
  const db = await resolveOptionalDb(workspaceId);
  if (!db) return null;
  const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
  return row ?? null;
}

export interface RunMeta {
  id: string;
  runtimeType: string;
  status: RunStatus;
}

/**
 * RUN-012/XD-012: batched run metadata for cross-domain readers
 * (observability cost-ledger). Gate-owned so the runs table has one reader
 * contract instead of a direct cross-domain table select.
 */
export async function getRunsMetaByIds(ids: string[], workspaceId?: string | null): Promise<RunMeta[]> {
  if (!isRunsEnabled() || ids.length === 0) return [];
  const db = await resolveOptionalDb(workspaceId);
  if (!db) return [];
  try {
    const rows = await db
      .select({ id: runs.id, runtimeType: runs.runtimeType, status: runs.status })
      .from(runs)
      .where(inArray(runs.id, ids));
    return rows as RunMeta[];
  } catch {
    return [];
  }
}

export async function touchCheckpoint(runId: string, patchOrSeq: number | CheckpointPatch, workspaceId?: string | null): Promise<boolean> {
  if (!isRunsEnabled()) return false;
  const db = await resolveOptionalDb(workspaceId);
  if (!db) return false;
  const now = new Date();
  const nowIso = now.toISOString();
  try {
    if (typeof patchOrSeq === "number") {
      const seq = patchOrSeq;
      // P04: single-statement atomic merge — no read-modify-write, so parallel
      // executeBatch writers cannot lose completedCallIds. Watermark monotonic.
      // RUN-010: terminal guard — progress writes on completed/failed/
      // cancelled rows are refused (returns false) instead of mutating
      // audit data and updatedAt on a finished run.
      const updated = await db
        .update(runs)
        .set({
          checkpoint: sql`jsonb_set(jsonb_set(jsonb_set(coalesce(${runs.checkpoint}, '{}'::jsonb), '{watermarkSeq}', to_jsonb(greatest(coalesce((${runs.checkpoint}->>'watermarkSeq')::bigint, 0), ${seq}))), '{completedCallIds}', coalesce(${runs.checkpoint}->'completedCallIds', '[]'::jsonb)), '{updatedAt}', to_jsonb(${nowIso}::text))`,
          checkpointSeq: sql`greatest(coalesce(${runs.checkpointSeq}, 0), ${seq})`,
          updatedAt: now,
        })
        .where(and(eq(runs.id, runId), sql`${runs.status} NOT IN ('completed', 'failed', 'cancelled')`))
        .returning({ id: runs.id });
      return updated.length > 0;
    }
    const patch = patchOrSeq as CheckpointPatch;
    // P04: same single-statement merge; new ids unioned with stored ids in-DB.
    let checkpointExpr = sql`coalesce(${runs.checkpoint}, '{}'::jsonb)`;
    if (patch.watermarkSeq !== undefined) {
      const seq = patch.watermarkSeq;
      checkpointExpr = sql`jsonb_set(${checkpointExpr}, '{watermarkSeq}', to_jsonb(greatest(coalesce((${runs.checkpoint}->>'watermarkSeq')::bigint, 0), ${seq})))`;
    } else {
      checkpointExpr = sql`jsonb_set(${checkpointExpr}, '{watermarkSeq}', to_jsonb(coalesce((${runs.checkpoint}->>'watermarkSeq')::bigint, 0)))`;
    }
    const newIds = patch.completedCallIds ?? [];
    if (newIds.length > 0) {
      checkpointExpr = sql`jsonb_set(${checkpointExpr}, '{completedCallIds}', (select coalesce(jsonb_agg(distinct elem), '[]'::jsonb) from jsonb_array_elements_text(coalesce(${runs.checkpoint}->'completedCallIds', '[]'::jsonb) || ${JSON.stringify(newIds)}::jsonb) as t(elem)))`;
    } else {
      checkpointExpr = sql`jsonb_set(${checkpointExpr}, '{completedCallIds}', coalesce(${runs.checkpoint}->'completedCallIds', '[]'::jsonb))`;
    }
    if (patch.historyRef !== undefined) {
      checkpointExpr = sql`jsonb_set(${checkpointExpr}, '{historyRef}', to_jsonb(${patch.historyRef}::text))`;
    }
    checkpointExpr = sql`jsonb_set(${checkpointExpr}, '{updatedAt}', to_jsonb(${nowIso}::text))`;
    const updated = await db
      .update(runs)
      .set({
        checkpoint: checkpointExpr,
        ...(patch.watermarkSeq !== undefined
          ? { checkpointSeq: sql`greatest(coalesce(${runs.checkpointSeq}, 0), ${patch.watermarkSeq})` }
          : {}),
        updatedAt: now,
      })
      // RUN-010: same terminal guard as the numeric path.
      .where(and(eq(runs.id, runId), sql`${runs.status} NOT IN ('completed', 'failed', 'cancelled')`))
      .returning({ id: runs.id });
    return updated.length > 0;
  } catch (err) {
    console.warn(`[runsRepository] touchCheckpoint failed for ${runId}:`, (err as Error)?.message || err);
    return false;
  }
}

export async function touchRunHeartbeat(runId: string, workspaceId?: string | null): Promise<boolean> {
  if (!isRunsEnabled()) return false;
  try {
    const db = await resolveOptionalDb(workspaceId);
    if (!db) return false;
    const updated = await db.update(runs).set({ updatedAt: new Date() }).where(eq(runs.id, runId)).returning({ id: runs.id });
    return updated.length > 0;
  } catch (err) {
    console.warn(`[runsRepository] touchRunHeartbeat failed for ${runId}:`, (err as Error)?.message || err);
    return false;
  }
}

export function buildCompensationInverse(args: { existed: boolean; priorContent?: string | null; path: string }): CompensationInverseOp {
  if (!args.existed) {
    return { op: "delete", path: args.path };
  }
  const prior = args.priorContent ?? "";
  // Truncation flag: hash covers the STORED (possibly truncated) content and is
  // always verified on restore — a flag that skips verification would be dead.
  const truncated = prior.length > 20000;
  let stored = truncated ? prior.slice(0, 20000) : prior;
  // RUN-023: never end the stored prefix on a lone high surrogate — a JSONB
  // round-trip of lone surrogates is undefined behavior and the restored file
  // would contain U+FFFD. Backing off one UTF-16 unit keeps the ≤20k bound
  // and always splits on a code-point boundary.
  if (truncated) {
    const lastUnit = stored.charCodeAt(stored.length - 1);
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) stored = stored.slice(0, -1);
  }
  const priorHash = createHash("sha256").update(stored, "utf8").digest("hex");
  // RUN-005: truncated is now a typed field, no cast needed.
  return { op: "restore", path: args.path, priorHash, priorContentRef: stored, ...(truncated ? { truncated: true } : {}) };
}

export async function addCompensation(runId: string, entry: { toolName: string; targetPath: string; inverseOp: CompensationInverseOp }, workspaceId?: string | null): Promise<CompensationRow | null> {
  if (!isRunsEnabled()) return null;
  const db = await resolveWriteDb(workspaceId);
  if (!db) return null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const [row] = await db.insert(runsCompensation).values({
        id: randomUUID(),
        runId,
        seq: sql`(select coalesce(max(seq), 0) + 1 from runs_compensation where run_id = ${runId})`,
        toolName: entry.toolName,
        targetPath: entry.targetPath,
        inverseOp: entry.inverseOp,
      }).returning();
      return row ?? null;
    } catch (err) {
      if ((err as { code?: string })?.code === "23505" && attempt < 4) continue;
      console.warn(`[runsRepository] addCompensation failed for ${runId}:`, (err as Error)?.message || err);
      // RUN-004: best-effort journaling must be observable — a swallowed insert
      // failure means undo is silently unavailable. One structured warn line per
      // failure lets operators alert on the journal-loss rate.
      try {
        logWarn({
          stage: "runs.compensation_journal_failed",
          runId,
          toolName: entry.toolName,
          targetPath: entry.targetPath,
          reason: (err as Error)?.message || String(err),
        });
      } catch {}
      return null;
    }
  }
  return null;
}

export async function listCompensations(runId: string, workspaceId?: string | null): Promise<CompensationRow[]> {
  if (!isRunsEnabled()) return [];
  const db = await resolveOptionalDb(workspaceId);
  if (!db) return [];
  try {
    return await db.select().from(runsCompensation).where(eq(runsCompensation.runId, runId)).orderBy(runsCompensation.seq);
  } catch (err) {
    console.warn(`[runsRepository] listCompensations failed for ${runId}:`, (err as Error)?.message || err);
    return [];
  }
}

export async function getCompensation(runId: string, compId: string, workspaceId?: string | null): Promise<CompensationRow | null> {
  if (!isRunsEnabled()) return null;
  const db = await resolveOptionalDb(workspaceId);
  if (!db) return null;
  const [row] = await db.select().from(runsCompensation).where(and(eq(runsCompensation.runId, runId), eq(runsCompensation.id, compId))).limit(1);
  return row ?? null;
}

export async function deleteCompensation(compId: string, workspaceId?: string | null): Promise<void> {
  if (!isRunsEnabled()) return;
  const db = await resolveOptionalDb(workspaceId);
  if (!db) return;
  await db.delete(runsCompensation).where(eq(runsCompensation.id, compId));
}

/**
 * RUN-013: scoped delete — runId is part of the WHERE so a caller cannot
 * delete another run's journal row by compId. Additive; the old port stays
 * for compat.
 */
export async function deleteRunCompensation(runId: string, compId: string, workspaceId?: string | null): Promise<boolean> {
  if (!isRunsEnabled()) return false;
  const db = await resolveOptionalDb(workspaceId);
  if (!db) return false;
  const removed = await db
    .delete(runsCompensation)
    .where(and(eq(runsCompensation.id, compId), eq(runsCompensation.runId, runId)))
    .returning({ id: runsCompensation.id });
  return removed.length > 0;
}

export async function listRunsByStatus(statuses: RunStatus[], staleBefore?: Date, limit = 50): Promise<RunRow[]> {
  if (!isRunsEnabled()) return [];
  const db = await resolveOptionalDb();
  if (!db) return [];
  try {
    const { inArray, lt } = await import("drizzle-orm");
    if (staleBefore) {
      return await db.select().from(runs).where(and(inArray(runs.status, statuses), lt(runs.updatedAt, staleBefore))).limit(limit);
    }
    return await db.select().from(runs).where(inArray(runs.status, statuses)).limit(limit);
  } catch (err) {
    console.warn("[runsRepository] listRunsByStatus failed:", (err as Error)?.message || err);
    return [];
  }
}
