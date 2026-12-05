import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { toolsGate, UNIVERSAL_TOOL_IDS } from "../Tools/tools-gate.js";
import { authGate } from "../shared/auth/auth-gate.js";
import { maybeSend304 } from "../shared/core/http-cache.js";
import { validatorCompiler } from "../shared/core/validation.js";

const listToolsQuerySchema = z.object({
  category: z.string().optional(),
  authLevel: z.coerce.number().int().min(0).max(3).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

const toolNameParamSchema = z.object({
  name: z.string().min(1),
});

const executeTestBodySchema = z.object({
  agentId: z.string().min(1).default("agent-l1"),
  toolName: z.string().min(1),
  args: z.record(z.string(), z.unknown()).default({}),
  channelId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
});

export async function toolRoutes(app: FastifyInstance) {
  if (!app.validatorCompiler) {
    app.setValidatorCompiler(validatorCompiler);
  }

  // Mirrors observability.ts: strict admin only when admin auth is configured,
  // so the loopback desktop app keeps working on tokenless setups.
  const adminPreHandler = process.env.WORKSPACE_ADMIN_TOKEN ? authGate.requireAdmin : undefined;

  // GET /api/tools — list omits parameters blobs (use GET /:name for full schema)
  app.get<{ Querystring: z.infer<typeof listToolsQuerySchema> }>(
    "/api/tools",
    { schema: { querystring: listToolsQuerySchema } },
    async (request, reply) => {
      const limit = request.query.limit;
      const tools = toolsGate.list({
        category: request.query.category,
        authLevel: request.query.authLevel,
      }).slice(0, limit);
      const body = tools.map(({ parameters: _omitted, ...t }) => ({
        id: t.id,
        name: t.name,
        displayName: t.displayName,
        description: t.description,
        category: t.category,
        sourceType: t.sourceType,
        dangerLevel: t.dangerLevel,
        authLevelRequired: t.authLevelRequired ?? 3,
        // Universal tools are injected for every agent; toolkit grants add
        // nothing for them. The whitelist UI reads this to lock their row.
        universal: UNIVERSAL_TOOL_IDS.includes(t.id),
      }));
      if (maybeSend304(request, reply, body)) return;
      return body;
    }
  );

  // GET /api/tools/:name
  app.get<{ Params: z.infer<typeof toolNameParamSchema> }>(
    "/api/tools/:name",
    { schema: { params: toolNameParamSchema } },
    async (request, reply) => {
      const tool = toolsGate.get(request.params.name);
      if (!tool) {
        return reply.status(404).send({ statusCode: 404, error: "Not Found", message: `Tool '${request.params.name}' not found` });
      }
      const body = {
        id: tool.id,
        name: tool.name,
        displayName: tool.displayName,
        description: tool.description,
        category: tool.category,
        sourceType: tool.sourceType,
        dangerLevel: tool.dangerLevel,
        authLevelRequired: tool.authLevelRequired ?? 3,
        universal: UNIVERSAL_TOOL_IDS.includes(tool.id),
        parameters: tool.parameters,
      };
      if (maybeSend304(request, reply, body)) return;
      return body;
    }
  );

  // POST /api/tools/execute-test
  app.post<{ Body: z.infer<typeof executeTestBodySchema> }>(
    "/api/tools/execute-test",
    {
      preHandler: adminPreHandler,
      schema: { body: executeTestBodySchema },
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
    },
    async (request, reply) => {
      const { agentId, toolName, args, channelId, workspaceId } = request.body;
      const callerWorkspaceId = typeof (request as any).workspaceId === "string" && (request as any).workspaceId.trim()
        ? (request as any).workspaceId.trim()
        : null;
      if (callerWorkspaceId && workspaceId && workspaceId !== callerWorkspaceId) {
        return reply.status(403).send({ statusCode: 403, error: "Forbidden", message: "workspaceId does not match caller workspace" });
      }
      const effectiveWorkspaceId = callerWorkspaceId || workspaceId || "default";
      const result = await toolsGate.execute(agentId, toolName, args, {
        workspaceId: effectiveWorkspaceId,
        channelId: channelId ?? "general",
      });
      return result;
    }
  );
}
