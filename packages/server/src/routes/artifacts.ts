import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { artifactsGate } from "../artifacts/artifacts-gate.js";
import { validatorCompiler } from "../shared/core/validation.js";

const artifactsQuerySchema = z.object({
  runId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.coerce.number().int().min(0).max(10000).optional(),
  offset: z.coerce.number().int().min(0).max(10000).optional(),
});

const artifactParamsSchema = z.object({
  id: z.string().min(1),
});

const runArtifactsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.coerce.number().int().min(0).max(10000).optional(),
  offset: z.coerce.number().int().min(0).max(10000).optional(),
});

function toOffset(cursor: string | number | undefined, fallback: number | undefined): number | undefined {
  const raw = cursor ?? fallback;
  if (raw == null) return undefined;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(10000, Math.max(0, Math.floor(n)));
}

function callerWorkspaceId(request: unknown): string | null {
  const ws = (request as { workspaceId?: unknown })?.workspaceId;
  return typeof ws === "string" && ws.trim() ? ws.trim() : null;
}

export async function artifactsRoutes(app: FastifyInstance) {
  if (!app.validatorCompiler) {
    app.setValidatorCompiler(validatorCompiler);
  }

  app.get<{ Querystring: z.infer<typeof artifactsQuerySchema> }>("/api/artifacts", { schema: { querystring: artifactsQuerySchema } }, async (request, reply) => {
    const query = request.query;
    const callerWs = callerWorkspaceId(request);
    if (callerWs && query.workspaceId && query.workspaceId !== callerWs) {
      return reply.status(403).send({ error: "Forbidden", message: "workspaceId does not match caller workspace" });
    }
    const limit = query.limit;
    const offset = toOffset(query.cursor, query.offset);
    const opts = { limit, offset };
    if (query.runId) {
      const rows = await artifactsGate.listByRun(query.runId, opts);
      if (callerWs && rows.some((r) => r.workspaceId !== undefined && r.workspaceId !== callerWs)) {
        return reply.status(403).send({ error: "Forbidden", message: "Artifacts belong to another workspace" });
      }
      return reply.send({ artifacts: rows });
    }
    if (query.workspaceId) {
      // ART-4: bind the query to the caller identity. A mismatched
      // workspaceId enumerates another workspace's artifacts on shared DBs.
      const rows = await artifactsGate.listByWorkspace(query.workspaceId, opts);
      return reply.send({ artifacts: rows });
    }
    return reply.status(400).send({ error: "runId or workspaceId query required" });
  });

  app.get<{ Params: z.infer<typeof artifactParamsSchema> }>("/api/artifacts/:id", { schema: { params: artifactParamsSchema } }, async (request, reply) => {
    const { id } = request.params;
    const row = await artifactsGate.getById(id);
    if (!row) return reply.status(404).send({ error: "artifact not found" });
    const callerWs = callerWorkspaceId(request);
    if (callerWs && row.workspaceId !== undefined && row.workspaceId !== callerWs) {
      return reply.status(403).send({ error: "Forbidden", message: "Artifact belongs to another workspace" });
    }
    return reply.send({ artifact: row });
  });

  app.get<{ Params: z.infer<typeof artifactParamsSchema>; Querystring: z.infer<typeof runArtifactsQuerySchema> }>("/api/runs/:id/artifacts", { schema: { params: artifactParamsSchema, querystring: runArtifactsQuerySchema } }, async (request, reply) => {
    const { id } = request.params;
    const q = request.query;
    const limit = q.limit;
    const offset = toOffset(q.cursor, q.offset);
    const rows = await artifactsGate.listByRun(id, { limit, offset });
    const callerWs = callerWorkspaceId(request);
    if (callerWs && rows.some((r) => r.workspaceId !== undefined && r.workspaceId !== callerWs)) {
      return reply.status(403).send({ error: "Forbidden", message: "Artifacts belong to another workspace" });
    }
    return reply.send({ runId: id, artifacts: rows });
  });
}
