import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { isDatabaseConfigured, resolveTier } from "../shared/config/database.js";
import { localModeDegraded } from "../shared/core/local-mode-guard.js";
import { tierContextFor } from "../Workspace/workspace-gate.js";
import { skillsGate } from "../Skills/skills-gate.js";
import { agentGate } from "../Agents/agent-gate.js";
import { moduleGate } from "../Modules/module-gate.js";
import { toolsGate } from "../Tools/tools-gate.js";
import { contextPipeline, runtimeGate } from "../Runtime/context-gate.js";
import { globalBroker } from "../shared/sockets/register-socket-server.js";
import { redactSecrets, redactApiKeyFields } from "../shared/core/redact.js";
import { validatorCompiler } from "../shared/core/validation.js";

const studioAgentParamSchema = z.object({
  id: z.string().min(1),
});

const studioOverrideParamSchema = z.object({
  id: z.string().min(1),
  overrideId: z.string().min(1),
});

const studioManifestBodySchema = z.object({
  modelModuleId: z.string().min(1).optional(),
  instructionModuleIds: z.array(z.string().min(1)).optional(),
  skillIds: z.array(z.string().min(1)).optional(),
  toolkitModuleId: z.string().min(1).optional(),
  constraintsModuleId: z.string().min(1).optional(),
});

const inspectPromptBodySchema = z.object({
  agentId: z.string().min(1),
  channelId: z.string().min(1).optional(),
  userInput: z.string().optional(),
  runtimeType: z.enum(["conversational", "agentic", "swarm", "coding", "research"]).optional(),
});

function workspaceIdFrom(request: any): string | null {
  const workspaceId = request.workspaceId;
  return typeof workspaceId === "string" && workspaceId.trim() ? workspaceId.trim() : null;
}

/**
 * Runtime-override write body. `id` replaces an existing override of the same
 * agent; without it the route mints a new one. The body fully describes the
 * row (PUT semantics): an omitted field clears it.
 */
const runtimeOverrideBodySchema = z.object({
  id: z.string().min(1).optional(),
  overrideType: z.enum(["runtime_patch", "temp_permission", "context_inject"]).optional(),
  instructionPatch: z
    .object({
      append: z.array(z.string()).optional(),
      replace: z.array(z.string()).optional(),
      targetModuleId: z.string().optional(),
      replaceTarget: z.string().optional(),
    })
    .optional(),
  permissionPatch: z
    .object({
      grantTools: z.array(z.string()).optional(),
      revokeTools: z.array(z.string()).optional(),
    })
    .optional(),
  createdBy: z.string().min(1).optional(),
  expiresAt: z
    .string()
    .refine((v) => !Number.isNaN(Date.parse(v)), { message: "expiresAt must be a parseable date" })
    .nullable()
    .optional(),
});

type RuntimeOverrideBody = z.infer<typeof runtimeOverrideBodySchema>;

/**
 * Resolve the agent and the workspace scope for the runtime-override routes.
 * The scope comes from the request (tenant header) first and from the agent
 * row as the fallback — the same precedence the manifest routes use.
 */
async function resolveOverrideScope(request: any): Promise<
  | { ok: true; agentId: string; workspaceId: string }
  | { ok: false; status: number; body: Record<string, unknown> }
> {
  const requestedWorkspaceId = workspaceIdFrom(request);
  const agent = await agentGate.getById(request.params.id, request.db, requestedWorkspaceId);
  if (!agent) {
    return {
      ok: false,
      status: 404,
      body: { statusCode: 404, error: "Not Found", message: "Agent not found" },
    };
  }
  const workspaceId = requestedWorkspaceId ?? agent.workspaceId ?? null;
  if (!workspaceId) {
    return {
      ok: false,
      status: 400,
      body: {
        statusCode: 400,
        error: "Bad Request",
        message: "Workspace context is required for runtime overrides",
      },
    };
  }
  return { ok: true, agentId: agent.id, workspaceId };
}

