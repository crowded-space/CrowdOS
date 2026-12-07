import type { Server as HttpServer } from "node:http";
import path from "node:path";
import { Server } from "socket.io";
import { eq } from "drizzle-orm";
import os from "node:os";
import { z } from "zod";
import { env } from "../config/env.js";

import { EventBroker } from "../../EventBroker/event-broker-gate.js";
import { getSharedBroker, setSharedBroker } from "../../EventBroker/event-broker-gate.js";
import { MentionParser } from "../core/mention-parser.js";
import { channelGate } from "../../Channels/channel-gate.js";
import { browserGate } from "../../Browser/browser-gate.js";
import {
  appendSystemWarning,
  dispatchChannelMessage,
  executeRunScoped,
  executeWithCancel,
} from "../core/message-dispatch.js";
import { isDirectLoopbackSocket, resolveSocketIdentity } from "./socket-auth.js";
import type { SocketIdentity } from "./socket-auth.js";
import { pinGate } from "../auth/pin-gate.js";
import { createSocketRateLimiter } from "./rate-limiter.js";
import {
  browserRoom,
  channelRoom,
  workspaceRoom,
  isWorkspaceRoom,
  parseChannelRoom,
} from "./room-keys.js";
import { runtimeGate } from "../../Runtime/runtime-gate.js";
import { composerModeToRuntime, runtimeTypeFromString } from "../../Runtime/types.js";
import { IndexBuilder } from "../core/index-builder.js";
import { getDb } from "../config/database.js";
import { startHeartbeatSystem } from "../core/agent-heartbeat.js";
import { agents, channels, categories, workspaces, runtimeOverrides } from "../../db/schema.js";
import { desc, gt, and, isNull, lt, sql } from "drizzle-orm";
import type {
  SocketClientToServerEvents,
  SocketServerToClientEvents,
  EventEnvelope,
  BrokerEventType,
} from "../../EventBroker/event-broker-gate.js";
import type { AgentProfile } from "../../Agents/agent-gate.js";
import { logMetric, logWarn } from "../core/structured-log.js";
import { queueGate } from "../../Queue/queue-gate.js";
import { activeRuns, beginRun, cancelTargets, endRun, runKey, DuplicateRunError } from "../core/active-runs.js";

const mentionParser = new MentionParser();
// Agent execution is routed through runtimeGate
export let globalBroker: EventBroker | null = null;

const nonEmptyIdSchema = z.string().trim().min(1);

const channelJoinSchema = z.union([
  nonEmptyIdSchema,
  z.object({
    channelId: nonEmptyIdSchema,
    workspaceId: z.string().optional().nullable(),
  }),
]);

const workspaceJoinSchema = z.union([
  nonEmptyIdSchema,
  z.object({
    workspaceId: nonEmptyIdSchema,
  }),
]);

const channelLeaveSchema = z.union([
  nonEmptyIdSchema,
  z.object({
    channelId: nonEmptyIdSchema,
    workspaceId: z.string().optional().nullable(),
  }),
]);

const workspaceLeaveSchema = z.union([
  nonEmptyIdSchema,
  z.object({
    workspaceId: nonEmptyIdSchema,
  }),
]);

const browserSubSchema = z
  .object({
    workspaceId: nonEmptyIdSchema.optional(),
  })
  .optional();

const userCancelSchema = z.object({
  channelId: nonEmptyIdSchema,
  agentId: nonEmptyIdSchema.optional().nullable(),
  runId: nonEmptyIdSchema.optional().nullable(),
});

const userMessageSchema = z.object({
  channelId: nonEmptyIdSchema,
  content: z.string().min(1),
  mentions: z.array(z.string()).optional(),
  mode: z.string().optional().nullable(),
  runtimeMode: z.string().optional().nullable(),
  authorName: z.string().optional().nullable(),
  authorTag: z.string().optional().nullable(),
  userPreference: z.string().optional().nullable(),
});

const runIdPayloadSchema = z.object({
  runId: nonEmptyIdSchema,
});

const runCompUndoSchema = z.object({
  runId: nonEmptyIdSchema,
  compId: nonEmptyIdSchema,
});

const approvalDecideSchema = z.object({
  approvalId: nonEmptyIdSchema,
  decision: z.enum(["approved", "denied"]),
  scope: z.string().optional().nullable(),
});

let prevCpuUsage: NodeJS.CpuUsage | null = null;
let prevCpuTimeNs: bigint | null = null;

function sampleCpuPercent(): number {
  const nowNs = process.hrtime.bigint();
  if (!prevCpuUsage || prevCpuTimeNs === null) {
    prevCpuUsage = process.cpuUsage();
    prevCpuTimeNs = nowNs;
    return 0;
  }
  const delta = process.cpuUsage(prevCpuUsage);
  const elapsedUs = Number(nowNs - prevCpuTimeNs) / 1000;
  prevCpuUsage = process.cpuUsage();
  prevCpuTimeNs = nowNs;
  if (elapsedUs <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round(((delta.user + delta.system) / elapsedUs) * 1000) / 10));
}

function sanitizeSocketErrorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/database_url is not set/i.test(msg)) {
    return "Database unavailable in local mode.";
  }
  return msg;
}

function extractHandshakePin(handshake: {
  auth?: Record<string, unknown>;
  headers?: Record<string, string | string[] | undefined>;
}): string | null {
  const authPin = handshake.auth?.pin;
  if (typeof authPin === "string" && authPin.trim()) return authPin.trim();
  const headerPin = handshake.headers?.["x-pin"];
  const rawHeader = Array.isArray(headerPin) ? headerPin[0] : headerPin;
  if (typeof rawHeader === "string" && rawHeader.trim()) return rawHeader.trim();
  return null;
}

/**
 * CrowdOS §10: multi-mention executes serially — B sees A's output via the
 * shared channel context committed before the next dispatch starts.
 * Each task is isolated (allSettled semantics) so one failure never
 * fails its siblings. MAX_PARALLEL_AGENTS is intentionally ignored.
 */
async function runBoundedBatch(
  tasks: ReadonlyArray<() => Promise<void>>,
  _limit?: number,
): Promise<PromiseSettledResult<void>[]> {
  const results: PromiseSettledResult<void>[] = new Array(tasks.length);
  for (let index = 0; index < tasks.length; index++) {
    try {
      await tasks[index]();
      results[index] = { status: "fulfilled", value: undefined };
    } catch (reason) {
      results[index] = { status: "rejected", reason };
    }
  }
  return results;
}

// Per-process handle on the active socket rate limiter (SEC-5 fold-in).
// Same-folder tests read it to verify disconnect cleanup; not a public API.
// CAN-1: activeRuns() snapshots the in-flight run registry for tests/diagnostics.
export const _socketsInternals: {
  limiter: ReturnType<typeof createSocketRateLimiter> | null;
  activeRuns: () => Array<{ key: string; controller: AbortController; startedAt: number }>;
} = {
  limiter: null,
  activeRuns: () =>
    Array.from(activeRuns.entries()).flatMap(([key, entries]) =>
      entries.map((entry) => ({ key, controller: entry.controller, startedAt: entry.startedAt })),
    ),
};

export { DuplicateRunError };

// Agent execution is handled by RuntimeExecutor

async function triggerSystemWarning(broker: EventBroker, channelId: string, content: string): Promise<void> {
  await appendSystemWarning(channelId, content, broker);
}

