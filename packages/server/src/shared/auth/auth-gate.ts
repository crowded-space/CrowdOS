import type { FastifyRequest, FastifyReply } from "fastify";

import {
  verifyKey,
  createApiKey,
  revokeKey,
  seedBootstrapAdminKey,
  generateApiKey,
  hashApiKey,
  verifyHashMatch,
  isPortalDiscoveryPath,
  API_KEY_PREFIX,
} from "./api-key-service.js";
import { isLoopbackPeer, isDirectLoopbackPeer } from "../core/loopback.js";
import type { ApiKeyRecord, ApiKeyRole } from "./api-key-service.js";

export {
  verifyKey,
  createApiKey,
  revokeKey,
  seedBootstrapAdminKey,
  generateApiKey,
  hashApiKey,
  verifyHashMatch,
  isPortalDiscoveryPath,
  isDirectLoopbackPeer,
  API_KEY_PREFIX,
};
export type { ApiKeyRecord, ApiKeyRole };

/**
 * SEC-1 authentication gate — strict-only (default-deny API-key auth).
 */
const ROLE_RANK: Record<ApiKeyRole, number> = { viewer: 1, operator: 2, admin: 3 };
const AUTH_BRUTE_FORCE_MAX = 15;
const AUTH_BRUTE_FORCE_WINDOW_MS = 60_000;
const AUTH_BRUTE_FORCE_MAP_CAP = 10_000;
const IDENTITY_CHECKED_SYM = Symbol("crowdos.identityChecked");

const authFailures = new Map<string, { count: number; resetAt: number }>();

const ADMIN_MUTATION_PREFIXES = [
  "/api/workspaces",
  "/api/workspace/database",
  "/api/mcp",
  "/api/tools/execute-test",
  "/api/safety",
  "/api/approvals/grants",
] as const;

declare module "fastify" {
  interface FastifyRequest {
    identity?: ApiKeyRecord;
  }
}

export function isStrictAuth(): boolean {
  return true;
}

function isExemptPath(url: string): boolean {
  const path = url.split("?")[0];
  return path === "/health" || path === "/api/health";
}

function matchesPathPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * SEC-02 centralized role requirement for verified API-key callers.
 * Reads require `viewer`+ (except `/metrics` → `admin`); mutations require
 * `operator`+ (except privileged admin surfaces).
 */
export function requiredRoleForRequest(method: string, path: string): ApiKeyRole {
  const upper = method.toUpperCase();
  if (upper === "GET" || upper === "HEAD" || upper === "OPTIONS") {
    return matchesPathPrefix(path, "/metrics") || matchesPathPrefix(path, "/api/metrics")
      ? "admin"
      : "viewer";
  }
  if (ADMIN_MUTATION_PREFIXES.some((prefix) => matchesPathPrefix(path, prefix))) {
    return "admin";
  }
  return "operator";
}

function clientIpOf(request: FastifyRequest): string {
  return String(request.ip || request.socket?.remoteAddress || "unknown").trim() || "unknown";
}

function getAuthLockoutRetryMs(ip: string, now = Date.now()): number | null {
  const entry = authFailures.get(ip);
  if (!entry) return null;
  if (now >= entry.resetAt) {
    authFailures.delete(ip);
    return null;
  }
  if (entry.count >= AUTH_BRUTE_FORCE_MAX) {
    return Math.max(1, entry.resetAt - now);
  }
  return null;
}

function recordAuthFailure(ip: string, now = Date.now()): void {
  if (authFailures.size >= AUTH_BRUTE_FORCE_MAP_CAP && !authFailures.has(ip)) {
    for (const [k, v] of authFailures) {
      if (now >= v.resetAt) authFailures.delete(k);
    }
    if (authFailures.size >= AUTH_BRUTE_FORCE_MAP_CAP) {
      const oldestKey = authFailures.keys().next().value;
      if (oldestKey !== undefined) authFailures.delete(oldestKey);
    }
  }
  const existing = authFailures.get(ip);
  if (!existing || now >= existing.resetAt) {
    authFailures.set(ip, { count: 1, resetAt: now + AUTH_BRUTE_FORCE_WINDOW_MS });
    return;
  }
  existing.count += 1;
}

