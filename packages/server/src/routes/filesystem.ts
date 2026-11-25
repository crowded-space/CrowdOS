import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { basename } from "node:path";
import { LocalFilesystem, isPathSafe, normalizePath } from "../Filesystem/filesystem-gate.js";
import { channelMountGate } from "../channel-mounts/channel-mount-gate.js";
import type { MountScope } from "../channel-mounts/channel-mount-gate.js";
import process from "node:process";

// ─── Root resolution ─────────────────────────────────────────────────
// The Repo panel and the agent file tools must answer "which directory" the
// same way, so both go through the ChannelMounts resolver. This route used to
// read the workspace row's `rootPath` directly (Zone A) while the tools read the
// mount (Zone B), so mounting a repository showed the panel one tree and gave
// the agents another. No cache here: a mount change must be visible on the very
// next request, and the resolver's own registry/realpath caches bound the cost.

async function resolveScope(workspaceId: string, channelId?: string): Promise<MountScope> {
  return channelMountGate.scope({ workspaceId, channelId: channelId ?? null });
}

function filesystemFor(rootPath: string, workspaceId: string, actorId?: string): LocalFilesystem {
  return new LocalFilesystem({
    workspaceId,
    workspaceRoot: rootPath,
    actorId: actorId || process.env.SYSTEM_ACTOR_ID || "system",
  });
}

function resolveWorkspaceScope(
  request: FastifyRequest,
  requestedWorkspaceId: string,
): { ok: true; workspaceId: string } | { ok: false } {
  const headerWorkspaceId =
    typeof (request as any).workspaceId === "string"
      ? (request as any).workspaceId.trim()
      : "";
  const requested = requestedWorkspaceId.trim();
  if (headerWorkspaceId) {
    if (requested && requested !== "default" && requested !== headerWorkspaceId) {
      return { ok: false };
    }
    return { ok: true, workspaceId: headerWorkspaceId };
  }
  return { ok: true, workspaceId: requested || "default" };
}

function isReservedMetadataPath(inputPath: string): boolean {
  const normalized = normalizePath(inputPath).toLowerCase();
  if (normalized === "workspace.json" || normalized === "api-keys.json") {
    return true;
  }
  return (
    normalized === ".crowdos" ||
    normalized.startsWith(".crowdos/") ||
    normalized === "vfs/.crowdos" ||
    normalized.startsWith("vfs/.crowdos/")
  );
}

function validateTargetPath(
  rawPath: string,
  opts: { allowRoot: boolean },
): { status: 400 | 403; error: string; message: string } | null {
  if (!isPathSafe(rawPath)) {
    if (rawPath.includes("\0")) {
      return { status: 400, error: "Bad Request", message: "Invalid path" };
    }
    if (normalizePath(rawPath).startsWith("..") || /\.\./.test(rawPath)) {
      return { status: 403, error: "Forbidden", message: "Path traversal blocked" };
    }
    return { status: 400, error: "Bad Request", message: "Unsafe path" };
  }
  if (isReservedMetadataPath(rawPath)) {
    return { status: 403, error: "Forbidden", message: "Access to reserved metadata path is forbidden" };
  }
  if (!opts.allowRoot && normalizePath(rawPath) === ".") {
    return { status: 400, error: "Bad Request", message: "Path is required" };
  }
  return null;
}

function sendFilesystemError(reply: FastifyReply, error: any) {
  const msg = typeof error?.message === "string" ? error.message : "";
  if (/path traversal blocked/i.test(msg)) {
    return reply.status(403).send({ error: "Forbidden", message: "Path traversal blocked" });
  }
  if (/unsafe path/i.test(msg) || /null byte/i.test(msg) || error?.code === "ERR_INVALID_ARG_VALUE") {
    return reply.status(400).send({ error: "Bad Request", message: "Invalid or unsafe path" });
  }
  if (error?.code === "ENOENT") {
    return reply.status(404).send({ error: "Not Found", message: "File or directory not found" });
  }
  if (error?.code === "EISDIR" || error?.code === "ENOTDIR") {
    return reply.status(400).send({ error: "Bad Request", message: "Invalid path target for operation" });
  }
  if (error?.code === "EACCES" || error?.code === "EPERM") {
    return reply.status(403).send({ error: "Forbidden", message: "Access denied" });
  }
  return reply.status(500).send({ error: "Internal Server Error", message: "Filesystem operation failed" });
}

