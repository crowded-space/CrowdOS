import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { runsGate } from "../Runs/runs-gate.js";
import { queueGate } from "../Queue/queue-gate.js";
import { runtimeTypeFromString } from "../Runtime/types.js";
import { validatorCompiler } from "../shared/core/validation.js";

const listRunsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

const runIdParamSchema = z.object({
  id: z.string().min(1),
});

const runCompParamsSchema = z.object({
  id: z.string().min(1),
  compId: z.string().min(1),
});

function workspaceIdFrom(request: unknown): string | null {
  const ws = (request as { workspaceId?: unknown })?.workspaceId;
  return typeof ws === "string" && ws.trim() ? ws.trim() : null;
}

export async function runsRoutes(app: FastifyInstance) {
  if (!app.validatorCompiler) {
    app.setValidatorCompiler(validatorCompiler);
  }

  // Local-first: loopback is the trust boundary; no role gates (single user).
  app.get("/api/runs", { schema: { querystring: listRunsQuerySchema } }, async (request, reply) => {
    const { limit } = listRunsQuerySchema.parse(request.query);
    const workspaceId = workspaceIdFrom(request);
    try {
      const result = await runsGate.listRecent({ workspaceId, limit });
      return reply.send(result);
    } catch (err) {
      request.log.error({ err }, "[runs] listRecent failed");
      return reply.status(503).send({ error: "Failed to list runs" });
    }
  });

  app.post("/api/runs/:id/resume", { schema: { params: runIdParamSchema } }, async (request, reply) => {
    const { id } = request.params as z.infer<typeof runIdParamSchema>;
      const workspaceId = workspaceIdFrom(request);
      if (workspaceId) {
        const existing = await runsGate.getById(id, workspaceId);
        if (existing && existing.workspaceId !== workspaceId) {
          return reply.status(403).send({ error: "Forbidden", message: "Run belongs to another workspace" });
        }
      }
      // RUN-025: resumeRun's null contract covers "not resumable"; a transport
      // failure (DB down) still throws. Map it to the same 400 shape with the
      // real cause so a DB outage does not surface as an opaque 500.
      let result: Awaited<ReturnType<typeof runsGate.resumeRun>>;
      try {
        result = await runsGate.resumeRun(id, workspaceId);
      } catch (err) {
        request.log.error({ err }, "[runs] resumeRun transport failure");
        return reply.status(400).send({ error: "run not resumable", runId: id, cause: err instanceof Error ? err.message : String(err) });
      }
      if (!result) {
        return reply.status(400).send({ error: "run not resumable", runId: id });
      }
      const { run, checkpoint } = result;
    // audit MEDIUM-6: resume honors the run's original runtime. Only a concrete
    // known runtime is forwarded; "auto"/unknown stays absent so the Router
    // re-decides. Same validator as the pin path; its set matches
    // queue/run-worker.ts KNOWN_RUNTIMES.
    const resumeExplicitRuntime = runtimeTypeFromString(run.runtimeType);
    const queueMode = queueGate.mode();
    const resumeContext = checkpoint ? { watermarkSeq: checkpoint.watermarkSeq, completedCallIds: checkpoint.completedCallIds, historyRef: checkpoint.historyRef, updatedAt: checkpoint.updatedAt } : { watermarkSeq: 0, completedCallIds: [] as string[] };
    // Q-2/Q-5: delivery honesty. An enqueue/inline failure used to log and
    // still return 200 success; callers could not distinguish delivered
    // from lost resumes (or duplicate no-ops).
    let delivery: "queued" | "inline" | "failed" = queueMode === "bullmq" ? "queued" : "inline";
    let deliveryDetail: string | null = null;
    let currentStatus = run.status;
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
          // @ts-ignore extra resume payload not typed in EnqueueRunInput
          resumeContext,
          // @ts-ignore
          resumeFrom: checkpoint,
        } as unknown as never);
      } catch (err) {
        request.log.error({ err }, "[runs] enqueue resume failed");
        delivery = "failed";
        deliveryDetail = err instanceof Error ? err.message : String(err);
      }
    } else {
      try {
        const { agentGate } = await import("../Agents/agent-gate.js");
        const { executeWithCancel } = await import("../shared/core/message-dispatch.js");
        // ponytail: single shared instance; no orphan fallback.
        const { getSharedBroker } = await import("../EventBroker/event-broker-gate.js");
        const broker = getSharedBroker();
        if (!broker) throw new Error("EventBroker not initialized (no shared broker registered).");
        const effectiveWorkspaceId = run.workspaceId ?? workspaceId ?? null;
        let agent: unknown = null;
        try {
          if (typeof (agentGate as unknown as Record<string, unknown>).getById === "function") {
            agent = await (agentGate as unknown as { getById: (id: string, db?: unknown, workspaceId?: string | null) => Promise<unknown> }).getById(run.agentId, undefined, effectiveWorkspaceId);
          }
        } catch {}
        if (!agent) {
          try {
            const list = await (agentGate as unknown as { list: (filters?: { workspaceId?: string }) => Promise<unknown[]> }).list(
              effectiveWorkspaceId ? { workspaceId: effectiveWorkspaceId } : undefined,
            );
            agent = (list as Array<{ id: string }>).find((a) => a.id === run.agentId) ?? null;
          } catch {}
        }
        if (agent) {
          void executeWithCancel({
            agent: agent as any,
            channelId: run.channelId,
            workspaceId: effectiveWorkspaceId ?? "default",
            userInput: "",
            broker,
            runId: run.id,
            ...(resumeExplicitRuntime ? { explicitRuntime: resumeExplicitRuntime } : {}),
            resumeContext,
          }).catch((err) => {
            request.log.error({ err, runId: run.id }, "[runs] inline resume execute failed");
          });
        } else {
          // RUN-006: no agent resolved = nothing will execute the resume.
          // Fail the queued row so it does not stay stranded in `queued`.
          request.log.error({ runId: run.id, agentId: run.agentId }, "[runs] inline resume skipped: agent not found");
          delivery = "failed";
          deliveryDetail = `agent not found: ${run.agentId}`;
          try {
            const { stateGate } = await import("../State/state-gate.js");
            const failedOutcome = await stateGate.applyRunTransition({
              runId: run.id,
              to: "failed",
              reason: "resume_agent_not_found",
              errorCode: "AGENT_NOT_FOUND",
              broker,
              workspaceId: effectiveWorkspaceId,
            });
            if (failedOutcome?.row) currentStatus = failedOutcome.row.status;
          } catch {}
        }
      } catch (err) {
        request.log.error({ err }, "[runs] inline resume execute failed");
        delivery = "failed";
        deliveryDetail = err instanceof Error ? err.message : String(err);
      }
    }
    return reply.send({ runId: run.id, status: currentStatus, resumeFrom: checkpoint, delivery, ...(deliveryDetail ? { deliveryDetail } : {}) });
  });

  app.get("/api/runs/:id/compensations", { schema: { params: runIdParamSchema } }, async (request, reply) => {
      const { id } = request.params as z.infer<typeof runIdParamSchema>;
      const workspaceId = workspaceIdFrom(request);
      const run = await runsGate.getById(id, workspaceId);
      if (!run) return reply.status(404).send({ error: "run not found" });
      if (workspaceId && run.workspaceId !== workspaceId) {
        return reply.status(403).send({ error: "Forbidden", message: "Run belongs to another workspace" });
      }
      const entries = await runsGate.listCompensations(id, workspaceId);
      return reply.send({ runId: id, entries });
  });

  app.post("/api/runs/:id/compensations/:compId/undo", { schema: { params: runCompParamsSchema } }, async (request, reply) => {
      const { id, compId } = request.params as z.infer<typeof runCompParamsSchema>;
      const workspaceId = workspaceIdFrom(request);
      const run = await runsGate.getById(id, workspaceId);
      if (!run) return reply.status(404).send({ error: "run not found" });
      if (workspaceId && run.workspaceId !== workspaceId) {
        return reply.status(403).send({ error: "Forbidden", message: "Run belongs to another workspace" });
      }
      const result = await runsGate.undoCompensation(id, compId, workspaceId);
      if (!result.ok) return reply.status(400).send({ error: result.error });
      const entries = await runsGate.listCompensations(id, workspaceId);
      try {
        const { getSharedBroker } = await import("../EventBroker/event-broker-gate.js");
        const broker = getSharedBroker();
        if (broker) {
          broker.emit("run.compensations" as never, { runId: id, entries } as never, { channelId: run.channelId } as never);
        } else {
          console.warn("[runs] dropped run.compensations: no shared broker registered");
        }
      } catch {}
      return reply.send({ runId: id, entries });
  });

  app.get("/api/runs/:id", { schema: { params: runIdParamSchema } }, async (request, reply) => {
      const { id } = request.params as z.infer<typeof runIdParamSchema>;
      const workspaceId = workspaceIdFrom(request);
      const run = await runsGate.getById(id, workspaceId);
      if (!run) return reply.status(404).send({ error: "run not found" });
      if (workspaceId && run.workspaceId !== workspaceId) {
        return reply.status(403).send({ error: "Forbidden", message: "Run belongs to another workspace" });
      }
      const entries = await runsGate.listCompensations(id, workspaceId);
      return reply.send({ run, compensations: entries });
    },
  );
}
