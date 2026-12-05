import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { toolsGate } from "../Tools/tools-gate.js";
import { globalBroker } from "../shared/sockets/register-socket-server.js";
import { encryptRecordValues } from "../shared/core/secret-box.js";
import { validatorCompiler } from "../shared/core/validation.js";

const mcpIdParamSchema = z.object({
  id: z.string().min(1),
});

const registerMcpServerSchema = z
  .object({
    id: z.string().min(1).refine((v) => !/[./\\]/.test(v), {
      message: "MCP server id must not contain path separators or dots",
    }),
    name: z.string().min(1),
    transport: z.enum(["stdio", "sse", "http"]),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    serverUrl: z.url().optional(),
    envVars: z.record(z.string(), z.string()).optional(),
    autoStart: z.boolean().optional(),
    defaultDangerLevel: z.enum(["safe", "moderate", "dangerous"]).optional(),
    requiredEnvVars: z.array(z.string()).optional(),
    protocolVersion: z.string().min(1).optional(),
    framing: z.enum(["newline", "content-length"]).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.transport === "stdio" && (!val.command || !val.command.trim())) {
      ctx.addIssue({
        code: "custom",
        path: ["command"],
        message: "stdio transport requires a non-empty command",
      });
    }
  });

export async function mcpRoutes(app: FastifyInstance) {
  if (!app.validatorCompiler) {
    app.setValidatorCompiler(validatorCompiler);
  }

  // GET /api/mcp/servers
  app.get("/api/mcp/servers", async () => {
    return toolsGate.listMcpStatuses();
  });

  // POST /api/mcp/servers
  app.post<{ Body: z.infer<typeof registerMcpServerSchema> }>(
    "/api/mcp/servers",
    { schema: { body: registerMcpServerSchema } },
    async (request, reply) => {
      try {
        await toolsGate.registerMcpServer({ ...request.body, envVars: encryptRecordValues(request.body.envVars) ?? undefined });
        globalBroker?.emit("workspace:sync", {});
        return reply.status(201).send({ success: true, server: toolsGate.getMcpStatus(request.body.id) });
      } catch (err: any) {
        return reply.status(400).send({ statusCode: 400, error: "Bad Request", message: err.message });
      }
    }
  );

  // POST /api/mcp/servers/:id/connect
  app.post<{ Params: z.infer<typeof mcpIdParamSchema> }>(
    "/api/mcp/servers/:id/connect",
    {
      schema: { params: mcpIdParamSchema },
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    },
    async (request, reply) => {
      if (!toolsGate.getMcpStatus(request.params.id)) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `MCP server '${request.params.id}' not found`,
        });
      }
      try {
        const status = await toolsGate.connectMcp(request.params.id);
        globalBroker?.emit("workspace:sync", {});
        return status;
      } catch (err: any) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/not found/i.test(msg)) {
          return reply.status(404).send({ statusCode: 404, error: "Not Found", message: msg });
        }
        return reply.status(500).send({ statusCode: 500, error: "Connection Failed", message: msg });
      }
    }
  );

  // POST /api/mcp/servers/:id/disconnect
  app.post<{ Params: z.infer<typeof mcpIdParamSchema> }>(
    "/api/mcp/servers/:id/disconnect",
    { schema: { params: mcpIdParamSchema } },
    async (request, reply) => {
      if (!toolsGate.getMcpStatus(request.params.id)) {
        return reply.status(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `MCP server '${request.params.id}' not found`,
        });
      }
      await toolsGate.disconnectMcp(request.params.id);
      globalBroker?.emit("workspace:sync", {});
      return reply.status(204).send();
    }
  );
}
