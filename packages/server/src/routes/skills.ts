import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  skillsGate,
  createSkillSchema,
  updateSkillSchema,
  skillParamsSchema,
  type CreateSkillBody,
  type UpdateSkillBody,
  type SkillParams,
} from "../skills/skills-gate.js";
import { globalBroker } from "../shared/sockets/register-socket-server.js";
import { validatorCompiler } from "../shared/core/validation.js";
import { isDatabaseConfigured, isNoDatabaseError, resolveTier } from "../shared/config/database.js";
import { tierContextFor } from "../workspace/workspace-gate.js";
import { localModeNotImplemented } from "../shared/core/local-mode-guard.js";

function emitWorkspaceSync(): void {
  globalBroker?.emit("workspace:sync", {});
}

function isForeignKeyViolation(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { code?: string }).code === "23503");
}

function isLocalDegradedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; statusCode?: unknown; message?: unknown };
  if (e.code === "LOCAL_MODE_DEGRADED" || e.statusCode === 501 || isNoDatabaseError(err)) return true;
  return /database_url is not set/i.test(String(e.message ?? ""));
}

async function isLocalSkillsMode(request: unknown): Promise<boolean> {
  const req = request as { db?: unknown; workspaceId?: unknown };
  if (req?.db) return false;
  const wsId = typeof req?.workspaceId === "string" && req.workspaceId.trim() ? req.workspaceId.trim() : null;
  if (wsId) {
    const ctx = await tierContextFor(wsId).catch(() => null);
    if (ctx && resolveTier(ctx).tier === "local") return true;
  }
  return !isDatabaseConfigured();
}

// Validation-shaped failures stay 400 (they are the client's to fix); a
// DB outage or anything else from the service is a 500, not a client error.
function errorStatus(err: any): number {
  if (err?.name === "ZodError" || err?.statusCode === 400) return 400;
  if (isLocalDegradedError(err)) return 501;
  return 500;
}

function errorReply(err: any): { statusCode: number; error: string; code?: string; message: string; suggestion?: string } {
  const statusCode = errorStatus(err);
  if (statusCode === 501) {
    return localModeNotImplemented("Skill management");
  }
  return {
    statusCode,
    error: statusCode === 400 ? "Bad Request" : "Internal Server Error",
    message: err?.message ?? String(err),
  };
}

const agentSkillParamsSchema = z.object({
  id: z.string().min(1),
  skillId: z.string().min(1),
});

export async function skillRoutes(app: FastifyInstance) {
  if (!app.validatorCompiler) {
    app.setValidatorCompiler(validatorCompiler);
  }

  // GET /api/skills
  app.get<{ Querystring: { category?: string; limit?: number } }>(
    "/api/skills",
    {
      schema: {
        querystring: z.object({
          category: z.string().optional(),
          limit: z.coerce.number().int().min(1).max(200).default(100),
        }),
      },
    },
    async (request) => {
      return skillsGate.list({ category: request.query.category, limit: request.query.limit });
    }
  );

  // GET /api/skills/:id
  app.get<{ Params: SkillParams }>(
    "/api/skills/:id",
    { schema: { params: skillParamsSchema } },
    async (request, reply) => {
      const skill = await skillsGate.getById(request.params.id);
      if (!skill) {
        return reply.status(404).send({ statusCode: 404, error: "Not Found", message: "Skill not found" });
      }
      return skill;
    }
  );

  // POST /api/skills
  app.post<{ Body: CreateSkillBody }>(
    "/api/skills",
    { schema: { body: createSkillSchema } },
    async (request, reply) => {
      try {
        const skill = await skillsGate.create(request.body);
        emitWorkspaceSync();
        return reply.status(201).send(skill);
      } catch (err: any) {
        const body = errorReply(err);
        return reply.status(body.statusCode).send(body);
      }
    }
  );

  // PUT /api/skills/:id
  app.put<{ Params: SkillParams; Body: UpdateSkillBody }>(
    "/api/skills/:id",
    { schema: { params: skillParamsSchema, body: updateSkillSchema } },
    async (request, reply) => {
      try {
        const skill = await skillsGate.update(request.params.id, request.body);
        if (!skill) {
          return reply.status(404).send({ statusCode: 404, error: "Not Found", message: "Skill not found" });
        }
        emitWorkspaceSync();
        return skill;
      } catch (err: any) {
        const body = errorReply(err);
        return reply.status(body.statusCode).send(body);
      }
    }
  );

  // DELETE /api/skills/:id
  app.delete<{ Params: SkillParams }>(
    "/api/skills/:id",
    { schema: { params: skillParamsSchema } },
    async (request, reply) => {
      const deleted = await skillsGate.delete(request.params.id);
      if (!deleted) {
        return reply.status(404).send({ statusCode: 404, error: "Not Found", message: "Skill not found" });
      }
      emitWorkspaceSync();
      return reply.status(204).send();
    }
  );

  // GET /api/agents/:id/skills
  app.get<{ Params: SkillParams }>(
    "/api/agents/:id/skills",
    { schema: { params: skillParamsSchema } },
    async (request) => {
      const workspaceId = typeof (request as any).workspaceId === "string" ? (request as any).workspaceId.trim() : null;
      return skillsGate.getAgentSkills(request.params.id, workspaceId);
    }
  );

  // POST /api/agents/:id/skills/:skillId
  app.post<{ Params: z.infer<typeof agentSkillParamsSchema> }>(
    "/api/agents/:id/skills/:skillId",
    { schema: { params: agentSkillParamsSchema } },
    async (request, reply) => {
      if (await isLocalSkillsMode(request)) {
        return reply.status(501).send(localModeNotImplemented("Skill assignments"));
      }
      try {
        await skillsGate.assignSkill(request.params.id, request.params.skillId);
      } catch (err: any) {
        if (isLocalDegradedError(err)) {
          return reply.status(501).send(localModeNotImplemented("Skill assignments"));
        }
        // FK violations (unknown agent or skill) surface as a clean 404,
        // not a raw 500; anything else is a real failure and propagates.
        if (isForeignKeyViolation(err)) {
          return reply.status(404).send({ statusCode: 404, error: "Not Found", message: "Agent or skill not found" });
        }
        throw err;
      }
      emitWorkspaceSync();
      return reply.status(204).send();
    }
  );

  // DELETE /api/agents/:id/skills/:skillId
  app.delete<{ Params: z.infer<typeof agentSkillParamsSchema> }>(
    "/api/agents/:id/skills/:skillId",
    { schema: { params: agentSkillParamsSchema } },
    async (request, reply) => {
      if (await isLocalSkillsMode(request)) {
        return reply.status(501).send(localModeNotImplemented("Skill assignments"));
      }
      try {
        await skillsGate.removeSkill(request.params.id, request.params.skillId);
      } catch (err: any) {
        if (isLocalDegradedError(err)) {
          return reply.status(501).send(localModeNotImplemented("Skill assignments"));
        }
        if (isForeignKeyViolation(err)) {
          return reply.status(404).send({ statusCode: 404, error: "Not Found", message: "Agent or skill not found" });
        }
        throw err;
      }
      emitWorkspaceSync();
      return reply.status(204).send();
    }
  );
}
