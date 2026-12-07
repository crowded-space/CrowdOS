import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { approvalGate, emitDecided } from "../Approvals/approval-gate.js";
import { runsGate } from "../Runs/runs-gate.js";
import { validatorCompiler } from "../shared/core/validation.js";

const approvalsQuerySchema = z
  .object({
    runId: z.string().min(1).optional(),
    status: z.enum(["pending"]).optional(),
    channelId: z.string().min(1).optional(),
  })
  .refine((q) => Boolean(q.runId || q.status === "pending"), {
    message: "Either runId or status=pending is required",
  });

const approvalIdParamsSchema = z.object({
  id: z.string().min(1),
});

const approvalDecisionBodySchema = z.object({
  decision: z.enum(["approved", "denied"]),
  scope: z.string().nullable().optional(),
  reuse: z.boolean().optional(),
  expiresAt: z
    .string()
    .refine((v) => !Number.isNaN(Date.parse(v)), { message: "expiresAt must be a parseable date" })
    .nullable()
    .optional(),
});

function workspaceIdFrom(request: unknown): string | null {
  const ws = (request as { workspaceId?: unknown })?.workspaceId;
  return typeof ws === "string" && ws.trim() ? ws.trim() : null;
}

export async function approvalsRoutes(app: FastifyInstance) {
  if (!app.validatorCompiler) {
    app.setValidatorCompiler(validatorCompiler);
  }

  // List approvals for a run, or list pending approvals for the active workspace (?status=pending)
  // Local-first: loopback is the trust boundary; no role gates (single user).
  app.get<{ Querystring: z.infer<typeof approvalsQuerySchema> }>(
    "/api/approvals",
    { schema: { querystring: approvalsQuerySchema } },
    async (request, reply) => {
      const { runId, status, channelId } = request.query;
      const workspaceId = workspaceIdFrom(request);
      if (runId) {
        if (workspaceId) {
          const run = await runsGate.getById(runId, workspaceId);
          if (run && run.workspaceId !== workspaceId) {
            return reply.status(403).send({ error: "Forbidden", message: "Run belongs to another workspace" });
          }
        }
        const rows = await approvalGate.listByRun(runId, workspaceId);
        return reply.send({ runId, approvals: rows });
      }
      const rows = await approvalGate.listPendingForWorkspace(workspaceId, { channelId: channelId ?? null });
      return reply.send({ status: status ?? "pending", approvals: rows });
    },
  );

  app.get<{ Params: z.infer<typeof approvalIdParamsSchema> }>(
    "/api/approvals/:id",
    { schema: { params: approvalIdParamsSchema } },
    async (request, reply) => {
      const { id } = request.params;
      const workspaceId = workspaceIdFrom(request);
      const row = await approvalGate.getById(id, workspaceId);
      if (!row) return reply.status(404).send({ error: "approval not found" });
      if (workspaceId) {
        const ownerRun = await runsGate.getById(row.runId, workspaceId);
        if (ownerRun && ownerRun.workspaceId !== workspaceId) {
          return reply.status(403).send({ error: "Forbidden", message: "Approval belongs to another workspace" });
        }
      }
      return reply.send({ approval: row });
    },
  );

  app.get<{ Params: z.infer<typeof approvalIdParamsSchema> }>(
    "/api/runs/:id/approvals",
    { schema: { params: approvalIdParamsSchema } },
    async (request, reply) => {
      const { id } = request.params;
      const workspaceId = workspaceIdFrom(request);
      const run = await runsGate.getById(id, workspaceId);
      if (!run) return reply.status(404).send({ error: "run not found" });
      if (workspaceId && run.workspaceId !== workspaceId) {
        return reply.status(403).send({ error: "Forbidden", message: "Run belongs to another workspace" });
      }
      const rows = await approvalGate.listByRun(id, workspaceId);
      return reply.send({ runId: id, approvals: rows });
    },
  );

  // Decision endpoint — single-user local: no role gate; decidedBy is the local operator.
  app.post<{
    Params: z.infer<typeof approvalIdParamsSchema>;
    Body: z.infer<typeof approvalDecisionBodySchema>;
  }>(
    "/api/approvals/:id/decision",
    {
      schema: { params: approvalIdParamsSchema, body: approvalDecisionBodySchema },
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    },
    async (request, reply) => {
      const { id } = request.params;
      const body = request.body;
      const decision = body.decision;
      const workspaceId = workspaceIdFrom(request);
      const decidedBy = ((request as unknown as { userId?: string }).userId ?? "local-user");
      const scope = body.scope ?? null;
      const expiresAt = body.expiresAt ? new Date(body.expiresAt) : undefined;

      const row = await approvalGate.getById(id, workspaceId);
      if (!row) return reply.status(404).send({ error: "approval not found" });
      if (workspaceId) {
        const ownerRun = await runsGate.getById(row.runId, workspaceId);
        if (ownerRun && ownerRun.workspaceId !== workspaceId) {
          return reply.status(403).send({ error: "Forbidden", message: "Approval belongs to another workspace" });
        }
      }
      if (row.status !== "pending") return reply.status(409).send({ error: `approval already ${row.status}` });

      // AP-001/AP-005: explicit reuse flag (legacy scope:'reusable' compat kept).
      const updated = await approvalGate.decide(id, { decision, decidedBy, scope, expiresAt, reuse: body.reuse });
      if (!updated) return reply.status(409).send({ error: "decision failed (concurrent update?)" });

      // Emit approval.decided for observers + transition run if waiting
      let channelIdForRun: string | undefined;
      try {
        const { getSharedBroker } = await import("../EventBroker/event-broker-gate.js");
        let emitBroker: { emit: (t: string, p: unknown, o?: unknown) => void } | null = null;
        try {
          const { globalBroker } = await import("../shared/sockets/register-socket-server.js");
          emitBroker = (globalBroker as unknown as { emit: (t: string, p: unknown, o?: unknown) => void }) ?? null;
        } catch {}
        const targetBroker = emitBroker ?? (getSharedBroker() as unknown as { emit: (t: string, p: unknown, o?: unknown) => void } | null);
        const run = await runsGate.getById(updated.runId, workspaceId);
        channelIdForRun = run?.channelId;
        emitDecided(targetBroker, {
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

      // APR-1 policy: run continues after decision (does not cancel). If the run
      // is still WAITING_FOR_APPROVAL and no live ToolExecutor poll is active
      // (e.g., worker crash), ensure it resumes. The live poll also transitions,
      // so this is idempotent — second transition is a no-op.
      try {
        const run = await runsGate.getById(updated.runId, workspaceId);
        if (run?.status === "waiting_for_approval") {
          // XD-009: funnel through stateGate for the status emit.
          const { stateGate } = await import("../State/state-gate.js");
          await stateGate.applyRunTransition({ runId: updated.runId, to: "running", reason: `approval_${decision}`, workspaceId: (run as any)?.workspaceId ?? null });
        }
      } catch {}

      return reply.send({ approval: updated });
    },
  );

  // Bulk sweep endpoint (admin only) — triggers TTL default-deny expiry
  // Bulk sweep endpoint — single-user local: no role gate.
  app.post("/api/approvals/sweep", async (_request, reply) => {
    // AP-004: the old path flipped rows without resume/emit, stranding runs
    // when the executor was dead. Delegate to the sweeper which does
    // flip + resume + emit per row. Route through the gate port
    // (`approvalGate.sweepOnce`), never the sweeper file (AGENTS.md §2).
    const { getSharedBroker } = await import("../EventBroker/event-broker-gate.js");
    const count = await approvalGate.sweepOnce(getSharedBroker() ?? undefined);
    return reply.send({ swept: count });
  });
}
