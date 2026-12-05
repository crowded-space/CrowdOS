import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import {
  getDb,
  dbScopeKey,
  dbForWorkspace,
  isDatabaseConfigured,
  isNoDatabaseError,
  isConnectionError,
  isSchemaMismatchError,
  resolveTier,
} from "../shared/config/database.js";
import { tierContextFor } from "../Workspace/workspace-gate.js";
import { localModeNotImplemented } from "../shared/core/local-mode-guard.js";
import { validatorCompiler } from "../shared/core/validation.js";
import { channelSettings, workspaceSafetySettings, approvalGrants } from "../db/schema.js";

const safetyIdParamSchema = z.object({
  id: z.string().min(1),
});

const fsPolicySchema = z.object({
  requireApprovalFor: z.array(z.enum(["write", "delete", "execute"])).default(["delete", "execute"]),
  autoAllowPaths: z.array(z.string()).default([]),
  blockPaths: z.array(z.string()).default([]),
});

const channelSafetySchema = z.object({
  fsPolicy: fsPolicySchema.optional(),
  safetySettings: z.object({
    defaultApprovalScope: z.enum(["once", "session", "channel", "workspace", "global"]).default("session"),
    allowInheritCategoryMount: z.boolean().default(true),
  }).optional(),
});

const workspaceSafetySchema = z.object({
  fsPolicy: fsPolicySchema.optional(),
  approvalDefaults: z.object({
    defaultScope: z.enum(["once", "session", "channel", "workspace", "global"]).default("session"),
    allowGlobalAlwaysAllow: z.boolean().default(false),
  }).optional(),
});