export async function studioRoutes(app: FastifyInstance) {
  if (!app.validatorCompiler) {
    app.setValidatorCompiler(validatorCompiler);
  }
  // Local-first: loopback is the trust boundary; no role gates (single user).

  // GET /api/studio/agents/:id/manifest
  app.get<{ Params: z.infer<typeof studioAgentParamSchema> }>(
    "/api/studio/agents/:id/manifest",
    { schema: { params: studioAgentParamSchema } },
    async (request, reply) => {
      const requestedWorkspaceId = workspaceIdFrom(request);
      const agent = await agentGate.getById(request.params.id, (request as any).db, requestedWorkspaceId);

      if (!agent) {
        return reply.status(404).send({ statusCode: 404, error: "Not Found", message: "Agent not found" });
      }

      const workspaceId = requestedWorkspaceId ?? agent.workspaceId ?? null;
      // Explicit handle pins PG exactly; null/undefined (local-only) falls
      // into the tier-aware gate ports — never ambient getDb(), which throws
      // bare DATABASE_URL for local workspaces and 500'd every manifest.
      const reqDb = (request as any).db ?? undefined;

      // Manifest slots are independent once the agent row is known, so fetch them in one batch.
      // Module + stack slots go through their owning gates (tier-aware,
      // workspace-scoped to the agent). No direct table reads from the route.
      const [rawModel, stackLinks, activeSkills, resolvedToolIds, constraintsModule, toolkitModule] = await Promise.all([
        agent.modelModuleId
          ? moduleGate.model.get(agent.modelModuleId, workspaceId)
          : Promise.resolve(null),
        agentGate.getInstructionStack(agent.id, reqDb, workspaceId),
        skillsGate.getAgentSkills(agent.id, workspaceId),
        skillsGate.getResolvedToolsForAgent(agent.id, workspaceId),
        agent.constraintsModuleId
          ? moduleGate.constraints.get(agent.constraintsModuleId, workspaceId)
          : Promise.resolve(null),
        agent.toolkitModuleId
          ? moduleGate.toolkit.get(agent.toolkitModuleId, workspaceId)
          : Promise.resolve(null),
      ]);

      // 1. Model Slot — redact apiKey before returning (P0-2)
      const modelModule = rawModel ? redactApiKeyFields(rawModel as Record<string, unknown>) : null;

      // 2. Instruction Stack
      const instructionStack = stackLinks.map((l: any) => ({
        id: l.id,
        moduleId: l.instructionModuleId,
        priorityOrder: l.priorityOrder,
        module: l.instructionModule,
      }));

      // 3 + 4. Skills resolved above; tool lookup is a sync registry read (no extra trip).
      const tools = resolvedToolIds.map(tid => toolsGate.get(tid)).filter(Boolean);

      return {
        identity: {
          id: agent.id,
          name: agent.name,
          title: agent.title,
          species: agent.species,
          avatar: agent.avatar,
          authorityLevel: agent.authorityLevel,
          l3Subtype: agent.l3Subtype,
          status: agent.status,
          isTemplate: agent.isTemplate,
          memorySharingPolicy: agent.memorySharingPolicy,
        },
        slots: {
          model: modelModule,
          instructionStack,
          skills: activeSkills,
          tools,
          toolkit: toolkitModule,
          constraints: constraintsModule,
        },
      };
    }
  );

  // PUT /api/studio/agents/:id/manifest
  app.put<{
    Params: z.infer<typeof studioAgentParamSchema>;
    Body: z.infer<typeof studioManifestBodySchema>;
  }>(
    "/api/studio/agents/:id/manifest",
    { schema: { params: studioAgentParamSchema, body: studioManifestBodySchema } },
    async (request, reply) => {
      const agentId = request.params.id;
      const { modelModuleId, instructionModuleIds, skillIds, toolkitModuleId, constraintsModuleId } = request.body;
      const workspaceId = workspaceIdFrom(request);

      const agent = await agentGate.getById(agentId, (request as any).db, workspaceId);
      if (!agent) {
        return reply.status(404).send({ statusCode: 404, error: "Not Found", message: "Agent not found" });
      }
      const effectiveWorkspaceId = workspaceId ?? agent.workspaceId ?? null;
      // Explicit handle pins PG exactly; null/undefined (local-only) lets
      // the gates resolve the tier — never ambient getDb().
      const reqDb = (request as any).db ?? undefined;

      // 1. Update Agent FKs through the gate: reference validation plus
      // roster-cache invalidation belong to Agents (direct agents-table
      // writes from other domains are forbidden).
      const agentUpdates: { modelModuleId?: string; toolkitModuleId?: string; constraintsModuleId?: string } = {};
      if (modelModuleId !== undefined) agentUpdates.modelModuleId = modelModuleId;
      if (toolkitModuleId !== undefined) agentUpdates.toolkitModuleId = toolkitModuleId;
      if (constraintsModuleId !== undefined) agentUpdates.constraintsModuleId = constraintsModuleId;

      try {
        if (Object.keys(agentUpdates).length > 0) {
          await agentGate.update(agentId, agentUpdates, reqDb, effectiveWorkspaceId);
        }

        // 2. Update Instruction Stack if provided
        if (instructionModuleIds && Array.isArray(instructionModuleIds)) {
          // XD-015: atomic replace through the Agents gate (all-or-nothing per
          // tier: PG transaction / local file swap). No direct
          // agentInstructionStacks writes from the route.
          await agentGate.replaceInstructionStack(agentId, instructionModuleIds, reqDb, effectiveWorkspaceId);
        }

        // 3. Update Skills if provided
        if (skillIds && Array.isArray(skillIds)) {
          // SK-001: atomic replace through the Skills gate (all-or-nothing in
          // one transaction + cache invalidation owned by the domain). No
          // direct agentSkills writes from the route. Skill links are PG-only
          // (the catalog has no local tier): a non-empty assignment in a
          // local-only workspace fails honestly instead of 500ing on getDb().
          const { tier } = resolveTier(await tierContextFor(effectiveWorkspaceId));
          if (tier === "local") {
            if (skillIds.length > 0) {
              const degraded = localModeDegraded("Skill assignments");
              throw Object.assign(new Error(degraded.message), {
                statusCode: degraded.statusCode,
                code: degraded.code,
                suggestion: degraded.suggestion,
              });
            }
          } else {
            await skillsGate.replaceAgentSkills(agentId, skillIds);
          }
        }
      } catch (err: any) {
        if (typeof err?.statusCode === "number") throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (err?.code === "23503" || /not found|only authority level|cannot fallback/i.test(msg)) {
          return reply.status(400).send({
            statusCode: 400,
            error: "Bad Request",
            message: msg,
          });
        }
        throw err;
      }

      // Invalidate remaining hot-path caches after manifest mutation
      // (toolkit/model refs; skill caches already cleared by the gate port).
      runtimeGate.invalidateModelModuleCache();

      globalBroker?.emit("workspace:sync", {});
      return { success: true, message: "Agent manifest updated successfully." };
    }
  );

  // ── Runtime overrides (live instruction patches) ──────────────────────
  // The rows live in the Agents domain's file tier (`runtime-overrides.json`).
  // The instruction-stack middleware applies them on its LOCAL branch — the
  // branch that runs when the process has no database. With a database
  // configured the middleware takes its PG branch, and the PG tier still has
  // no writer, so the write is refused instead of storing a row nothing
  // would apply.

  // GET /api/studio/agents/:id/runtime-overrides
  app.get<{ Params: z.infer<typeof studioAgentParamSchema> }>(
    "/api/studio/agents/:id/runtime-overrides",
    { schema: { params: studioAgentParamSchema } },
    async (request, reply) => {
      const resolved = await resolveOverrideScope(request);
      if (!resolved.ok) return reply.status(resolved.status).send(resolved.body);

      const overrides = await agentGate.listLocalRuntimeOverrides(
        resolved.agentId,
        resolved.workspaceId,
      );
      return { overrides };
    },
  );

  // PUT /api/studio/agents/:id/runtime-overrides
  app.put<{ Params: z.infer<typeof studioAgentParamSchema>; Body: RuntimeOverrideBody }>(
    "/api/studio/agents/:id/runtime-overrides",
    {
      schema: { params: studioAgentParamSchema, body: runtimeOverrideBodySchema },
    },
    async (request, reply) => {
      const resolved = await resolveOverrideScope(request);
      if (!resolved.ok) return reply.status(resolved.status).send(resolved.body);

      if (isDatabaseConfigured()) {
        return reply.status(409).send({
          statusCode: 409,
          error: "Conflict",
          message:
            "Runtime overrides are written to the local tier; this deployment applies overrides from Postgres, which has no writer yet.",
        });
      }

      const body = request.body ?? ({} as RuntimeOverrideBody);
      const row = await agentGate.upsertLocalRuntimeOverride(
        {
          id: body.id,
          targetAgentId: resolved.agentId,
          overrideType: body.overrideType ?? "runtime_patch",
          instructionPatch: body.instructionPatch ?? null,
          permissionPatch: body.permissionPatch ?? null,
          createdBy: body.createdBy ?? "studio",
          expiresAt: body.expiresAt ?? null,
        },
        resolved.workspaceId,
      );
      globalBroker?.emit("workspace:sync", {});
      return reply.status(200).send(row);
    },
  );

  // DELETE /api/studio/agents/:id/runtime-overrides/:overrideId
  app.delete<{ Params: z.infer<typeof studioOverrideParamSchema> }>(
    "/api/studio/agents/:id/runtime-overrides/:overrideId",
    { schema: { params: studioOverrideParamSchema } },
    async (request, reply) => {
      const resolved = await resolveOverrideScope(request);
      if (!resolved.ok) return reply.status(resolved.status).send(resolved.body);

      const deleted = await agentGate.deleteLocalRuntimeOverride(
        resolved.agentId,
        request.params.overrideId,
        resolved.workspaceId,
      );
      if (!deleted) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: "Runtime override not found",
        });
      }
      globalBroker?.emit("workspace:sync", {});
      return reply.status(204).send();
    },
  );

  // POST /api/studio/inspect-prompt
  app.post<{
    Body: z.infer<typeof inspectPromptBodySchema>;
  }>(
    "/api/studio/inspect-prompt",
    {
      schema: { body: inspectPromptBodySchema },
      bodyLimit: 16_384,
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
    },
    async (request, reply) => {
      const { agentId, channelId = "general", userInput = "Hello, what is your current plan?", runtimeType = "agentic" } = request.body;
      const requestedWorkspaceId = workspaceIdFrom(request);

      const agent = await agentGate.getById(agentId, (request as any).db, requestedWorkspaceId);
      if (!agent) {
        return reply.status(404).send({ statusCode: 404, error: "Not Found", message: "Agent not found" });
      }

      const workspaceId = requestedWorkspaceId ?? agent.workspaceId;
      if (!workspaceId) {
        return reply.status(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "Workspace context is required for prompt inspection",
        });
      }

      let compiled;
      try {
        compiled = await contextPipeline.assemble({
          agent: agent as any,
          channelId,
          workspaceId,
          userInput,
          runtimeType,
          abortSignal: AbortSignal.timeout(15_000),
        });
      } catch (err: any) {
        if (err?.name === "TimeoutError" || err?.name === "AbortError") {
          return reply.status(503).send({ statusCode: 503, error: "Service Unavailable", message: "Prompt inspection timed out" });
        }
        throw err;
      }

      const totalChars = (compiled.systemPrompt?.length || 0) + (compiled.userInput?.length || 0);
      const tokenEstimate = Math.ceil(totalChars / 4);

      // Redact secrets from modelConfig and any leaked tokens (P0-2)
      const safeModelConfig = redactSecrets(compiled._modelConfig as unknown as Record<string, unknown>);
      return {
        agentName: agent.name,
        systemPrompt: compiled.systemPrompt,
        userPrompt: compiled.userInput,
        history: compiled.history,
        tools: compiled.tools,
        memoryPreviewBlock: compiled.memoryPreviewBlock,
        modelConfig: safeModelConfig,
        tokenEstimate,
      };
    }
  );
}
