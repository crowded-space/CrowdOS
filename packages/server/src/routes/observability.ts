import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { observabilityGate, clampObsLimit, OBS_LIMIT_MAX } from "../Observability/observability-gate.js";
import type { CostDashboard, CostLedgerEntry, PerRunCostRollup } from "../Observability/observability-gate.js";
import { authGate } from "../shared/auth/auth-gate.js";
import { tierContextFor } from "../Workspace/workspace-gate.js";
import { resolveTier, isConnectionError, isSchemaMismatchError, NO_DATABASE_CODE } from "../shared/config/database.js";
import { validatorCompiler } from "../shared/core/validation.js";

const traceParamsSchema = z.object({
  runId: z.string().min(1),
});

const traceQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(OBS_LIMIT_MAX).optional(),
});

const costQuerySchema = z.object({
  runId: z.string().optional(),
  channelId: z.string().optional(),
  agentId: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(OBS_LIMIT_MAX).optional(),
});

const costVerifyQuerySchema = z.object({
  workspaceId: z.string().optional(),
});

// Local-tier / outage honesty: local workspaces read file truth; unreachable PG degrades to local mirror.
// Logic errors still propagate.

/** Workspace scope for cost reads: explicit param wins, then tenant header. */
function workspaceIdFrom(request: {
  headers: Record<string, string | string[] | undefined>;
  workspaceId?: string;
}): string | null {
  const wsIdHeader = request.headers["x-workspace-id"];
  const headerWsId = Array.isArray(wsIdHeader) ? wsIdHeader[0] : wsIdHeader;
  const fromHeader = typeof headerWsId === "string" && headerWsId.trim() ? headerWsId.trim() : null;
  const fromReq = typeof request.workspaceId === "string" && request.workspaceId.trim() ? request.workspaceId.trim() : null;
  return fromReq ?? fromHeader;
}

/** True when the targeted workspace resolves to the local (non-PG) tier. */
async function isLocalTierRead(request: {
  headers: Record<string, string | string[] | undefined>;
  workspaceId?: string;
}): Promise<boolean> {
  const workspaceId = workspaceIdFrom(request);
  const ctx = await tierContextFor(workspaceId).catch(() => null);
  const { tier } = resolveTier(ctx ?? {});
  return tier === "local";
}

/** Honest empty shapes matching gate contracts for local/outage fallback. */
const emptyDashboard = (): CostDashboard & { localMode: true } => ({
  totalCostUsd: 0,
  totalTokens: 0,
  totalRuns: 0,
  byRun: [] as PerRunCostRollup[],
  byModel: [] as CostDashboard["byModel"],
  generatedAt: new Date(),
  localMode: true as const,
});

const emptyLedger = (): { ledger: CostLedgerEntry[]; rollup: PerRunCostRollup[]; count: number; localMode: true } => ({
  ledger: [] as CostLedgerEntry[],
  rollup: [] as PerRunCostRollup[],
  count: 0,
  localMode: true as const,
});

const emptyVerify = () => ({
  match: true,
  ledgerTotal: 0,
  recomputedTotal: 0,
  deltaPct: 0,
  localMode: true as const,
});

/** Degrade connection-class failures (outage) and unprovisioned-schema
 * failures (stale BYODB) — never genuine logic errors. */
async function withOutageDegradation<T>(run: () => Promise<T>, fallback: () => T): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (isSchemaMismatchError(err)) {
      console.warn("[observability] tenant PG schema missing; serving empty cost shape");
      return fallback();
    }
    if (isConnectionError(err) || (err as { code?: unknown })?.code === NO_DATABASE_CODE) {
      return fallback();
    }
    throw err;
  }
}

/** SCL-3: OTel + cost ledger routes (trace/:runId, traces, cost/{ledger,dashboard,verify}). */
export async function observabilityRoutes(app: FastifyInstance) {
  if (!app.validatorCompiler) {
    app.setValidatorCompiler(validatorCompiler);
  }
  const adminPreHandler = process.env.WORKSPACE_ADMIN_TOKEN ? authGate.requireAdmin : undefined;

  // Trace reconstruction (keyed by runId). Spans are process-local memory, so
  // these reads never touch a database and need no degradation.
  app.get<{ Params: z.infer<typeof traceParamsSchema> }>(
    "/api/observability/trace/:runId",
    { preHandler: adminPreHandler, schema: { params: traceParamsSchema } },
    async (request) => {
      const { runId } = request.params;
      const spans = observabilityGate.getTrace(runId);
      return { runId, spans, count: spans.length };
    },
  );

  app.get<{ Querystring: z.infer<typeof traceQuerySchema> }>(
    "/api/observability/traces",
    { preHandler: adminPreHandler, schema: { querystring: traceQuerySchema } },
    async (request) => {
      const query = request.query;
      const traces = observabilityGate.getAllTraces(clampObsLimit(query.limit));
      const stats = observabilityGate.getTraceStats();
      return { traces, stats };
    },
  );

  // Cost ledger — single fetch; the rollup is derived pure from the same rows.
  // Workspace-scoped local-first reads: the gate serves file truth in local
  // tier, PG in dual. The `localMode` flag marks file-truth answers so the
  // panel can tell them apart from PG totals.
  app.get<{ Querystring: z.infer<typeof costQuerySchema> }>(
    "/api/observability/cost/ledger",
    { preHandler: adminPreHandler, schema: { querystring: costQuerySchema } },
    async (request) => {
      const query = request.query;
      const workspaceId = workspaceIdFrom(request);
      return withOutageDegradation(async () => {
        const ledger = await observabilityGate.getPerRunCostLedger({
          runId: query.runId ?? null,
          channelId: query.channelId ?? null,
          agentId: query.agentId ?? null,
          limit: clampObsLimit(query.limit),
          workspaceId,
        });
        const rollup = observabilityGate.rollupFromEntries(ledger);
        // Flag file-truth answers: local tier, or a dual tier whose PG leg just
        // failed (outage window marks it local-after). Re-checked after the read
        // so a first-call outage still flags.
        const local = await isLocalTierRead(request);
        return local
          ? { ledger, rollup, count: ledger.length, localMode: true as const }
          : { ledger, rollup, count: ledger.length };
      }, emptyLedger);
    },
  );

  app.get<{ Querystring: z.infer<typeof costQuerySchema> }>(
    "/api/observability/cost/dashboard",
    { preHandler: adminPreHandler, schema: { querystring: costQuerySchema } },
    async (request) => {
      const query = request.query;
      const workspaceId = workspaceIdFrom(request);
      return withOutageDegradation(async () => {
        const dashboard = await observabilityGate.getCostDashboard({
          limit: clampObsLimit(query.limit),
          workspaceId,
        });
        const local = await isLocalTierRead(request);
        return local ? { ...dashboard, localMode: true as const } : dashboard;
      }, emptyDashboard);
    },
  );

  app.get<{ Querystring: z.infer<typeof costVerifyQuerySchema> }>(
    "/api/observability/cost/verify",
    { preHandler: adminPreHandler, schema: { querystring: costVerifyQuerySchema } },
    async (request) => {
      const workspaceId = workspaceIdFrom(request);
      return withOutageDegradation(async () => {
        const res = await observabilityGate.verifyLedgerAccuracy({ workspaceId });
        const local = await isLocalTierRead(request);
        return local ? { ...res, localMode: true as const } : res;
      }, emptyVerify);
    },
  );
}