async function emitRuntimeSnapshot(target: any): Promise<void> {
  const t0 = performance.now();
  try {
    // C3 local-first, record-only DB: the snapshot unions each workspace's
    // record database (best-effort fan-out) with the local file tier, local
    // winning on id collision (same rule as mergeRoster). No env-pool read —
    // with zero record URLs this is pure local. Local files are always read
    // (dual-write keeps them mirroring PG), so the snapshot never depends on
    // a database being up.
    const { listWorkspaceRecords } = await import("../../Workspace/workspace-gate.js");
    const { agentGate } = await import("../../Agents/agent-gate.js");
    const records = await listWorkspaceRecords().catch(() => []);
    const roster = await agentGate.listLocalAgents({}).catch(() => []);
    if (!records.some((w: any) => w.databaseUrl?.trim())) {
      const memUsedMb = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
      const cpuPercent = sampleCpuPercent();
      target.emit("runtime:snapshot", {
        workspaces: records.map((w: any) => ({
          id: w.id, name: w.name, ownerId: "system", status: "ACTIVE",
          rootPath: path.basename(w.rootPath || "") || w.id, permissions: {}, constraints: {},
          metadata: {}, createdAt: w.createdAt, updatedAt: w.updatedAt,
        })),
        agents: roster.map((ag: any) => ({
          id: ag.id, name: ag.name, title: ag.title, species: ag.species || "AI Assistant",
          avatar: ag.avatar || "🤖", authorityLevel: ag.authorityLevel,
          status: ag.status || "idle", instructionModuleId: ag.instructionModuleId,
          modelModuleId: ag.modelModuleId, toolkitModuleId: ag.toolkitModuleId,
          isOmniscient: ag.isOmniscient || false,
          createdAt: ag.createdAt, updatedAt: ag.updatedAt,
        })),
        swarms: [],
        escalations: [],
        sandboxes: records.map((w: any) => ({
          sandboxId: `sb-${w.id}`, workspaceId: w.id, status: "idle" as const,
          activeProcesses: [], memoryUsedMb: memUsedMb, cpuUsagePercent: cpuPercent,
          lastUpdated: new Date().toISOString(),
        })),
        overrides: [],
        runtimeHealth: { status: "healthy" as const, timestamp: new Date().toISOString() },
      });
      try { logMetric({ stage: 'snapshot.emit', durationMs: Math.round(performance.now() - t0) }); } catch {}
      return;
    }
    // Column projection: snapshot maps a fixed field set — never SELECT * the
    // full rows (agents/workspaces carry wide jsonb + secret-adjacent columns).
    const wsById = new Map<string, any>();
    const agById = new Map<string, any>();
    const ovById = new Map<string, any>();
    for (const rec of records) {
      if (!(rec as any).databaseUrl?.trim()) continue;
      try {
        const { getWorkspaceDb } = await import("../../Workspace/workspace-gate.js");
        const { db } = await getWorkspaceDb(rec.id);
        const [wss, ags, ovs] = await Promise.all([
          db.query.workspaces.findMany({
            columns: { id: true, name: true, ownerId: true, status: true, rootPath: true, permissions: true, constraints: true, metadata: true, createdAt: true, updatedAt: true },
          }),
          db.query.agents.findMany({
            where: isNull(agents.archivedAt),
            columns: { id: true, name: true, title: true, species: true, avatar: true, authorityLevel: true, status: true, instructionModuleId: true, modelModuleId: true, toolkitModuleId: true, isOmniscient: true, createdAt: true, updatedAt: true },
          }),
          db.query.runtimeOverrides.findMany({
            columns: { id: true, targetAgentId: true, overrideType: true, instructionPatch: true, permissionPatch: true, createdBy: true, createdAt: true },
          }),
        ]);
        for (const w of wss) if (!wsById.has(w.id)) wsById.set(w.id, w);
        for (const a of ags) if (!agById.has(a.id)) agById.set(a.id, a);
        for (const o of ovs) if (!ovById.has(o.id)) ovById.set(o.id, o);
      } catch {
        // Dead database: the local tier below still represents the workspace.
      }
    }
    // Local tier overwrites on collision (local-first truth).
    for (const w of records) {
      wsById.set(w.id, {
        id: w.id, name: w.name, ownerId: "system", status: "ACTIVE",
        rootPath: w.rootPath, permissions: {}, constraints: {},
        metadata: {}, createdAt: new Date(w.createdAt), updatedAt: new Date(w.updatedAt),
      });
    }
    for (const ag of roster) {
      agById.set(ag.id, {
        ...ag,
        createdAt: new Date(ag.createdAt), updatedAt: new Date(ag.updatedAt),
      });
    }
    const dbWorkspaces = [...wsById.values()];
    const dbAgents = [...agById.values()];
    const dbOverrides = [...ovById.values()];

    // ponytail: legacy spawn_requests retired — Swarm gate owns DAG.
    const swarms: Array<{ swarmId: string; name: string; status: "active"; members: string[]; activeTasksCount: number; createdAt: string }> = [];

    // Real telemetry instead of hardcoded 42Mb (P0/P1 HQ5)
    const memUsedMb = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
    const cpuPercent = sampleCpuPercent();

    const snapshot = {
      workspaces: dbWorkspaces.map(ws => ({
        id: ws.id,
        name: ws.name,
        ownerId: ws.ownerId,
        status: ws.status,
        rootPath: path.basename(ws.rootPath || "") || ws.id,
        permissions: ws.permissions,
        constraints: ws.constraints,
        metadata: ws.metadata || {},
        createdAt: (ws.createdAt as Date)?.toISOString?.() ?? new Date().toISOString(),
        updatedAt: (ws.updatedAt as Date)?.toISOString?.() ?? new Date().toISOString(),
      })),
      agents: dbAgents.map(ag => ({
        id: ag.id,
        name: ag.name,
        title: ag.title,
        species: ag.species || "AI Assistant",
        avatar: ag.avatar || "🤖",
        authorityLevel: ag.authorityLevel,
        status: ag.status || "idle",
        instructionModuleId: ag.instructionModuleId,
        modelModuleId: ag.modelModuleId,
        toolkitModuleId: ag.toolkitModuleId,
        isOmniscient: ag.isOmniscient || false,
        createdAt: (ag.createdAt as Date)?.toISOString?.() ?? new Date().toISOString(),
        updatedAt: (ag.updatedAt as Date)?.toISOString?.() ?? new Date().toISOString(),
      })),
      swarms,
      escalations: [],
      sandboxes: dbWorkspaces.map(ws => ({
        sandboxId: `sb-${ws.id}`,
        workspaceId: ws.id,
        status: "idle" as const,
        activeProcesses: [],
        memoryUsedMb: memUsedMb,
        cpuUsagePercent: cpuPercent,
        lastUpdated: new Date().toISOString(),
      })),
      overrides: dbOverrides.map(ov => ({
        id: ov.id,
        agentId: ov.targetAgentId,
        type: ov.overrideType === "runtime_patch" ? "instruction" : "model",
        patch: (ov.instructionPatch || ov.permissionPatch || {}) as Record<string, any>,
        reason: ov.createdBy,
        active: true,
        createdAt: (ov.createdAt as Date)?.toISOString?.() ?? new Date().toISOString(),
      })),
      runtimeHealth: {
        status: "healthy" as const,
        timestamp: new Date().toISOString(),
      },
    };

    target.emit("runtime:snapshot", snapshot);
    const dt = Math.round(performance.now() - t0);
    try { logMetric({ stage: 'snapshot.emit', durationMs: dt }); } catch {}
  } catch (err) {
    console.error("[registerSocketServer] Failed to emit runtime snapshot:", err);
  }
}

export type RunExecutor = typeof runtimeGate.execute;

export interface SocketServerDeps {
  /** Test seam (CAN-1): inject a stub run executor; defaults to runtimeGate.execute. */
  executeRun?: RunExecutor;
}