const grantsQuerySchema = z.object({
  workspaceId: z.string().optional(),
  channelId: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

function workspaceIdFrom(request: unknown): string | null {
  const ws = (request as { workspaceId?: unknown })?.workspaceId;
  return typeof ws === "string" && ws.trim() ? ws.trim() : null;
}

function defaultChannelSafety(channelId: string, workspaceId: string) {
  return {
    channelId,
    workspaceId,
    fsPolicy: { requireApprovalFor: ["delete", "execute"], autoAllowPaths: [], blockPaths: [] },
    safetySettings: { defaultApprovalScope: "session", allowInheritCategoryMount: true },
  };
}

function defaultWorkspaceSafety(workspaceId: string) {
  return {
    workspaceId,
    fsPolicy: { requireApprovalFor: ["delete", "execute"], autoAllowPaths: [], blockPaths: [] },
    approvalDefaults: { defaultScope: "session", allowGlobalAlwaysAllow: false },
  };
}

function isLocalDegradedDbError(err: unknown): boolean {
  if (isNoDatabaseError(err) || isConnectionError(err) || isSchemaMismatchError(err)) return true;
  const msg = String((err as { message?: unknown })?.message ?? "");
  return /database_url is not set/i.test(msg);
}

async function tryResolveSafetyDb(request: unknown, explicitWorkspaceId?: string | null): Promise<ReturnType<typeof getDb> | null> {
  if (dbScopeKey() !== "global") return getDb();
  const targetWs = explicitWorkspaceId ?? workspaceIdFrom(request);
  if (targetWs) {
    const ctx = await tierContextFor(targetWs).catch(() => null);
    if (ctx && resolveTier(ctx).tier === "local") return null;
    if (ctx && resolveTier(ctx).tier === "dual") {
      try {
        return await dbForWorkspace(targetWs);
      } catch (err) {
        if (isNoDatabaseError(err)) return null;
        throw err;
      }
    }
  }
  if (!isDatabaseConfigured()) return null;
  try {
    return getDb();
  } catch (err) {
    if (isNoDatabaseError(err) || /database_url is not set/i.test(String((err as Error)?.message ?? ""))) {
      return null;
    }
    throw err;
  }
}

export async function safetyRoutes(app: FastifyInstance) {
  if (!app.validatorCompiler) {
    app.setValidatorCompiler(validatorCompiler);
  }

  // Channel safety
  // §30: channel_settings is keyed by (channel_id, workspace_id), so every
  // read and write carries the workspace scope resolved by the tenant hook.
  app.get<{ Params: { id: string } }>(
    "/api/channels/:id/safety",
    { schema: { params: safetyIdParamSchema } },
    async (request) => {
      const workspaceId = workspaceIdFrom(request) ?? "default";
      const db = await tryResolveSafetyDb(request);
      if (!db) return defaultChannelSafety(request.params.id, workspaceId);
      try {
        const row = await db.query.channelSettings.findFirst({
          where: and(eq(channelSettings.channelId, request.params.id), eq(channelSettings.workspaceId, workspaceId)),
        });
        if (!row) return defaultChannelSafety(request.params.id, workspaceId);
        return row;
      } catch (err) {
        if (isLocalDegradedDbError(err)) return defaultChannelSafety(request.params.id, workspaceId);
        throw err;
      }
    },
  );

  app.put<{ Params: { id: string }; Body: z.infer<typeof channelSafetySchema> }>(
    "/api/channels/:id/safety",
    { schema: { params: safetyIdParamSchema, body: channelSafetySchema } },
    async (request, reply) => {
      const workspaceId = workspaceIdFrom(request) ?? "default";
      const db = await tryResolveSafetyDb(request);
      if (!db) {
        return reply.status(501).send(localModeNotImplemented("Channel safety policy updates"));
      }
      const scopeWhere = and(
        eq(channelSettings.channelId, request.params.id),
        eq(channelSettings.workspaceId, workspaceId),
      );
      const existing = await db.query.channelSettings.findFirst({ where: scopeWhere });
      const payload: any = { channelId: request.params.id, workspaceId, updatedAt: new Date() };
      if (request.body.fsPolicy) payload.fsPolicy = request.body.fsPolicy;
      if (request.body.safetySettings) payload.safetySettings = request.body.safetySettings;
      if (!existing) {
        const [inserted] = await db.insert(channelSettings).values({
          channelId: request.params.id,
          workspaceId,
          fsPolicy: payload.fsPolicy ?? { requireApprovalFor: ["delete","execute"], autoAllowPaths: [], blockPaths: [] },
          safetySettings: payload.safetySettings ?? { defaultApprovalScope: "session", allowInheritCategoryMount: true },
          updatedAt: new Date(),
        }).returning();
        return inserted;
      }
      const [updated] = await db.update(channelSettings).set(payload).where(scopeWhere).returning();
      return updated;
    },
  );

  // Workspace safety
  app.get<{ Params: { id: string } }>(
    "/api/workspaces/:id/safety",
    { schema: { params: safetyIdParamSchema } },
    async (request, reply) => {
      const callerWs = workspaceIdFrom(request);
      if (callerWs && request.params.id !== callerWs) {
        return reply.status(403).send({ statusCode: 403, error: "Forbidden", message: "Workspace mismatch" });
      }
      const db = await tryResolveSafetyDb(request, request.params.id);
      if (!db) return defaultWorkspaceSafety(request.params.id);
      try {
        const row = await db.query.workspaceSafetySettings.findFirst({ where: eq(workspaceSafetySettings.workspaceId, request.params.id) });
        if (!row) return defaultWorkspaceSafety(request.params.id);
        return row;
      } catch (err) {
        if (isLocalDegradedDbError(err)) return defaultWorkspaceSafety(request.params.id);
        throw err;
      }
    },
  );

  app.put<{ Params: { id: string }; Body: z.infer<typeof workspaceSafetySchema> }>(
    "/api/workspaces/:id/safety",
    { schema: { params: safetyIdParamSchema, body: workspaceSafetySchema } },
    async (request, reply) => {
      const callerWs = workspaceIdFrom(request);
      if (callerWs && request.params.id !== callerWs) {
        return reply.status(403).send({ statusCode: 403, error: "Forbidden", message: "Workspace mismatch" });
      }
      const db = await tryResolveSafetyDb(request, request.params.id);
      if (!db) {
        return reply.status(501).send(localModeNotImplemented("Workspace safety policy updates"));
      }
      const existing = await db.query.workspaceSafetySettings.findFirst({ where: eq(workspaceSafetySettings.workspaceId, request.params.id) });
      const payload: any = { workspaceId: request.params.id, updatedAt: new Date() };
      if (request.body.fsPolicy) payload.fsPolicy = request.body.fsPolicy;
      if (request.body.approvalDefaults) payload.approvalDefaults = request.body.approvalDefaults;
      if (!existing) {
        const [inserted] = await db.insert(workspaceSafetySettings).values({
          workspaceId: request.params.id,
          fsPolicy: payload.fsPolicy ?? { requireApprovalFor: ["delete","execute"], autoAllowPaths: [], blockPaths: [] },
          approvalDefaults: payload.approvalDefaults ?? { defaultScope: "session", allowGlobalAlwaysAllow: false },
          updatedAt: new Date(),
        }).returning();
        return inserted;
      }
      const [updated] = await db.update(workspaceSafetySettings).set(payload).where(eq(workspaceSafetySettings.workspaceId, request.params.id)).returning();
      return updated;
    },
  );

  // Grants management
  app.get<{ Querystring: z.infer<typeof grantsQuerySchema> }>(
    "/api/approvals/grants",
    { schema: { querystring: grantsQuerySchema } },
    async (request, reply) => {
      const callerWs = workspaceIdFrom(request);
      const workspaceId = request.query?.workspaceId as string | undefined;
      if (callerWs && workspaceId && workspaceId !== callerWs) {
        return reply.status(403).send({ statusCode: 403, error: "Forbidden", message: "workspaceId does not match caller workspace" });
      }
      const db = await tryResolveSafetyDb(request, workspaceId ?? callerWs);
      if (!db) return { grants: [] };
      const channelId = request.query?.channelId as string | undefined;
      const limit = Math.min(200, request.query?.limit ?? 100);
      const effectiveWs = workspaceId ?? callerWs ?? undefined;
      const filters = [];
      if (effectiveWs) filters.push(eq(approvalGrants.workspaceId, effectiveWs));
      if (channelId) filters.push(eq(approvalGrants.channelId, channelId));
      try {
        const rows = await db.query.approvalGrants.findMany({ where: filters.length ? and(...filters) : undefined, limit });
        return { grants: rows };
      } catch (err) {
        if (isLocalDegradedDbError(err)) return { grants: [] };
        throw err;
      }
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/approvals/grants/:id",
    { schema: { params: safetyIdParamSchema } },
    async (request, reply) => {
      const db = await tryResolveSafetyDb(request);
      if (!db) {
        return reply.status(501).send(localModeNotImplemented("Approval grant deletion"));
      }
      const row = await db.query.approvalGrants.findFirst({ where: eq(approvalGrants.id, request.params.id) });
      if (!row) return reply.status(404).send({ error: "Not Found", message: "Grant not found" });
      const callerWs = workspaceIdFrom(request);
      if (callerWs && row.workspaceId && row.workspaceId !== callerWs) {
        return reply.status(403).send({ statusCode: 403, error: "Forbidden", message: "Grant belongs to another workspace" });
      }
      await db.delete(approvalGrants).where(eq(approvalGrants.id, request.params.id));
      return { success: true };
    },
  );
}
