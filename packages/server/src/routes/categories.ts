import type { FastifyInstance } from "fastify";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  getCategoryById,
  listCategories,
  createCategory,
  updateCategory,
  removeCategory,
} from "../Channels/channel-gate.js";
import { maybeSend304 } from "../shared/core/http-cache.js";
import { globalBroker } from "../shared/sockets/register-socket-server.js";
import { validatorCompiler } from "../shared/core/validation.js";

const listCategoriesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(200),
  offset: z.coerce.number().int().min(0).optional(),
  cursor: z.coerce.number().int().min(0).optional(),
});

const createCategorySchema = z.object({
  name: z.string().min(1),
  ownedByAgentId: z.string().nullable().optional(),
  embeddingProfileId: z.string().nullable().optional(),
  createdBy: z.string().min(1),
  position: z.number().int().default(0),
});

const updateCategorySchema = z.object({
  name: z.string().min(1).optional(),
  ownedByAgentId: z.string().nullable().optional(),
  embeddingProfileId: z.string().nullable().optional(),
  position: z.number().int().optional(),
});

const paramIdSchema = z.object({
  id: z.string().min(1),
});

function emitWorkspaceSync(): void {
  globalBroker?.emit("workspace:sync", {});
}

function callerWorkspaceId(request: unknown): string | null {
  const ws = (request as { workspaceId?: unknown })?.workspaceId;
  return typeof ws === "string" && ws.trim() ? ws.trim() : null;
}

export async function categoryRoutes(app: FastifyInstance) {
  if (!app.validatorCompiler) {
    app.setValidatorCompiler(validatorCompiler);
  }

  // GET /api/categories - List categories with nested channels, limit+cursor compat (capped 200)
  app.get<{ Querystring: z.infer<typeof listCategoriesQuerySchema> }>(
    "/api/categories",
    { schema: { querystring: listCategoriesQuerySchema } },
    async (req, reply) => {
      const limit = req.query.limit;
      const offset = req.query.cursor ?? req.query.offset ?? 0;
      const list = await listCategories({
        limit,
        offset,
        workspaceId: (req as any).workspaceId ?? null,
        db: (req as any).db,
      });
      if (maybeSend304(req, reply, list)) return;
      return list;
    },
  );

  // POST /api/categories - Create a category
  app.post<{ Body: z.infer<typeof createCategorySchema> }>(
    "/api/categories",
    { schema: { body: createCategorySchema } },
    async (request, reply) => {
      const res = await createCategory(
        {
          name: request.body.name,
          workspaceId: (request as any).workspaceId ?? null,
          ownedByAgentId: request.body.ownedByAgentId ?? null,
          embeddingProfileId: request.body.embeddingProfileId ?? null,
          createdBy: request.body.createdBy,
          position: request.body.position,
        },
        (request as any).db,
      );
    // CHN-006b: duplicate is a union, not a throw (was unhandled 500).
    if ((res as any)?.error === "duplicate_name") {
      return reply.status(409).send({ error: "Conflict", message: `Category already exists: ${(res as any).name}` });
    }
      emitWorkspaceSync();
      return reply.status(201).send(res);
    }
  );

  async function updateCategoryHandler(
    request: FastifyRequest<{ Params: { id: string }; Body: z.infer<typeof updateCategorySchema> }>,
    reply: FastifyReply,
  ) {
    const callerWs = callerWorkspaceId(request);
    if (callerWs) {
      const existing = await getCategoryById(request.params.id, (request as any).db);
      if (!existing) {
        return reply.status(404).send({ error: "Not Found", message: "Category not found" });
      }
      if (existing.workspaceId !== callerWs) {
        return reply.status(403).send({ error: "Forbidden", message: "Category belongs to another workspace" });
      }
    }

    const updated = await updateCategory(
      request.params.id,
      {
        name: request.body.name,
        ownedByAgentId: request.body.ownedByAgentId,
        embeddingProfileId: request.body.embeddingProfileId,
        position: request.body.position,
      },
      (request as any).db,
    );

    if (!updated) {
      return reply.status(404).send({ error: "Not Found", message: "Category not found" });
    }

    emitWorkspaceSync();
    return updated;
  }

  app.put<{ Params: { id: string }; Body: z.infer<typeof updateCategorySchema> }>(
    "/api/categories/:id",
    { schema: { params: paramIdSchema, body: updateCategorySchema } },
    updateCategoryHandler,
  );

  app.patch<{ Params: { id: string }; Body: z.infer<typeof updateCategorySchema> }>(
    "/api/categories/:id",
    { schema: { params: paramIdSchema, body: updateCategorySchema } },
    updateCategoryHandler,
  );

  // DELETE /api/categories/:id - Delete a category (channels cascade with it)
  app.delete<{ Params: { id: string } }>(
    "/api/categories/:id",
    { schema: { params: paramIdSchema } },
    async (request, reply) => {
      const callerWs = callerWorkspaceId(request);
      if (callerWs) {
        const existing = await getCategoryById(request.params.id, (request as any).db);
        if (!existing) {
          return reply.status(404).send({ error: "Not Found", message: "Category not found" });
        }
        if (existing.workspaceId !== callerWs) {
          return reply.status(403).send({ error: "Forbidden", message: "Category belongs to another workspace" });
        }
      }
      const removed = await removeCategory(request.params.id, (request as any).db);
      if (!removed) {
        return reply.status(404).send({ error: "Not Found", message: "Category not found" });
      }
      emitWorkspaceSync();
      return reply.status(204).send();
    }
  );
}