// `root` selects WHICH of the two roots the caller wants. `effective` is the
// mounted repository when there is one (Zone B), otherwise the workspace's own
// sandbox (Zone A) — the same answer the agent file tools get. `workspace-local`
// pins Zone A on purpose, so the panel can show the workspace sandbox as its own
// labelled root next to a mounted repository instead of hiding it. Both roots are
// jailed by the same LocalFilesystem path guard; this is a selector, not a bypass.
const mountRootSchema = z.enum(["effective", "workspace-local"]).default("effective");

const pathQuerySchema = z.object({
  path: z.string().default("/"),
  workspaceId: z.string().default("default"),
  channelId: z.string().optional(),
  root: mountRootSchema,
});

const writeBodySchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  workspaceId: z.string().default("default"),
  channelId: z.string().optional(),
  root: mountRootSchema,
});

type mountRoot = z.infer<typeof mountRootSchema>;

/**
 * Re-point a scope at the root the caller asked for. For `effective` this is the
 * scope as-is; for `workspace-local` the panel gets Zone A described in its own
 * terms (`zone`/`source`/`displayName`) so it can label the section honestly
 * instead of inheriting the mounted repo's identity.
 */
function scopeForRoot(scope: MountScope, root: mountRoot): MountScope {
  if (root === "effective") return scope;
  return {
    ...scope,
    path: scope.workspaceRoot,
    zone: "workspace-local",
    source: "workspace-local",
    reason: null,
    displayName: basename(scope.workspaceRoot) || scope.workspaceRoot,
  };
}