/** Reset the per-IP failed-auth brute-force window (tests only). */
export function resetAuthBruteForceForTests(): void {
  authFailures.clear();
}

function extractApiKey(request: FastifyRequest): string {
  const authHeader = (request.headers["authorization"] as string) || "";
  if (authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }
  const headerKey = (request.headers["x-api-key"] as string) || "";
  // B5: query-key channel dropped. ?api_key leaks keys into server logs,
  // browser history, and referers. Bearer / x-api-key headers only.
  return headerKey.trim();
}

async function sendUnauthorized(reply: FastifyReply): Promise<void> {
  await reply.status(401).send({
    statusCode: 401,
    error: "Unauthorized",
    message: "Missing or invalid API key.",
  });
}

async function sendForbidden(reply: FastifyReply, minimum: ApiKeyRole): Promise<void> {
  await reply.status(403).send({
    statusCode: 403,
    error: "Forbidden",
    message: `Requires ${minimum} role.`,
  });
}

async function sendRateLimited(reply: FastifyReply, retryAfterMs: number): Promise<void> {
  if (typeof (reply as any).header === "function") {
    reply.header("retry-after", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
  }
  await reply.status(429).send({
    statusCode: 429,
    error: "rate_limited",
    message: "Too many failed authentication attempts. Try again later.",
    retryAfterMs,
  });
}

async function requireAuthStrict(request: FastifyRequest, reply: FastifyReply) {
  if (request.method === "OPTIONS") return;
  if (isExemptPath(request.url)) return;

  const key = extractApiKey(request);
  if (!key) {
    await sendUnauthorized(reply);
    return;
  }

  let record: ApiKeyRecord | null = null;
  try {
    record = await verifyKey(key);
  } catch {
    record = null;
  }
  if (!record) {
    await sendUnauthorized(reply);
    return;
  }

  // Identity resolved server-side from the key row; client identity headers are not trusted.
  request.identity = record;
  (request as any).userId = `apikey:${record.id}`;
  (request as any).workspaceId = (request as any).workspaceId || "default";
}

export async function requireAuth(request: FastifyRequest, reply: FastifyReply) {
  return requireAuthStrict(request, reply);
}

/**
 * Soft identity resolver for `onRequest` before `@fastify/rate-limit`:
 * populates `request.identity` when a valid API key is presented so rate-limit
 * bucketing keys on `request.identity.id`, without rejecting or mutating response
 * status so the rate limiter always executes first.
 */
export async function resolveIdentitySoft(request: FastifyRequest): Promise<void> {
  if (request.method === "OPTIONS") return;
  const path = String(request.url || "").split("?")[0];
  if (isExemptPath(request.url)) return;
  if (isPortalDiscoveryPath(request.method, path)) return;

  const ip = clientIpOf(request);
  if (getAuthLockoutRetryMs(ip) !== null) return;

  const key = extractApiKey(request);
  if (!key) return;

  let record: ApiKeyRecord | null = null;
  try {
    record = await verifyKey(key);
  } catch {
    record = null;
  }
  (request as unknown as Record<symbol, boolean>)[IDENTITY_CHECKED_SYM] = true;
  if (!record) return;

  request.identity = record;
  (request as any).userId = `apikey:${record.id}`;
  (request as any).workspaceId = (request as any).workspaceId || "default";
}

/**
 * Mounted default-deny gate (CrowdOS §19).
 *
 * Layered trust, most-specific first:
 *   1. Liveness probes and the pre-key portal/discovery surface are exempt.
 *   2. Per-IP failed-credential lockout (15 401s / 60_000ms -> 429 rate_limited).
 *   3. A presented API key is verified; success resolves identity server-side
 *      and enforces centralized role-based access control (SEC-02).
 *   4. No key + DIRECT LOOPBACK peer (no non-loopback proxy headers) is
 *      trusted — mirroring socket handshake trust.
 *   5. Everything else is denied with the strict 401 shape.
 *
 * Identity is only ever derived from a verified key or from the direct peer
 * address — client-declared identity headers are never trusted.
 */
export async function requireAuthMounted(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (request.method === "OPTIONS") return;
  const path = String(request.url || "").split("?")[0];
  if (isExemptPath(request.url)) return;
  if (isPortalDiscoveryPath(request.method, path)) return;

  const ip = clientIpOf(request);
  const lockoutRetryMs = getAuthLockoutRetryMs(ip);
  if (lockoutRetryMs !== null) {
    await sendRateLimited(reply, lockoutRetryMs);
    return;
  }

  let record: ApiKeyRecord | null = request.identity ?? null;
  const alreadyChecked = Boolean((request as unknown as Record<symbol, boolean>)[IDENTITY_CHECKED_SYM]);
  const key = extractApiKey(request);

  if (!record && key) {
    if (!alreadyChecked) {
      try {
        record = await verifyKey(key);
      } catch {
        record = null;
      }
    }
    if (!record) {
      // A wrong key on a loopback peer still fails: an explicitly presented
      // credential is authoritative, so a bad key cannot be laundered by address.
      recordAuthFailure(ip);
      await sendUnauthorized(reply);
      return;
    }
    request.identity = record;
    (request as any).userId = `apikey:${record.id}`;
    (request as any).workspaceId = (request as any).workspaceId || "default";
  }

  if (record) {
    authFailures.delete(ip);
    const required = requiredRoleForRequest(request.method, path);
    if (ROLE_RANK[record.role] < ROLE_RANK[required]) {
      await sendForbidden(reply, required);
      return;
    }
    return;
  }

  if (isDirectLoopbackPeer(request.ip, request.headers)) {
    (request as any).userId = "loopback-user";
    (request as any).workspaceId = (request as any).workspaceId || "default";
    return;
  }

  recordAuthFailure(ip);
  await sendUnauthorized(reply);
}

/**
 * Role gate usable as a Fastify preHandler. Hierarchy: viewer < operator < admin.
 */
export function requireRole(minimum: ApiKeyRole) {
  const minimumRank = ROLE_RANK[minimum];
  return async function roleGuard(request: FastifyRequest, reply: FastifyReply) {
    await requireAuth(request, reply);
    if (reply.sent) return;
    const role = request.identity?.role;
    if (!role || ROLE_RANK[role] < minimumRank) {
      await reply.status(403).send({
        statusCode: 403,
        error: "Forbidden",
        message: `Requires ${minimum} role.`,
      });
    }
  };
}

/**
 * Admin gate. Strict-only: requires an api_keys row with role='admin'.
 */
export async function requireAdmin(request: FastifyRequest, reply: FastifyReply) {
  await requireAuth(request, reply);
  if (reply.sent) return;
  const role = request.identity?.role;
  if (role !== "admin") {
    await reply.status(403).send({ statusCode: 403, error: "Forbidden", message: "Admin privileges required." });
  }
}

export const authGate = {
  requireAuth,
  /** Global gate (default-deny + direct loopback trust + portal exemptions + RBAC). */
  requireAuthMounted,
  /** Soft onRequest identity resolver for rate-limit key bucketing. */
  resolveIdentitySoft,
  requiredRoleForRequest,
  requireAdmin,
  requireRole,
  isStrictAuth,
  isPortalDiscoveryPath,
  isLoopbackPeer,
  isDirectLoopbackPeer,
  resetAuthBruteForceForTests,
  verifyKey,
  createApiKey,
  revokeKey,
  seedBootstrapAdminKey,
};
