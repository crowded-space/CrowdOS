// PG-only surfaces degrade honestly in local tier (list-GETs -> empty shapes; others -> 501).
// One prefix table; threads/search/safety/studio stay untouched.

import type { FastifyInstance, FastifyRequest } from "fastify";
import { tierContextFor } from "../../Workspace/workspace-gate.js";
import { resolveTier } from "../config/database.js";

const CONNECT_DB_SUGGESTION =
  "Connect a database to this workspace (Workspace Overview → Database) to enable provider modules, skills, budgets, and semantic memory. Chat, channels, and files keep working locally.";

function emptyShape(path: string): { empty: true; body: unknown } | null {
  if (path === "/api/providers/generation") return { empty: true, body: [] };
  if (path === "/api/skills") return { empty: true, body: [] };
  return null;
}

// /api/modules left the guard: module catalogs now have a local file tier
// (module-local-store), so reads and writes serve local truth like agents.
const GUARDED_PREFIXES = [
  "/api/skills",
  "/api/providers",
  "/api/workspace/settings",
  "/api/workspace/budget",
];

/** True when the request targets a PG-only surface. */
export function isPgOnlyPath(path: string): boolean {
  const clean = path.split("?")[0];
  return GUARDED_PREFIXES.some((p) => clean === p || clean.startsWith(`${p}/`));
}

/** 503 payload shared by the guard and resolveRequestDb. */
export function localModeDegraded(what: string): { statusCode: number; error: string; code: string; message: string; suggestion: string } {
  return {
    statusCode: 503,
    error: "Service Unavailable",
    code: "LOCAL_MODE_DEGRADED",
    message: `${what} requires a database connection; this workspace is running on local files.`,
    suggestion: CONNECT_DB_SUGGESTION,
  };
}

/** 501 payload for DB-only mutations in local mode. */
export function localModeNotImplemented(what: string): { statusCode: 501; error: string; code: string; message: string; suggestion: string } {
  return {
    statusCode: 501,
    error: "Not Implemented",
    code: "LOCAL_MODE_DEGRADED",
    message: `${what} requires a database connection; this workspace is running on local files.`,
    suggestion: CONNECT_DB_SUGGESTION,
  };
}

/**
 * Hook handler: PG-only surfaces degrade honestly in local tier.
 * Must run AFTER auth/PIN gates so unauthenticated callers never bypass 401.
 */
export async function localModeGuardHook(
  request: FastifyRequest & { workspaceId?: string },
  reply: any,
): Promise<void> {
  const url = String((request as any).url || "").split("?")[0];
  if (!isPgOnlyPath(url)) return;
  const wsIdHeader = request.headers["x-workspace-id"];
  const headerWsId = Array.isArray(wsIdHeader) ? wsIdHeader[0] : wsIdHeader;
  const workspaceId =
    (request as any).workspaceId || (typeof headerWsId === "string" && headerWsId.trim()) || null;
  const ctx = await tierContextFor(workspaceId).catch(() => null);
  const { tier } = resolveTier(ctx ?? {});
  if (tier !== "local" || reply.sent) return;
  if (request.method === "GET") {
    const shape = emptyShape(url);
    if (shape) {
      reply.header("x-local-mode", "degraded-empty");
      await reply.send(shape.body);
      return;
    }
  }
  await reply.status(501).send(localModeNotImplemented(`${request.method} ${url}`));
}

export async function registerLocalModeGuard(app: FastifyInstance): Promise<void> {
  app.addHook("preParsing", async (request: FastifyRequest & { workspaceId?: string }, reply: any) => {
    await localModeGuardHook(request, reply);
  });
}
