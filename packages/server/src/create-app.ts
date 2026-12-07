import cors from "@fastify/cors";
import Fastify from "fastify";
import { randomUUID } from "crypto";
import * as os from "node:os";
import * as path from "node:path";

import { env } from "./shared/config/env.js";
import { EventBroker } from "./EventBroker/event-broker-gate.js";
import { setSharedBroker } from "./EventBroker/event-broker-gate.js";
import { setupErrorHandler } from "./shared/core/errors.js";
import { validatorCompiler } from "./shared/core/validation.js";
import { registerRoutes } from "./routes/index.js";
import { registerRateLimit } from "./routes/rate-limit.js";
import { registerSocketServer } from "./shared/sockets/register-socket-server.js";
import { initRuntime } from "./Runtime/runtime-gate.js";
import { runWithDb, closeDatabaseConnection } from "./shared/config/database.js";
import {
  closeAllWorkspaceDatabases,
  listWorkspaceRecords,
  getWorkspaceDb,
  getWorkspacePinHash,
  getWorkspaceRecord,
  resolveRecordFolderName,
  resolveWorkspaceFolderPath,
} from "./Workspace/workspace-gate.js";
import { LocalFilesystem } from "./Filesystem/filesystem-gate.js";
import { pinGate, isWorkspaceManagementPath } from "./shared/auth/pin-gate.js";
import { authGate } from "./shared/auth/auth-gate.js";
import { startBudgetReconciler } from "./shared/core/token-tracker.js";
import { runsGate } from "./Runs/runs-gate.js";
import { toolsGate } from "./Tools/tools-gate.js";
import { approvalGate } from "./Approvals/approval-gate.js";
import { queueGate } from "./Queue/queue-gate.js";
import { browserGate } from "./Browser/browser-gate.js";
import { eventsGate } from "./Events/events-gate.js";
import { installProcessGuards } from "./shared/core/process-guards.js";

export interface BuildServerOptions {
  host?: string;
  port?: number;
  clientOrigin?: string;
  workspaceDir?: string;
  queueMode?: "inline" | "bullmq";
  skipTimers?: boolean;
  skipListen?: boolean;
}

export interface BuiltServer {
  app: any;
  io: any;
  eventBroker: any;
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
  /** M5 listen-first: true once background filesystem bootstrap has settled. */
  isReady(): boolean;
}

function parseHostHeader(rawHost: string): string | null {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || /[\s/@\\]/.test(trimmed)) return null;
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx <= 1) return null;
    const rest = trimmed.slice(closeIdx + 1);
    if (rest && !/^:\d+$/.test(rest)) return null;
    return trimmed.slice(1, closeIdx);
  }
  const firstColon = trimmed.indexOf(":");
  if (firstColon === -1) return trimmed;
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon === lastColon) {
    const hostPart = trimmed.slice(0, firstColon);
    const portPart = trimmed.slice(firstColon + 1);
    if (!hostPart || !/^\d+$/.test(portPart)) return null;
    return hostPart;
  }
  // Bare IPv6 literal (e.g. "::1")
  return trimmed;
}