export async function filesystemRoutes(app: FastifyInstance) {
  // Initialization of all workspaces is handled in server bootstrap (index.ts)

  // GET /api/workspace/mount - Which root the panel is showing, and why.
  // Distinct from `/api/channels/:id/mount` (which reports the raw mount chain):
  // this answers "what will the tree below me actually list".
  app.get<{ Querystring: z.infer<typeof pathQuerySchema> }>(
    "/api/workspace/mount",
    { schema: { querystring: pathQuerySchema } },
    async (request, reply) => {
      const ws = resolveWorkspaceScope(request, request.query.workspaceId);
      if (!ws.ok) {
        return reply.status(403).send({ error: "Forbidden", message: "Workspace mismatch" });
      }
      try {
        return await resolveScope(ws.workspaceId, request.query.channelId);
      } catch {
        return reply.status(500).send({ error: "Internal Server Error", message: "Failed to resolve workspace mount" });
      }
    }
  );

  // GET /api/workspace/files - List directory contents
  app.get<{ Querystring: z.infer<typeof pathQuerySchema> }>(
    "/api/workspace/files",
    { schema: { querystring: pathQuerySchema } },
    async (request, reply) => {
      const ws = resolveWorkspaceScope(request, request.query.workspaceId);
      if (!ws.ok) {
        return reply.status(403).send({ error: "Forbidden", message: "Workspace mismatch" });
      }
      const pathIssue = validateTargetPath(request.query.path, { allowRoot: true });
      if (pathIssue) {
        return reply.status(pathIssue.status).send({ error: pathIssue.error, message: pathIssue.message });
      }

      const actorId = (request.headers["x-user-id"] as string) || (request.headers["x-actor-id"] as string);

      try {
        const scope = await resolveScope(ws.workspaceId, request.query.channelId);
        const target = scopeForRoot(scope, request.query.root);
        const filesystem = filesystemFor(target.path, ws.workspaceId, actorId);
        const nodes = await filesystem.list(request.query.path);
        // Root listings carry the scope so the panel header can name the real
        // folder and say where it came from. Nested listings stay a bare array.
        if (request.query.path === "/" || request.query.path === "." || request.query.path === "") {
          return { ...target, root: request.query.root, nodes };
        }
        return nodes;
      } catch (error: any) {
        if (error?.code === "ENOENT" && (request.query.path === "/" || request.query.path === "." || request.query.path === "")) {
          // An empty array here reads as "empty repository" in the panel, which
          // is the one thing it must never claim. Report the missing root and
          // let the caller render the honest state.
          const scope = await resolveScope(ws.workspaceId, request.query.channelId).catch(() => null);
          const rootPath = scope ? scopeForRoot(scope, request.query.root).path : null;
          return reply.status(404).send({
            error: "Not Found",
            message: "Root does not exist",
            root: request.query.root,
            path: rootPath,
          });
        }
        return sendFilesystemError(reply, error);
      }
    }
  );

  // GET /api/workspace/files/content - Read file content
  app.get<{ Querystring: z.infer<typeof pathQuerySchema> }>(
    "/api/workspace/files/content",
    { schema: { querystring: pathQuerySchema } },
    async (request, reply) => {
      const ws = resolveWorkspaceScope(request, request.query.workspaceId);
      if (!ws.ok) {
        return reply.status(403).send({ error: "Forbidden", message: "Workspace mismatch" });
      }
      if (!request.query.path || request.query.path === "/") {
        return reply.status(400).send({ error: "Bad Request", message: "Path is required" });
      }
      const pathIssue = validateTargetPath(request.query.path, { allowRoot: false });
      if (pathIssue) {
        return reply.status(pathIssue.status).send({ error: pathIssue.error, message: pathIssue.message });
      }

      const actorId = (request.headers["x-user-id"] as string) || (request.headers["x-actor-id"] as string);

      try {
        const scope = await resolveScope(ws.workspaceId, request.query.channelId);
        const filesystem = filesystemFor(scopeForRoot(scope, request.query.root).path, ws.workspaceId, actorId);
        const content = await filesystem.read(request.query.path);
        return { content };
      } catch (error: any) {
        return sendFilesystemError(reply, error);
      }
    }
  );

  // POST /api/workspace/files/content - Write file content
  app.post<{ Body: z.infer<typeof writeBodySchema> }>(
    "/api/workspace/files/content",
    { schema: { body: writeBodySchema } },
    async (request, reply) => {
      const ws = resolveWorkspaceScope(request, request.body.workspaceId);
      if (!ws.ok) {
        return reply.status(403).send({ error: "Forbidden", message: "Workspace mismatch" });
      }
      const pathIssue = validateTargetPath(request.body.path, { allowRoot: false });
      if (pathIssue) {
        return reply.status(pathIssue.status).send({ error: pathIssue.error, message: pathIssue.message });
      }

      const actorId = (request.headers["x-user-id"] as string) || (request.headers["x-actor-id"] as string);

      try {
        const scope = await resolveScope(ws.workspaceId, request.body.channelId);
        const filesystem = filesystemFor(scopeForRoot(scope, request.body.root).path, ws.workspaceId, actorId);
        await filesystem.write(request.body.path, request.body.content);
        return { success: true };
      } catch (error: any) {
        return sendFilesystemError(reply, error);
      }
    }
  );

  // DELETE /api/workspace/files - Delete file or directory
  app.delete<{ Querystring: z.infer<typeof pathQuerySchema> }>(
    "/api/workspace/files",
    { schema: { querystring: pathQuerySchema } },
    async (request, reply) => {
      const ws = resolveWorkspaceScope(request, request.query.workspaceId);
      if (!ws.ok) {
        return reply.status(403).send({ error: "Forbidden", message: "Workspace mismatch" });
      }
      if (!request.query.path || request.query.path === "/") {
        return reply.status(400).send({ error: "Bad Request", message: "Path is required" });
      }
      const pathIssue = validateTargetPath(request.query.path, { allowRoot: false });
      if (pathIssue) {
        return reply.status(pathIssue.status).send({ error: pathIssue.error, message: pathIssue.message });
      }

      const actorId = (request.headers["x-user-id"] as string) || (request.headers["x-actor-id"] as string);

      try {
        const scope = await resolveScope(ws.workspaceId, request.query.channelId);
        const filesystem = filesystemFor(scopeForRoot(scope, request.query.root).path, ws.workspaceId, actorId);
        await filesystem.delete(request.query.path);
        return { success: true };
      } catch (error: any) {
        return sendFilesystemError(reply, error);
      }
    }
  );
}