export function registerSocketServer(httpServer: HttpServer, broker: EventBroker, deps: SocketServerDeps = {}) {
  globalBroker = broker;
  setSharedBroker(broker);

  const executeRun: RunExecutor = deps.executeRun ?? ((req) => runtimeGate.execute(req));

  const allowedOrigins = env.CLIENT_ORIGIN.split(",").map((o) => o.trim()).filter(Boolean);
  const allowedOriginSet = new Set(allowedOrigins);

  const io = new Server<SocketClientToServerEvents, SocketServerToClientEvents>(httpServer, {
    cors: {
      origin: (origin, cb) => {
        if (!origin) { cb(null, true); return; }
        if (allowedOriginSet.has(origin)) { cb(null, true); return; }
        if (
          process.env.DESKTOP_MODE === "1" &&
          (origin === "null" || origin === "app://crowdos" || /^http:\/\/127\.0\.0\.1(?::\d+)?$/.test(origin))
        ) {
          cb(null, true);
          return;
        }
        cb(new Error(`Socket CORS blocked: ${origin}`), false);
      },
      credentials: true,
    },
    // Enforce websocket origin via CORS above; do not allow arbitrary transports without auth
  });

  // SEC-2: per-socket token bucket for user-content events (see rateLimiter.ts).
  const messageLimiter = createSocketRateLimiter();
  _socketsInternals.limiter = messageLimiter;

  // B3 live view: workspaceId -> socket ids currently subscribed. One capture
  // loop per workspace (not per socket), otherwise N viewers emit N frames.
  const browserStreamSubs = new Map<string, Set<string>>();

  // SEC-2 handshake trust boundary: identity is derived server-side from the
  // credential in socket.handshake.auth (or Authorization/x-api-key header).
  // Keyless handshakes are accepted only from direct loopback peers (same-machine
  // single user — REST parity, proxy-aware); the loopback identity is minted here,
  // never from client claims. Rejection here means the socket never reaches any
  // connection handler.
  io.use(async (socket, next) => {
    try {
      const keyed = await resolveSocketIdentity(socket.handshake as any);
      const identity: SocketIdentity | null =
        keyed ??
        (isDirectLoopbackSocket(socket.handshake as any)
          ? { mode: "loopback", userId: "local-user", workspaceId: "default" }
          : null);
      if (!identity) {
        next(new Error("Unauthorized"));
        return;
      }
      socket.data.identity = identity;
      socket.data.userId = identity.userId;
      socket.data.workspaceId = identity.workspaceId;
      socket.data.pin = extractHandshakePin(socket.handshake as any);
      next();
    } catch (err) {
      next(err instanceof Error ? err : new Error("Unauthorized"));
    }
  });

  // Room-scoped broadcast (P0-6): never io.emit globally for channel/workspace events.
  // D6: no durable_events dual-write. The per-message commit + sequence counter
  // (§29) is the event stream; catch-up is message refetch, not event replay.
  // §30: every room is workspace-namespaced (room-keys.ts) so two workspaces
  // sharing a channel id can never receive each other's events.

  /**
   * §30 fan-out helper: workspaces whose sockets currently observe a channel id.
   *
   * The authoritative answer is the live adapter itself: a channel room is
   * `ws:<workspaceId>:channel:<channelId>`, so scanning live rooms yields exactly
   * the scopes that have a member — and every one of them is already
   * workspace-scoped, so the result can never cross a workspace boundary.
   * Rooms disappear from the adapter when their last member disconnects, so this
   * needs no bookkeeping and cannot go stale.
   */
  const observedScopesForChannel = (channelId: string): string[] => {
    const scopes: string[] = [];
    for (const room of io.sockets.adapter.rooms.keys()) {
      const parsed = parseChannelRoom(room);
      if (parsed && parsed.channelId === channelId) scopes.push(parsed.workspaceId);
    }
    return scopes;
  };

  broker.onAny((event) => {
    const channelId = (event as any).channelId || (event.payload as any)?.channelId;
    const payloadWorkspaceId = (event.payload as any)?.workspaceId;

    // EVT-0: emit the full envelope — correlation fields at top level, payload nested
    const envelope: EventEnvelope = {
      eventId: event.eventId,
      seq: event.seq ?? null,
      timestamp: event.timestamp,
      type: event.type,
      payload: event.payload,
    };

    if (channelId) {
      // §30 scoping stays SYNCHRONOUS so event ordering is unchanged.
      // A socket only ever joins rooms of its OWN workspace, so every room
      // below is workspace-scoped by construction and cannot cross a boundary.
      // Scope resolution:
      //   1. payload workspaceId (message:new carries the message row's) —
      //      authoritative when present, because the producing domain knows
      //      which workspace the row belongs to;
      //   2. otherwise the live channel rooms for this channel id, which are
      //      exactly the scopes currently observing it.
      const scopes = payloadWorkspaceId ? [payloadWorkspaceId] : observedScopesForChannel(channelId);
      for (const workspaceId of scopes) {
        io.to(channelRoom(workspaceId, channelId)).emit(event.type, envelope as never);
      }
      // The workspace-room mirror keeps its exact previous semantics: only a
      // payload-tagged channel event reaches the workspace room, so a socket
      // that never joined the channel is not woken by its traffic (SEC-2).
      if (payloadWorkspaceId) io.to(workspaceRoom(payloadWorkspaceId)).emit(event.type, envelope as never);
      // SEC-2: the workspace:default mirror fan-out is gone — channel events are
      // delivered only to sockets that actually joined the channel/workspace room.
    } else if (payloadWorkspaceId) {
      io.to(workspaceRoom(payloadWorkspaceId)).emit(event.type, envelope as never);
    } else {
      const wsRooms = Array.from(io.sockets.adapter.rooms.keys()).filter((room) => isWorkspaceRoom(room));
      if (wsRooms.length > 0) {
        for (const room of wsRooms) {
          io.to(room).emit(event.type, envelope as never);
        }
      } else if (allowedOrigins.includes("*") || allowedOrigins.some((o) => o.includes("localhost"))) {
        io.emit(event.type, envelope as never);
      }
    }
  });

  // Register permanent index count listener for all new messages!
  broker.on("message:new", undefined, async (event) => {
    try {
      const msg = event.payload;
      await IndexBuilder.incrementMessageCount(msg.channelId);
    } catch (err) {
      console.error("[EventBroker] Failed to increment channel message count:", err);
    }
  });

  // Setup periodic background indexing for stale channels (drift >= 10 messages) every 10 minutes
  const isBullMqMode = queueGate.mode() === "bullmq";
  if (!isBullMqMode) {
    const reindexInterval = setInterval(async () => {
      try {
        await IndexBuilder.reindexStaleChannels(broker);
      } catch (err) {
        console.error("[IndexBuilder] Background reindexing task failed:", err);
      }
    }, 10 * 60 * 1000);
    // Same rule as the snapshot timer below: a background maintenance tick
    // must never hold the event loop open. Without unref the API refuses to
    // exit on its own (and every test that builds a server leaks a timer).
    reindexInterval.unref?.();
  }

  // Periodic snapshot broadcast to prevent drift (every 15 seconds).
  // Skipped entirely when no clients are connected — avoids 4 full-table
  // queries per tick burning DB capacity in an idle server.
  // QUE-2: when bullmq mode, this local timer is replaced by the maintenance
  // repeatable `snapshot-full` (15s) so API does not burn DB while idle.
  if (!isBullMqMode) {
    const snapshotInterval = setInterval(() => {
      if (io.sockets.sockets.size > 0) {
        emitRuntimeSnapshot(io);
      }
    }, 15000);
    snapshotInterval.unref?.();
  }

  // Agent heartbeat toucher + zombie orphan sweeper (P0-4)
  // QUE-2: local timers skipped when bullmq repeatables cover them.
  if (!isBullMqMode) {
    startHeartbeatSystem(broker);
  }

  io.on("connection", (socket) => {
    // SEC-2: identity comes exclusively from the verified handshake middleware.
    // Client-supplied userId/workspaceId claims are ignored.
    const identity: SocketIdentity = socket.data.identity;

    // Auto-join the identity's own workspace scope room only. The unconditional
    // `workspace:default` mirror join was removed with the mirror fan-out (SEC-2).
    // §30: rooms are workspace-namespaced — `ws:<workspaceId>`.
    socket.join(workspaceRoom(identity.workspaceId));

    const deny = (code: string, message: string) => {
      console.warn(`[Socket] ${code}: ${message} (identity=${identity.userId})`);
      socket.emit("error" as any, { code, message });
    };

    const socketPin: string | null =
      (socket.data as { pin?: string | null }).pin ?? extractHandshakePin(socket.handshake as any);

    const parsePayload = <T>(
      schema: z.ZodType<T>,
      payload: unknown,
      event: string,
      ack?: unknown,
      errorCode = "invalid_payload",
    ): { ok: true; data: T } | { ok: false } => {
      try {
        const parsed = schema.safeParse(payload);
        if (!parsed.success) {
          const message =
            parsed.error.issues
              .map((issue) => (issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
              .join("; ") || `Invalid ${event} payload`;
          if (typeof ack === "function") {
            try { (ack as (res: unknown) => void)({ ok: false, code: errorCode, message }); } catch {}
          }
          deny(errorCode, message);
          return { ok: false };
        }
        return { ok: true, data: parsed.data };
      } catch {
        const message = `Invalid ${event} payload`;
        if (typeof ack === "function") {
          try { (ack as (res: unknown) => void)({ ok: false, code: errorCode, message }); } catch {}
        }
        deny(errorCode, message);
        return { ok: false };
      }
    };

    // Server-side room admission checks (SEC-2). The schema has no per-user
    // channel membership/visibility model; the strongest real rule available is:
    // verified key identity + channel/workspace must exist server-side via gates.
    //
    // §30 adds the workspace boundary: the room key is derived from the
    // CHANNEL's owning workspace (server truth, never a client claim), and a
    // socket that declared a real workspace may only join channels of that
    // workspace. Legacy channels with no workspaceId are global by design
    // (migration 0018 convention) and stay joinable from any workspace; the
    // loopback/apikey identity's "default" is the unscoped single-user
    // placeholder used across this codebase ("?? default"), not a tenant.
    const DEFAULT_WORKSPACE_SCOPE = "default";

    /** Effective workspace of this socket (declared via workspace:join, else identity). */
    const socketWorkspace = (): string =>
      (socket.data as { workspaceId?: string }).workspaceId ?? identity.workspaceId ?? DEFAULT_WORKSPACE_SCOPE;

    const isChannelInSocketWorkspace = (channelWs: string | null): boolean => {
      if (channelWs === null) return true;
      if (identity.workspaceId !== DEFAULT_WORKSPACE_SCOPE && channelWs !== identity.workspaceId) {
        return false;
      }
      const declared = socketWorkspace();
      if (declared !== DEFAULT_WORKSPACE_SCOPE && declared !== channelWs) {
        return false;
      }
      return true;
    };

    /**
     * AP-009/APR-2: approval:decide / approval:list bypass the REST tenant hook
     * (x-workspace-id), so bare getDb() inside approvalGate/runsGate resolved
     * the global pool — in split-DB deployments decide read/updated the wrong
     * database ("not_found"/cross-tenant) and list came back empty. Run those
     * handlers inside the socket's workspace handle, mirroring
     * executeRunScoped's discipline: local-only/unresolvable workspaces degrade
     * to the unscoped path with one structured warn (fail-open, never silent).
     */
    const runWithSocketWorkspace = async <T>(fn: () => Promise<T>): Promise<T> => {
      const ws = socketWorkspace();
      const degrade = (reason: string): void => {
        try {
          logWarn({ stage: "socket.approval.scope_degraded", workspaceId: ws, reason });
        } catch {
          // logging must never break the handler
        }
      };
      const { runWithDb, dbForWorkspace } = await import("../config/database.js");
      let failReason: string | null = null;
      const db = await dbForWorkspace(ws).catch((err: unknown) => {
        failReason = err instanceof Error ? err.message : String(err);
        return null;
      });
      if (!db) {
        degrade(failReason ?? "resolver_null");
        return fn();
      }
      // fn errors propagate to the handler's catch (error emit); never re-run
      // the handler body on failure — a decide must not execute twice.
      return await runWithDb(db, fn);
    };

    /**
     * §30 channel-room admission. Returns the room to join, or a denial reason.
     *
     * The room key comes from the CHANNEL's owning workspace (server truth via
     * the gate, never a client claim). A socket whose effective workspace is a
     * real workspace may only join channels of that workspace. Legacy channels
     * with no workspaceId are global by design (migration 0018 convention) and
     * stay joinable; the "default" placeholder identity is the unscoped
     * single-user scope it already is everywhere else in this codebase.
     */
    const resolveChannelRoom = async (
      cid: string,
    ): Promise<{ room: string; workspaceId: string } | { deny: "channel_not_found" | "channel_forbidden" }> => {
      let row: unknown = null;
      try {
        row = await channelGate.get(cid);
      } catch {
        row = null;
      }
      if (!row) return { deny: "channel_not_found" };
      const rawWorkspaceId = (row as { workspaceId?: string | null }).workspaceId ?? null;
      const channelWorkspaceId = rawWorkspaceId ?? DEFAULT_WORKSPACE_SCOPE;
      if (!isChannelInSocketWorkspace(rawWorkspaceId)) {
        return { deny: "channel_forbidden" };
      }
      return { room: channelRoom(channelWorkspaceId, cid), workspaceId: channelWorkspaceId };
    };

    const canJoinWorkspaceRoom = async (wid: string): Promise<boolean> => {
      try {
        // C3 local-first: registry first (works without DATABASE_URL), DB second.
        const { getWorkspaceRecord } = await import("../../Workspace/workspace-gate.js");
        if (await getWorkspaceRecord(wid).catch(() => null)) return true;
        const ws = await getDb().query.workspaces.findFirst({ where: eq(workspaces.id, wid) });
        return Boolean(ws);
      } catch {
        return false;
      }
    };

    // Explicit channel join handler for room-scoped broadcast.
    // §30: the room is `ws:<workspaceId>:channel:<channelId>` — the workspace
    // comes from the channel row, so the same channel id in two workspaces maps
    // to two distinct rooms and neither socket can observe the other.
    socket.on("channel:join" as any, async (data: unknown, ack?: unknown) => {
      const parsed = parsePayload(channelJoinSchema, data, "channel:join", ack);
      if (!parsed.ok) return;
      const cid = typeof parsed.data === "string" ? parsed.data : parsed.data.channelId;

      if (!(await pinGate.verifyWorkspacePinForSocket(socketWorkspace(), socketPin))) {
        deny("pin_required", "Screenlock PIN required.");
        return;
      }

      const resolved = await resolveChannelRoom(cid);
      if ("deny" in resolved) {
        deny(resolved.deny, resolved.deny === "channel_forbidden"
          ? `Channel ${cid} belongs to another workspace`
          : `Unknown or inaccessible channel ${cid}`);
        return;
      }
      if (!(await pinGate.verifyWorkspacePinForSocket(resolved.workspaceId, socketPin))) {
        deny("pin_required", `Screenlock PIN required for workspace ${resolved.workspaceId}`);
        return;
      }
      socket.join(resolved.room);
      // D6: no server replay. Catch-up is message refetch
      // (GET /api/channels/:id/messages on setActiveChannel).
    });
    socket.on("workspace:join" as any, async (data: unknown, ack?: unknown) => {
      const parsed = parsePayload(workspaceJoinSchema, data, "workspace:join", ack);
      if (!parsed.ok) return;
      const wid = typeof parsed.data === "string" ? parsed.data : parsed.data.workspaceId;

      if (identity.workspaceId !== DEFAULT_WORKSPACE_SCOPE && wid !== identity.workspaceId) {
        deny("workspace_forbidden", `Workspace ${wid} is outside key scope`);
        return;
      }
      if (!(await pinGate.verifyWorkspacePinForSocket(wid, socketPin))) {
        deny("pin_required", `Screenlock PIN required for workspace ${wid}`);
        return;
      }
      if (!(await canJoinWorkspaceRoom(wid))) {
        deny("workspace_not_found", `Unknown or inaccessible workspace ${wid}`);
        return;
      }
      socket.join(workspaceRoom(wid));
      socket.data.workspaceId = wid;
    });
    // D1 switch teardown: client leaves rooms it no longer observes so
    // cross-workspace events stop arriving after enter/switch.
    // §30: leave uses the same namespaced keys as join. The channel scope is
    // derived from the channel row so a leave always targets the room the join
    // created; a failed lookup falls back to the socket's own workspace scope.
    socket.on("channel:leave" as any, async (data: unknown, ack?: unknown) => {
      const parsed = parsePayload(channelLeaveSchema, data, "channel:leave", ack);
      if (!parsed.ok) return;
      const cid = typeof parsed.data === "string" ? parsed.data : parsed.data.channelId;
      try {
        let row: unknown = null;
        try {
          row = await channelGate.get(cid);
        } catch {
          row = null;
        }
        const channelWorkspaceId =
          (row as { workspaceId?: string | null } | null)?.workspaceId || socketWorkspace();
        socket.leave(channelRoom(channelWorkspaceId, cid));
      } catch {}
    });
    socket.on("workspace:leave" as any, (data: unknown, ack?: unknown) => {
      const parsed = parsePayload(workspaceLeaveSchema, data, "workspace:leave", ack);
      if (!parsed.ok) return;
      const wid = typeof parsed.data === "string" ? parsed.data : parsed.data.workspaceId;
      try { socket.leave(workspaceRoom(wid)); } catch {}
      if (socket.data.workspaceId === wid) socket.data.workspaceId = undefined;
    });

    // B3 live view. The room is `browser:<workspaceId>` — deliberately outside
    // the `ws:` scheme so the global-event fan-out cannot reach it. The 1 fps
    // loop is refcounted per workspace: the sink broadcasts once to the room,
    // so a second viewer reuses the same capture instead of doubling frames.
    socket.on("browser:subscribe", async (data: unknown, ack?: unknown) => {
      const parsed = parsePayload(browserSubSchema, data, "browser:subscribe", ack);
      if (!parsed.ok) return;
      const epoch = ((socket.data as any).browserEpoch ?? 0) + 1;
      (socket.data as any).browserEpoch = epoch;
      const workspaceId = parsed.data?.workspaceId ?? identity.workspaceId;
      if (
        (identity.workspaceId !== DEFAULT_WORKSPACE_SCOPE && workspaceId !== identity.workspaceId) ||
        (socketWorkspace() !== DEFAULT_WORKSPACE_SCOPE && workspaceId !== socketWorkspace())
      ) {
        deny("workspace_forbidden", `Workspace ${workspaceId} is outside socket scope`);
        return;
      }
      if (!(await pinGate.verifyWorkspacePinForSocket(workspaceId, socketPin))) {
        deny("pin_required", `Screenlock PIN required for workspace ${workspaceId}`);
        return;
      }
      if (!(await canJoinWorkspaceRoom(workspaceId))) {
        deny("workspace_not_found", `Unknown or inaccessible workspace ${workspaceId}`);
        return;
      }
      // The await opens a window: disconnect cleanup cannot see a subscription
      // that was not registered yet, so re-check the socket and the epoch.
      if (!socket.connected || (socket.data as any).browserEpoch !== epoch) return;
      socket.join(browserRoom(workspaceId));
      let subscribers = browserStreamSubs.get(workspaceId);
      if (!subscribers) {
        subscribers = new Set();
        browserStreamSubs.set(workspaceId, subscribers);
      }
      const firstSubscriber = subscribers.size === 0;
      subscribers.add(socket.id);
      if (firstSubscriber) {
        browserGate.subscribeStream(workspaceId, {
          onFrame: (frame) => io.to(browserRoom(frame.workspaceId)).emit("browser:frame", frame),
          onState: (state) => io.to(browserRoom(state.workspaceId)).emit("browser:state", state),
        });
      }
    });

    socket.on("browser:unsubscribe", (data: unknown, ack?: unknown) => {
      const parsed = parsePayload(browserSubSchema, data, "browser:unsubscribe", ack);
      if (!parsed.ok) return;
      const workspaceId = parsed.data?.workspaceId ?? identity.workspaceId;
      // Bump before the refcount work so a subscribe still waiting on the
      // workspace-access await can no longer commit.
      (socket.data as any).browserEpoch = ((socket.data as any).browserEpoch ?? 0) + 1;
      // Every unsubscribe leaves the room; the refcount only controls the loop.
      try { socket.leave(browserRoom(workspaceId)); } catch {}
      const subscribers = browserStreamSubs.get(workspaceId);
      if (!subscribers || !subscribers.delete(socket.id)) return;
      if (subscribers.size === 0) {
        browserStreamSubs.delete(workspaceId);
        browserGate.unsubscribeStream(workspaceId);
      }
    });

    // Immediately emit snapshot on connection (scoped to socket only)
    emitRuntimeSnapshot(socket);

    // User-initiated cancellation (HM2/CAN-1): abort in-flight runs for a
    // channel, optionally scoped to a single agent. Every active controller for
    // the key is aborted (the registry is array-safe), and the runtime layer
    // converts the abort into status 'cancelled' (no failure message persisted).
    // Audit HIGH-2: with a `runId`, the abort is scoped to that ONE run (the
    // executor binds row ids onto the signals), so Stop on a jobs card can
    // never kill unrelated runs sharing the channel.
    socket.on("user:cancel", async (payload: unknown, ack?: unknown) => {
      if (identity.mode === "apikey") {
        const rank: Record<string, number> = { viewer: 1, operator: 2, admin: 3 };
        if ((rank[identity.role ?? "viewer"] ?? 0) < 2) {
          deny("forbidden", "Requires operator role.");
          return;
        }
      }
      const parsed = parsePayload(userCancelSchema, payload, "user:cancel", ack);
      if (!parsed.ok) return;
      const { channelId, agentId, runId } = parsed.data;
      let channelRow: unknown = null;
      try {
        channelRow = await channelGate.get(channelId);
      } catch {
        channelRow = null;
      }
      if (!channelRow) {
        deny("channel_not_found", `Unknown or inaccessible channel ${channelId}`);
        return;
      }
      const channelWs = (channelRow as { workspaceId?: string | null }).workspaceId ?? null;
      if (!isChannelInSocketWorkspace(channelWs)) {
        deny("channel_forbidden", `Channel ${channelId} belongs to another workspace`);
        return;
      }
      let cancelled = 0;
      for (const { key, entry } of cancelTargets({
        channelId,
        agentId: agentId ?? undefined,
        runId: runId ?? undefined,
      })) {
        const runAgent = entry.agentId ?? key.slice(key.indexOf(":") + 1);
        cancelled++;
        if (runAgent) {
          broker.emit("agent:status", { agentId: runAgent, status: "idle" }, { channelId });
        }
        entry.controller.abort(new Error(`Run cancelled by user (channel=${channelId}).`));
      }
      // Cross-process cancel (Stage 6A): in BullMQ mode, propagate cancel over
      // Redis pub/sub (`crowdos:cancel:<runId>`) so remote worker processes abort too.
      let publishedRemote = 0;
      if (queueGate.mode() === "bullmq") {
        const cancelReason = `Run cancelled by user (channel=${channelId}).`;
        if (runId) {
          if (await queueGate.publishRunCancel(runId, cancelReason)) publishedRemote++;
        } else {
          try {
            const { runsGate, isTerminal } = await import("../../Runs/runs-gate.js");
            const recent = await runsGate.listRecent({
              workspaceId: channelWs ?? undefined,
              limit: 50,
            });
            for (const row of recent.runs) {
              if (row.channelId !== channelId) continue;
              if (agentId && row.agentId !== agentId) continue;
              if (!isTerminal(row.status as any)) {
                if (await queueGate.publishRunCancel(row.id, cancelReason)) publishedRemote++;
              }
            }
          } catch {}
        }
      }
      console.log(`[Socket] user:cancel in #${channelId}${agentId ? ` agent=${agentId}` : ""}${runId ? ` run=${runId}` : ""} — aborted ${cancelled} local run(s), published ${publishedRemote} remote cancel(s)`);
    });

    socket.on("user:message", async (payload: unknown, ack?: unknown) => {
      if (identity.mode === "apikey") {
        const rank: Record<string, number> = { viewer: 1, operator: 2, admin: 3 };
        if ((rank[identity.role ?? "viewer"] ?? 0) < 2) {
          deny("forbidden", "Requires operator role.");
          return;
        }
      }
      // SEC-5: token-bucket throttle on user-content-producing events.
      if (!messageLimiter.consume(socket.id)) {
        deny("rate_limited", "Message rate limit exceeded.");
        return;
      }

      const parsed = parsePayload(userMessageSchema, payload, "user:message", ack);
      if (!parsed.ok) return;

      const {
        channelId,
        content,
        mode,
        runtimeMode,
        authorName: rawAuthorName,
        authorTag: rawTag,
        userPreference: rawPref,
      } = parsed.data;
      const rawMode = mode ?? runtimeMode ?? undefined;
      let explicitRuntime = composerModeToRuntime(rawMode);
      // §6: the pin is a RUNTIME (validated against the runtime set on write),
      // not a composer mode. It is resolved independently and handed to the
      // Router as a preference, so tier rules and rollback flags still apply.
      // The pin itself is resolved by the shared dispatch - one owner for the
      // ladder a message and a cron wake both go through.
      if (explicitRuntime) {
        console.log(`[Router] Override->${explicitRuntime} (from mode="${rawMode}") in #${channelId}`);
      }

      // Owning channel row once per message: admission + workspace stamping +
      // default-target resolution share it (was 3 duplicate lookups).
      const msgChannel = await channelGate.get(channelId).catch(() => null);
      const msgChannelWs = (msgChannel as { workspaceId?: string | null } | null)?.workspaceId ?? null;
      if (msgChannel && !isChannelInSocketWorkspace(msgChannelWs)) {
        deny("channel_forbidden", `Channel ${channelId} belongs to another workspace`);
        return;
      }
      // Workspace stamp for runs/agent rows (message rows resolve it via gate).
      const msgWorkspaceId = msgChannelWs ?? socketWorkspace();

      if (!(await pinGate.verifyWorkspacePinForSocket(msgWorkspaceId, socketPin))) {
        deny("pin_required", `Screenlock PIN required for workspace ${msgWorkspaceId}`);
        return;
      }

      // Auto-join the target channel so the sender receives scoped events —
      // only after the same §30 workspace-scoped admission check as channel:join.
      if (msgChannel) {
        const autoJoinWorkspaceId = msgChannelWs ?? DEFAULT_WORKSPACE_SCOPE;
        socket.join(channelRoom(autoJoinWorkspaceId, channelId));
      }

      try {
        // 1. Resolve and parse mentions from content
        // AGT-003: same workspace scope as the roster below.
        const resolvedMentions = await mentionParser.parseMentions(content, msgWorkspaceId);

        // 2. Persist the human operator's message — author identity is the
        // server-verified key identity; client authorId/authorName claims are
        // advisory only and never persisted (SEC-2). Messages owns the table.
        // authorTag rides in metadata (no schema change); userPreference is
        // never persisted — it threads per-request into runtime context.
        const authorId = identity.userId;
        const authorName = identity.mode === "apikey"
          ? (identity.label || identity.keyId || authorId)
          : (typeof rawAuthorName === "string" && rawAuthorName.trim()
            ? rawAuthorName.trim().slice(0, 80)
            : (authorId === "user-1" ? "Juan Hamzah" : authorId));
        const authorTag = typeof rawTag === "string" && rawTag.trim()
          ? rawTag.trim().slice(0, 24)
          : "Human";
        const userPreference = typeof rawPref === "string" && rawPref.trim()
          ? rawPref.trim().slice(0, 2000)
          : null;

        const operatorContext = userPreference
          ? { name: authorName, tag: authorTag, preference: userPreference }
          : null;

        console.log(`[Socket] user:message received in channel ${channelId}: "${content}" (resolved mentions: ${resolvedMentions.length})`);

        // 3. Persist the message and run the dispatch ladder. ONE owner for
        // "a message reaches agents" (shared/core/message-dispatch.ts): the
        // scheduler posts a cron wake through the same path, so a wake
        // resolves its target exactly like a typed message does.
        const dispatchStartedAt = Date.now();
        const result = await dispatchChannelMessage({
          channelId,
          workspaceId: msgWorkspaceId,
          content,
          author: {
            id: authorId,
            name: authorName,
            level: "stakeholder",
            type: "user",
            tag: authorTag,
          },
          mentions: resolvedMentions as any,
          explicitRuntime,
          operatorContext,
          broker,
          mode:
            queueGate.mode() === "bullmq" && process.env.NODE_ENV !== "test"
              ? "queue"
              : "inline",
          executeRun: deps.executeRun,
        });
        logMetric({
          stage: "mention.dispatch",
          durationMs: Date.now() - dispatchStartedAt,
          agents: result.dispatched.length,
          parallel: 1,
        });
      } catch (error: any) {
        console.error("Error in user:message handler:", error);
        await triggerSystemWarning(broker, channelId, `System error processing message: ${error?.message || error}`);
      }
    });

    socket.on("run:resume" as any, async (payload: unknown, ack?: unknown) => {
      const parsed = parsePayload(runIdPayloadSchema, payload, "run:resume", ack, "invalid_run_id");
      if (!parsed.ok) return;
      const { runId } = parsed.data;
      if (identity.mode === "apikey") {
        const rank: Record<string, number> = { viewer: 1, operator: 2, admin: 3 };
        const need = 2;
        const have = rank[identity.role ?? "viewer"] ?? 0;
        if (have < need) {
          socket.emit("error" as any, { code: "forbidden", message: "Requires operator role." });
          return;
        }
      }
      try {
        await runWithSocketWorkspace(async () => {
          const socketWsId = socketWorkspace();
          const { runsGate } = await import("../../Runs/runs-gate.js");
          const existing = await runsGate.getById(runId, socketWsId);
          if (existing && (existing.workspaceId ?? DEFAULT_WORKSPACE_SCOPE) !== socketWsId) {
            socket.emit("error" as any, { code: "forbidden", message: "Run belongs to another workspace" });
            return;
          }
          const result = await runsGate.resumeRun(runId, socketWsId);
          if (!result) {
            socket.emit("error" as any, { code: "not_resumable", message: `run ${runId} not resumable` });
            return;
          }
          const { run, checkpoint } = result;
          if ((run.workspaceId ?? DEFAULT_WORKSPACE_SCOPE) !== socketWsId) {
            socket.emit("error" as any, { code: "forbidden", message: "Run belongs to another workspace" });
            return;
          }
          const resumeContext = checkpoint ? { watermarkSeq: checkpoint.watermarkSeq, completedCallIds: checkpoint.completedCallIds, historyRef: checkpoint.historyRef, updatedAt: checkpoint.updatedAt } : { watermarkSeq: 0, completedCallIds: [] as string[] };
          // audit MEDIUM-6: resume honors the run's original runtime. Only a
          // concrete known runtime is forwarded; "auto"/unknown values use the
          // same validator as the pin path and stay absent so the Router re-decides.
          // The validator's set matches queue/run-worker.ts KNOWN_RUNTIMES.
          const resumeExplicitRuntime = runtimeTypeFromString(run.runtimeType);
          const queueMode = queueGate.mode();
          // RUN-006 (socket leg): the ack carries delivery honesty like the REST
          // route — an enqueue failure used to emit run:resume:ok regardless.
          let delivery: "queued" | "inline" | "failed" = queueMode === "bullmq" ? "queued" : "inline";
          let deliveryDetail: string | null = null;
          if (queueMode === "bullmq") {
            const messageId = `resume:${run.id}:${Date.now()}`;
            try {
              await queueGate.enqueueRun({
                runId: run.id,
                channelId: run.channelId,
                agentId: run.agentId,
                messageId,
                userInput: "",
                workspaceId: run.workspaceId ?? undefined,
                ...(resumeExplicitRuntime ? { explicitRuntime: resumeExplicitRuntime } : {}),
                // @ts-ignore
                resumeContext,
                // @ts-ignore
                resumeFrom: checkpoint,
              } as unknown as never);
            } catch (err) {
              delivery = "failed";
              deliveryDetail = sanitizeSocketErrorMessage(err);
              console.error("[Socket] run:resume enqueue failed:", err instanceof Error ? err.message : String(err));
            }
            socket.emit("run:resume:ok" as any, { runId: run.id, status: run.status, resumeFrom: checkpoint, delivery, ...(deliveryDetail ? { deliveryDetail } : {}) });
          } else {
            const { agentGate } = await import("../../Agents/agent-gate.js");
            // Shared instance: runtime emits fan out + persist via the bridge above.
            const broker = globalBroker ?? getSharedBroker();
            if (!broker) {
              socket.emit("error" as any, { code: "broker_unavailable", message: "EventBroker not initialized." });
              return;
            }
            let agent: unknown = null;
            try {
              if (typeof (agentGate as unknown as Record<string, unknown>).getById === "function") {
                agent = await (agentGate as unknown as { getById: (id: string, db?: unknown, workspaceId?: string | null) => Promise<unknown> }).getById(run.agentId, undefined, socketWsId);
              }
            } catch {}
            if (!agent) {
              try {
                const list = await (agentGate as unknown as { list: (filters?: { workspaceId?: string }) => Promise<unknown[]> }).list({ workspaceId: socketWsId });
                agent = (list as Array<{ id: string }>).find((a) => a.id === run.agentId) ?? null;
              } catch {}
            }
            if (!agent) {
              // RUN-006 (socket leg): no agent resolved = nothing will execute
              // the resume; fail the queued row so it does not strand, and still
              // ack (delivery:failed) so the caller can tell lost from delivered.
              try {
                const { stateGate } = await import("../../State/state-gate.js");
                const failedOutcome = await stateGate.applyRunTransition({
                  runId: run.id,
                  to: "failed",
                  reason: "resume_agent_not_found",
                  errorCode: "AGENT_NOT_FOUND",
                  broker,
                  workspaceId: run.workspaceId ?? socketWsId,
                });
                const failedRow = failedOutcome?.row;
                if (failedRow) run.status = failedRow.status;
              } catch {}
              socket.emit("run:resume:ok" as any, { runId: run.id, status: run.status, delivery: "failed", deliveryDetail: `agent not found: ${run.agentId}` });
              return;
            }
            socket.emit("run:resume:ok" as any, { runId: run.id, status: run.status, delivery });
            // XD-016/ART-2: resume must ride the same tenant-scoped executor and
            // cancel registry as live dispatch.
            void executeWithCancel({
              agent: agent as any,
              channelId: run.channelId,
              workspaceId: run.workspaceId ?? "default",
              userInput: "",
              broker,
              runId: run.id,
              ...(resumeExplicitRuntime ? { explicitRuntime: resumeExplicitRuntime } : {}),
              resumeContext,
            }, deps.executeRun).catch((err) => {
              console.error("[Socket] run:resume inline execute failed:", err);
            });
          }
        });
      } catch (err) {
        console.error("[Socket] run:resume failed:", err);
        socket.emit("error" as any, { code: "resume_failed", message: sanitizeSocketErrorMessage(err) });
      }
    });

    socket.on("run:compensations:list" as any, async (payload: unknown, ack?: unknown) => {
      const parsed = parsePayload(runIdPayloadSchema, payload, "run:compensations:list", ack, "invalid_run_id");
      if (!parsed.ok) return;
      const { runId } = parsed.data;
      if (identity.mode === "apikey") {
        const rank: Record<string, number> = { viewer: 1, operator: 2, admin: 3 };
        if ((rank[identity.role ?? "viewer"] ?? 0) < 3) {
          socket.emit("error" as any, { code: "forbidden", message: "Requires admin role." });
          return;
        }
      }
      try {
        await runWithSocketWorkspace(async () => {
          const socketWsId = socketWorkspace();
          const { runsGate } = await import("../../Runs/runs-gate.js");
          const run = await runsGate.getById(runId, socketWsId);
          if (!run) {
            socket.emit("error" as any, { code: "not_found", message: `run ${runId} not found` });
            return;
          }
          if ((run.workspaceId ?? DEFAULT_WORKSPACE_SCOPE) !== socketWsId) {
            socket.emit("error" as any, { code: "forbidden", message: "Run belongs to another workspace" });
            return;
          }
          const entries = await runsGate.listCompensations(runId, socketWsId);
          // Shared instance (in scope): a fresh broker would reach no subscriber.
          if (globalBroker) {
            globalBroker.emit("run.compensations" as never, { runId, entries: entries.map(e => ({ id: e.id, seq: e.seq, toolName: e.toolName, targetPath: e.targetPath, inverseOp: e.inverseOp as unknown as { op: string; path: string }, createdAt: e.createdAt.toISOString() })) } as never, { channelId: run.channelId } as never);
          } else {
            console.warn("[Socket] dropped run.compensations: no shared broker registered");
          }
          socket.emit("run:compensations" as any, { runId, entries });
        });
      } catch (err) {
        console.error("[Socket] run:compensations:list failed:", err);
        socket.emit("error" as any, { code: "compensations_list_failed", message: sanitizeSocketErrorMessage(err) });
      }
    });

    socket.on("run:compensation:undo" as any, async (payload: unknown, ack?: unknown) => {
      const parsed = parsePayload(runCompUndoSchema, payload, "run:compensation:undo", ack, "invalid_compensation");
      if (!parsed.ok) return;
      const { runId, compId } = parsed.data;
      if (identity.mode === "apikey") {
        const rank: Record<string, number> = { viewer: 1, operator: 2, admin: 3 };
        if ((rank[identity.role ?? "viewer"] ?? 0) < 3) {
          socket.emit("error" as any, { code: "forbidden", message: "Requires admin role." });
          return;
        }
      }
      try {
        await runWithSocketWorkspace(async () => {
          const socketWsId = socketWorkspace();
          const { runsGate } = await import("../../Runs/runs-gate.js");
          const run = await runsGate.getById(runId, socketWsId);
          if (!run) {
            socket.emit("error" as any, { code: "not_found", message: `run ${runId} not found` });
            return;
          }
          if ((run.workspaceId ?? DEFAULT_WORKSPACE_SCOPE) !== socketWsId) {
            socket.emit("error" as any, { code: "forbidden", message: "Run belongs to another workspace" });
            return;
          }
          const result = await runsGate.undoCompensation(runId, compId, socketWsId);
          if (!result.ok) {
            socket.emit("error" as any, { code: "undo_failed", message: result.error });
            return;
          }
          const entries = await runsGate.listCompensations(runId, socketWsId);
          socket.emit("run:compensations" as any, { runId, entries });
          // Shared instance (in scope): a fresh broker would reach no subscriber.
          if (globalBroker) {
            globalBroker.emit("run.compensations" as never, { runId, entries: entries.map(e => ({ id: e.id, seq: e.seq, toolName: e.toolName, targetPath: e.targetPath, inverseOp: e.inverseOp as unknown as { op: string; path: string }, createdAt: e.createdAt.toISOString() })) } as never, { channelId: run.channelId } as never);
          } else {
            console.warn("[Socket] dropped run.compensations: no shared broker registered");
          }
        });
      } catch (err) {
        console.error("[Socket] run:compensation:undo failed:", err);
        socket.emit("error" as any, { code: "undo_failed", message: sanitizeSocketErrorMessage(err) });
      }
    });

    // APR-1 approval decision via socket (mirrors REST POST /api/approvals/:id/decision)
    socket.on("approval:decide" as any, async (payload: unknown, ack?: unknown) => {
      const parsed = parsePayload(approvalDecideSchema, payload, "approval:decide", ack, "invalid_approval_decision");
      if (!parsed.ok) return;
      const { approvalId, decision, scope } = parsed.data;
      if (identity.mode === "apikey") {
        const rank: Record<string, number> = { viewer: 1, operator: 2, admin: 3 };
        if ((rank[identity.role ?? "viewer"] ?? 0) < 2) {
          socket.emit("error" as any, { code: "forbidden", message: "Requires operator role." });
          return;
        }
      }
      try {
        // AP-009: run the gate calls inside the socket's workspace handle so
        // split-DB deployments decide/list the right database.
        await runWithSocketWorkspace(async () => {
          const socketWsId = socketWorkspace();
          const { approvalGate, emitDecided } = await import("../../Approvals/approval-gate.js");
          const existing = await approvalGate.getById(approvalId);
          if (!existing) {
            socket.emit("error" as any, { code: "not_found", message: `approval ${approvalId} not found` });
            return;
          }
          if (socketWsId) {
            const { runsGate } = await import("../../Runs/runs-gate.js");
            const ownerRun = await runsGate.getById(existing.runId, socketWsId);
            if (ownerRun && ownerRun.workspaceId && ownerRun.workspaceId !== socketWsId) {
              socket.emit("error" as any, { code: "forbidden", message: "cross_workspace_denied" });
              return;
            }
          }
          if (existing.status !== "pending") {
            socket.emit("error" as any, { code: "already_decided", message: `approval already ${existing.status}` });
            return;
          }
          const decidedBy = identity.mode === "apikey" ? `apikey:${identity.keyId}` : identity.userId;
          const updated = await approvalGate.decide(approvalId, { decision, decidedBy, scope: scope ?? null });
          if (!updated) {
            socket.emit("error" as any, { code: "decision_failed", message: "decision failed (concurrent update?)" });
            return;
          }
          // Emit approval.decided for timeline observers
          let channelIdForRun: string | undefined;
          try {
            const { runsGate } = await import("../../Runs/runs-gate.js");
            const run = await runsGate.getById(updated.runId, socketWsId);
            channelIdForRun = run?.channelId;
            emitDecided(broker, {
              runId: updated.runId,
              approvalId: updated.id,
              tool: updated.toolName,
              decision,
              decidedBy,
              scope: updated.scope,
              riskClass: updated.riskClass,
              channelId: channelIdForRun,
            });
          } catch {}
          // APR-1: ensure run resumes even if no live poller (orphaned). Poller also transitions, so idempotent.
          try {
            const { runsGate } = await import("../../Runs/runs-gate.js");
            const run = await runsGate.getById(updated.runId, socketWsId);
            if (run?.status === "waiting_for_approval") {
              // XD-009: funnel through stateGate for the status emit.
              const { stateGate } = await import("../../State/state-gate.js");
              await stateGate.applyRunTransition({ runId: updated.runId, to: "running", reason: `approval_${decision}`, broker: globalBroker, workspaceId: (run as any)?.workspaceId ?? (socket.data as any)?.workspaceId ?? null });
            }
          } catch {}
          socket.emit("approval:decided" as any, { approvalId: updated.id, decision, status: updated.status });
        });
      } catch (err) {
        console.error("[Socket] approval:decide failed:", err);
        socket.emit("error" as any, { code: "approval_decide_failed", message: sanitizeSocketErrorMessage(err) });
      }
    });

    socket.on("approval:list" as any, async (payload: unknown, ack?: unknown) => {
      const parsed = parsePayload(runIdPayloadSchema, payload, "approval:list", ack, "invalid_run_id");
      if (!parsed.ok) return;
      const { runId } = parsed.data;
      if (identity.mode === "apikey") {
        const rank: Record<string, number> = { viewer: 1, operator: 2, admin: 3 };
        if ((rank[identity.role ?? "viewer"] ?? 0) < 1) {
          socket.emit("error" as any, { code: "forbidden", message: "Requires viewer role." });
          return;
        }
      }
      try {
        // AP-009: same workspace scope as approval:decide above.
        await runWithSocketWorkspace(async () => {
          const socketWsId = socketWorkspace();
          if (socketWsId) {
            const { runsGate } = await import("../../Runs/runs-gate.js");
            const ownerRun = await runsGate.getById(runId, socketWsId);
            if (ownerRun && ownerRun.workspaceId && ownerRun.workspaceId !== socketWsId) {
              socket.emit("error" as any, { code: "forbidden", message: "cross_workspace_denied" });
              return;
            }
          }
          const { approvalGate } = await import("../../Approvals/approval-gate.js");
          const rows = await approvalGate.listByRun(runId);
          socket.emit("approval:list:result" as any, { runId, approvals: rows });
        });
      } catch (err) {
        console.error("[Socket] approval:list failed:", err);
        socket.emit("error" as any, { code: "approval_list_failed", message: sanitizeSocketErrorMessage(err) });
      }
    });

    // SEC-2 disconnect handler: release the socket from every room it joined
    // and drop its per-socket bookkeeping. Product rule (HM2) — running
    // executions are deliberately NOT cancelled here: activeRuns is keyed by
    // channel:agent (not socket), entries are removed by executeWithCancel when
    // the run completes or a user:cancel aborts it. Background runs survive
    // browser closes by design; there are no typing/presence maps in this file.
    socket.on("disconnect", () => {
      // HM2 boundary: a live-view stream is not a run — in-flight runs survive
      // a browser close, but a capture loop must stop with its last viewer.
      for (const [workspaceId, subscribers] of browserStreamSubs) {
        if (!subscribers.delete(socket.id)) continue;
        if (subscribers.size === 0) {
          browserStreamSubs.delete(workspaceId);
          browserGate.unsubscribeStream(workspaceId);
        }
      }
      for (const room of socket.rooms) {
        if (room !== socket.id) socket.leave(room);
      }
      messageLimiter.release(socket.id);
      console.log(`[Socket] disconnected ${identity.userId} (${socket.id}); rooms released, in-flight runs left untouched`);
    });
  });

  return io;
}