function buildAllowedHostnames(allowedOrigins: string[], optHost?: string): Set<string> {
  const allowed = new Set<string>(["localhost", "127.0.0.1", "::1"]);
  for (const origin of allowedOrigins) {
    try {
      const hostname = new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/g, "");
      if (hostname) allowed.add(hostname);
    } catch {}
  }
  const envHost = (env.HOST ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (envHost && envHost !== "0.0.0.0" && envHost !== "::") {
    allowed.add(envHost);
  }
  const explicitOptHost = (optHost ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (explicitOptHost && explicitOptHost !== "0.0.0.0" && explicitOptHost !== "::") {
    allowed.add(explicitOptHost);
  }
  if (env.HOST === "0.0.0.0") {
    const interfaces = os.networkInterfaces();
    for (const entries of Object.values(interfaces)) {
      if (!entries) continue;
      for (const iface of entries) {
        const addr = iface.address?.trim().toLowerCase().split("%")[0];
        if (addr) allowed.add(addr);
      }
    }
  }
  return allowed;
}

// Auto-initialize filesystem folders for every workspace on server startup.
// workspaceDir overrides the sandbox root (opts.workspaceDir ?? WORKSPACE_DIR ?? <cwd>/sandbox).
async function bootstrapWorkspaces(logger: any, workspaceDir: string) {
  try {
    // Read registered workspaces from local registry (Zero-DB boot compliant)
    const allWorkspaces = await listWorkspaceRecords();
    logger.info(`Found ${allWorkspaces.length} workspaces in registry for filesystem bootstrapping.`);

    const sandboxRoot = workspaceDir;

    // M5: bounded concurrency — serial await per workspace blocked listen.
    const initOne = async (ws: { id: string; name: string; rootPath?: string; folderName?: string }) => {
      logger.info(`Bootstrapping filesystem for workspace: ${ws.name} (${ws.id})...`);
      const filesystem = new LocalFilesystem({
        workspaceId: ws.id,
        // Canon: the folder is the display name (sanitized), never the id.
        workspaceRoot: ws.rootPath || resolveWorkspaceFolderPath(sandboxRoot, resolveRecordFolderName(ws)),
        workspaceName: ws.name,
        actorId: "system",
      });
      await filesystem.initialize();
      logger.info(`Successfully initialized filesystem for workspace: ${ws.id}`);
    };
    for (let i = 0; i < allWorkspaces.length; i += 4) {
      await Promise.allSettled(allWorkspaces.slice(i, i + 4).map((ws) => initOne(ws)));
    }

    // 2. Also ensure the default workspace filesystem is fully bootstrapped — actor derived from system, not hard-coded human_operator (P0-1)
    logger.info("Bootstrapping default developer workspace filesystem...");
    const systemActor = process.env.SYSTEM_ACTOR_ID || "system";
    const defaultFilesystem = new LocalFilesystem({
      workspaceId: "default",
      workspaceRoot: path.join(sandboxRoot, "default"),
      workspaceName: "Default Workspace",
      actorId: systemActor,
    });
    await Promise.allSettled([defaultFilesystem.initialize()]);
    logger.info("Successfully initialized default developer workspace filesystem.");
  } catch (error) {
    logger.error(`Error bootstrapping workspaces on startup: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function buildServer(opts?: BuildServerOptions): Promise<BuiltServer> {
  // ── Process crash guards (installed by EVERY boot path) ────────────────
  // index.ts and worker.ts install these at their own entry points, but the
  // desktop shell and any other embedder import THIS factory directly and
  // never touch those files — so the guard belongs here too. Idempotent, and
  // skipped under test so vitest keeps ownership of rejection reporting.
  if (process.env.NODE_ENV !== "test" && !process.env.VITEST) {
    installProcessGuards({ role: process.env.DESKTOP_MODE === "1" ? "desktop" : "server" });
  }

  // Resolve queue mode first so downstream readers (queueGate/socket timers
  // which read process.env.QUEUE_MODE) agree with the factory choice.
  const rawQueueMode =
    opts?.queueMode ??
    (process.env.QUEUE_MODE as string | undefined) ??
    (env as unknown as { QUEUE_MODE?: unknown }).QUEUE_MODE ??
    "inline";
  const queueModeNorm = String(rawQueueMode).trim().toLowerCase();
  const isBullMqApi = queueModeNorm === "bullmq";
  if (opts?.queueMode) {
    process.env.QUEUE_MODE = opts.queueMode;
  }

  const resolvedWorkspaceDir =
    opts?.workspaceDir ??
    process.env.WORKSPACE_DIR ??
    path.join(process.cwd(), "sandbox");

  // Initialize Fastify with advanced, structured logging and correlation IDs — redact secrets (P0-2)
  const app = Fastify({
    disableRequestLogging: true,
    logger: {
      level: "warn",
      serializers: {
        req(request) {
          const headers = (request.headers || {}) as Record<string, unknown>;
          const safeHeaders: Record<string, unknown> = { ...headers };
          for (const k of Object.keys(safeHeaders)) {
            if (/authorization|api[_-]?key|secret|token|cookie/i.test(k)) safeHeaders[k] = "[REDACTED]";
          }
          return {
            method: request.method,
            url: request.url,
            hostname: request.hostname,
            remoteAddress: request.ip,
            remotePort: request.socket.remotePort,
            id: request.id,
            headers: safeHeaders,
          };
        },
      },
    },
    genReqId(req) {
      const correlationId = req.headers["x-correlation-id"] || req.headers["x-request-id"];
      return Array.isArray(correlationId)
        ? correlationId[0]
        : (correlationId as string) || randomUUID();
    },
    requestIdHeader: "x-correlation-id",
  });


  // Set up request schema Zod compiler
  app.setValidatorCompiler(validatorCompiler);

  // Register CORS middleware — allowlist from opts.clientOrigin ?? env (never origin:true in production).
  // Desktop loopback (Origin: null and http://127.0.0.1:*) is allowed only when DESKTOP_MODE=1.
  const clientOriginRaw = opts?.clientOrigin ?? env.CLIENT_ORIGIN;
  const allowedOrigins = String(clientOriginRaw)
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  // ponytail: precompute per-boot (no startsWith/includes/some per request)
  const allowedOriginSet = new Set(allowedOrigins);
  const allowedHostnames = buildAllowedHostnames(allowedOrigins, opts?.host);

  // Host header guard (DNS rebinding protection): allow absent Host, loopback,
  // configured origins / env.HOST, and local NIC IPs only when HOST=0.0.0.0.
  app.addHook("onRequest", async (request, reply) => {
    const rawHost = request.headers.host;
    if (rawHost === undefined) return;
    if (Array.isArray(rawHost)) {
      return reply.status(403).send({ statusCode: 403, error: "Forbidden", message: "Invalid Host header." });
    }
    const hostname = parseHostHeader(rawHost);
    if (!hostname || !allowedHostnames.has(hostname)) {
      return reply.status(403).send({ statusCode: 403, error: "Forbidden", message: "Invalid Host header." });
    }
  });

  // Security response headers
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Referrer-Policy", "no-referrer");
    return payload;
  });

  await app.register(cors, {
    origin: (origin, cb) => {
      // Allow non-browser (no origin) and explicit allowlist; block others
      if (!origin) {
        cb(null, true);
        return;
      }
      if (allowedOriginSet.has(origin)) {
        cb(null, true);
        return;
      }
      // Desktop packaged renderer loads from file:// (Origin: null), app://crowdos, or 127.0.0.1.
      if (
        process.env.DESKTOP_MODE === "1" &&
        (origin === "null" || origin === "app://crowdos" || /^http:\/\/127\.0\.0\.1(?::\d+)?$/.test(origin))
      ) {
        cb(null, true);
        return;
      }
      cb(new Error(`CORS blocked for origin: ${origin}`), false);
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "x-pin", "x-api-key", "x-correlation-id", "x-request-id", "x-workspace-id"],
  });

  // Set up custom error handler (catches Zod validation & other errors cleanly)
  setupErrorHandler(app);

  // Fastify request decorators for dynamic tenant database routing
  app.decorateRequest("db", null);
  app.decorateRequest("workspaceId", null);
  app.decorateRequest("dbError", null);

  // Dynamic tenant routing: resolve workspace DB via x-workspace-id header.
  // Fail closed: a requested workspace with no resolvable database gets a
  // 503 here, never silently serves another database's rows downstream.
  // Workspace-management paths resolve best-effort (portal must work DB-less).
  // The downstream lifecycle runs inside runWithDb so every bare getDb() in
  // the request path (routes AND services without explicit overrides)
  // resolves to the tenant handle — callback-style done() is what carries
  // the AsyncLocalStorage context forward; an async hook would drop it.
  app.addHook("onRequest", (request: any, _reply, done) => {
    const wsIdHeader = request.headers["x-workspace-id"];
    const wsId = Array.isArray(wsIdHeader) ? wsIdHeader[0] : wsIdHeader;
    if (!wsId || typeof wsId !== "string" || !wsId.trim()) {
      done();
      return;
    }
    const trimmedWsId = wsId.trim();
    request.workspaceId = trimmedWsId;
    const dbOptional = isWorkspaceManagementPath(String(request.url || "").split("?")[0]);
    // ponytail: watchdog converts any resolution stall into a visible 503 —
    // a request must never hang silently in this hook. Settled flag guards
    // against double-done.
    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      fn();
    };
    const watchdog = setTimeout(() => {
      settle(() =>
        done(
          Object.assign(
            new Error(`Workspace database resolution timed out for workspace ${trimmedWsId}.`),
            { statusCode: 503, code: "WORKSPACE_DB_OFFLINE", suggestion: "The workspace database is unreachable; the app keeps serving local files where possible. Check the database connection or switch the workspace to Local-first storage." },
          ),
        ),
      );
    }, 25_000);
    watchdog.unref?.();
    const fail = (message: string): void => {
      settle(() => {
        if (dbOptional) {
          request.dbError = message;
          done();
          return;
        }
        done(
          Object.assign(new Error(message), {
            statusCode: 503,
            code: "WORKSPACE_DB_OFFLINE",
            suggestion: "The workspace database is unreachable; the app keeps serving local files where possible. Check the database connection or switch the workspace to Local-first storage.",
          }),
        );
      });
    };
    const failNotFound = (): void => {
      settle(() => {
        done(
          Object.assign(new Error(`Workspace not found: ${trimmedWsId}`), {
            name: "Not Found",
            statusCode: 404,
            code: "WORKSPACE_NOT_FOUND",
          }),
        );
      });
    };
    const resolveLocalOrMissing = async (fallbackMessage: string): Promise<void> => {
      // C3 local-first: registry-only workspaces (no DB URL) stay usable
      // for local paths; unregistered workspace IDs fail with 404 (BUG-13).
      try {
        const record = await getWorkspaceRecord(trimmedWsId);
        if (!record) {
          failNotFound();
          return;
        }
        if (!record.databaseUrl?.trim()) {
          request.db = null;
          settle(() => done());
          return;
        }
      } catch {}
      fail(fallbackMessage);
    };
    // getWorkspaceDb can throw synchronously for local-only workspaces, so
    // resolve through Promise.resolve() to keep both sync and async failures
    // on the record-fallback path below instead of escaping as unhandled.
    void Promise.resolve()
      .then(() => getWorkspaceDb(trimmedWsId))
      .then(
      async (wsDb) => {
        if (wsDb.source !== "workspace") {
          if (dbOptional) {
            settle(() => done());
            return;
          }
          await resolveLocalOrMissing(`Workspace database is not configured for workspace ${trimmedWsId}.`);
          return;
        }
        request.db = wsDb.db;
        settle(() => runWithDb(wsDb.db, done));
      },
      async (err: any) => {
        if (dbOptional) {
          fail(err?.message || `Workspace database is unreachable for workspace ${trimmedWsId}.`);
          return;
        }
        await resolveLocalOrMissing(err?.message || `Workspace database is unreachable for workspace ${trimmedWsId}.`);
      },
    );
  });

  // Softly resolve API-key identity in onRequest BEFORE @fastify/rate-limit (SEC-03).
  app.addHook("onRequest", authGate.resolveIdentitySoft);

  // Rate limiting (runs in route-level onRequest, before preParsing 401s)
  await registerRateLimit(app);

  // Local screenlock PIN + SEC-1 default-deny auth gate + SEC-02 RBAC + local-mode guard.
  // Mounted in preParsing (after onRequest rate-limit and before body parsing).
  pinGate.setWorkspacePinResolver((wsId) => getWorkspacePinHash(wsId));
  let localModeGuardHook: ((request: any, reply: any) => Promise<void>) | null = null;
  try {
    ({ localModeGuardHook } = await import("./shared/core/local-mode-guard.js"));
  } catch {}
  app.addHook("preParsing", async (request, reply, payload) => {
    await pinGate.requirePin(request, reply);
    if (reply.sent) return payload;
    await authGate.requireAuthMounted(request, reply);
    if (reply.sent) return payload;
    if (localModeGuardHook) {
      await localModeGuardHook(request, reply);
      if (reply.sent) return payload;
    }
    return payload;
  });

  // Register all REST routes
  await app.register(registerRoutes);

  const eventBroker = new EventBroker();
  setSharedBroker(eventBroker);
  // ── §29 local event log (single append hook) ───────────────────────────
  // One `onAny` subscriber owns persistence for the whole process, exactly as
  // the retired durable_events dual-write did: producers emit, the log decides
  // what is durable. Registered here (the factory every boot path uses —
  // index.ts dev, desktop embedded backend, tests) so no call site appends by
  // hand. Classification (ephemeral `message:stream`, channelId required) and
  // the append itself are owned by the Events domain; this line only wires it.
  // Fire-and-forget: local log lag must never block or fail live delivery.
  eventBroker.onAny((event) => eventsGate.recordDetached(event));
  initRuntime();
  // TOLS-05: repopulate MCP server sessions from mcp_servers at boot.
  // Fire-and-forget best-effort: no DB configured or unreachable => no-op,
  // preserving the dual-boot invariant that HTTP wiring never requires PG.
  void toolsGate.restoreMcpServers();
  // QUE-2: when QUEUE_MODE=bullmq, local maintenance timers are replaced by
  // BullMQ repeatable jobs (runs/maintenance). API skips timers and never
  // opens a Redis connection except via optional health probe.
  // P1a: inline starts sweepers + orphan sweeper + approval sweeper; bullmq
  // suppresses all local sweep timers; skipTimers suppresses regardless.
  const skipTimers = opts?.skipTimers ?? false;
  let outboxTimer: ReturnType<typeof setInterval> | null = null;
  let unsubscribeWorkerEvents: (() => Promise<void>) | null = null;
  if (!skipTimers && !isBullMqApi) {
    startBudgetReconciler();
    try {
      await runsGate.startRunOrphanSweeper(eventBroker);
    } catch {}
    try {
      approvalGate.startSweeper(eventBroker);
    } catch {}
    // Dual-boot: drain the local->PG outbox while any database is reachable.
    try {
      const { drainOutbox } = await import("./shared/core/workspace-sync.js");
      outboxTimer = setInterval(() => {
        void drainOutbox(null).catch((err) => app.log.warn({ err }, "Notice: outbox drain tick failed"));
      }, 30_000);
      outboxTimer.unref?.();
    } catch {}
    // A2: re-arm persisted schedules against the wall clock. The Queue domain
    // owns timer recalibration; a failure is reported, never fatal to boot.
    void queueGate.rearmSchedules().then(
      (report) => {
        if (report.skipped.length > 0) {
          app.log.warn({ report }, "[Scheduler] boot re-arm skipped some rows");
        } else {
          app.log.info({ report }, "[Scheduler] boot re-arm complete");
        }
      },
      (err) => app.log.error({ err }, "[Scheduler] boot re-arm failed"),
    );
  } else if (isBullMqApi) {
    // Single owner = worker: API never runs local sweep timers in bullmq
    // mode; the maintenance worker owns orphan/maintenance sweeps via
    // repeatables. If Redis is down the worker can't run, leaving zero
    // sweeps — log-and-alert instead of failing silently.
    app.log.info("[Queue] bullmq mode — local sweep timers suppressed (single owner = worker via repeatables)");
    try {
      const health = await Promise.race([
        queueGate.healthCheck(),
        new Promise<{ connected: boolean }>((resolve) => {
          const t = setTimeout(() => resolve({ connected: false }), 2000);
          t.unref?.();
        }),
      ]);
      if (!health.connected) {
        app.log.error("[Queue] bullmq mode — Redis unavailable, orphan/maintenance sweeps have no owner until the worker connects (single owner = worker)");
      } else {
        // Stage 6A: forward worker-process broker events into the API EventBroker
        // so live sockets + the single-writer §29 local event log stay in sync.
        unsubscribeWorkerEvents = await queueGate.subscribeWorkerBrokerEvents((evt) => {
          eventBroker.emit(
            evt.type as never,
            evt.payload as never,
            evt.channelId ? ({ channelId: evt.channelId } as never) : undefined,
          );
        });
      }
    } catch (err) {
      app.log.error({ err }, "[Queue] bullmq mode — sweep ownership probe failed (Redis check)");
    }
  } else {
    app.log.info("[Server] local sweep timers skipped via skipTimers");
  }
  const io = registerSocketServer(app.server, eventBroker);

  const resolvedHost = opts?.host ?? "127.0.0.1";
  const resolvedPort = opts?.port ?? env.PORT;

  let stopped = false;
  // M5 listen-first: never block listen on filesystem bootstrap; background it and
  // expose readiness so /health can gate on it. skipListen (tests) keeps the
  // old synchronous order for determinism.
  let filesystemReady = false;
  async function start(): Promise<{ host: string; port: number }> {
    if (opts?.skipListen) {
      await bootstrapWorkspaces(app.log, resolvedWorkspaceDir);
      filesystemReady = true;
      return { host: resolvedHost, port: resolvedPort };
    }
    try {
      await app.listen({ host: resolvedHost, port: resolvedPort });
    } catch (error) {
      app.log.error(error);
      throw error;
    }
    void bootstrapWorkspaces(app.log, resolvedWorkspaceDir).then(
      () => {
        filesystemReady = true;
      },
      () => {
        filesystemReady = true;
      },
    );
    const addr = app.server.address();
    if (addr && typeof addr === "object") {
      return { host: resolvedHost, port: (addr as { port: number }).port };
    }
    return { host: resolvedHost, port: resolvedPort };
  }

  async function stop(): Promise<void> {
    if (stopped) return;
    stopped = true;
    if (outboxTimer) {
      clearInterval(outboxTimer);
      outboxTimer = null;
    }
    if (unsubscribeWorkerEvents) {
      const unsub = unsubscribeWorkerEvents;
      unsubscribeWorkerEvents = null;
      try {
        await unsub();
      } catch {}
    }
    try {
      queueGate.disarmAll();
    } catch {}
    try {
      approvalGate.stopSweeper();
    } catch {}
    // A headed browser window must never outlive the server process.
    try {
      await browserGate.closeAll();
    } catch {}
    // Ensure spawned MCP child processes do not outlive the server process.
    try {
      await toolsGate.disconnectAllMcpServers();
    } catch {}
    try {
      (io as unknown as { engine?: { close?: () => void } })?.engine?.close?.();
    } catch {}
    try {
      await app.close();
    } catch {}
    try {
      await closeDatabaseConnection();
    } catch {}
    try {
      await closeAllWorkspaceDatabases();
    } catch {}
  }

  return { app, io, eventBroker, start, stop, isReady: () => filesystemReady };
}
