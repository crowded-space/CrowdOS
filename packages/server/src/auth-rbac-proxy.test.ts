import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { env } from "./shared/config/env.js";
import { setLocalStoreDirForTests } from "./shared/core/local-file.js";

const prevDatabaseUrl = env.DATABASE_URL;
(env as any).DATABASE_URL = undefined;

const prevWorkspaceDir = process.env.WORKSPACE_DIR;
const prevRegistryFile = process.env.CROWDOS_WORKSPACE_REGISTRY_FILE;
const prevLocalPin = process.env.LOCAL_PIN;
const prevDesktopMode = process.env.DESKTOP_MODE;

let tempDir = "";
let app: any;
let stop: (() => Promise<void>) | undefined;
let viewerKey = "";
let operatorKey = "";
let adminKey = "";

const REMOTE_IP = "203.0.113.45";

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "crowdos-sec-rbac-"));
  process.env.WORKSPACE_DIR = tempDir;
  process.env.CROWDOS_WORKSPACE_REGISTRY_FILE = join(tempDir, "workspaces.json");
  delete process.env.LOCAL_PIN;
  delete process.env.DESKTOP_MODE;
  setLocalStoreDirForTests(tempDir);

  const { authGate } = await import("./shared/auth/auth-gate.js");
  viewerKey = (await authGate.createApiKey({ label: "rbac-viewer", role: "viewer" })).key;
  operatorKey = (await authGate.createApiKey({ label: "rbac-operator", role: "operator" })).key;
  adminKey = (await authGate.createApiKey({ label: "rbac-admin", role: "admin" })).key;

  const { buildServer } = await import("./create-app.js");
  const built = await buildServer({ skipTimers: true, skipListen: true });
  app = built.app;
  stop = built.stop;
}, 60_000);

afterAll(async () => {
  await stop?.();
  setLocalStoreDirForTests(null);
  if (prevWorkspaceDir === undefined) delete process.env.WORKSPACE_DIR;
  else process.env.WORKSPACE_DIR = prevWorkspaceDir;
  if (prevRegistryFile === undefined) delete process.env.CROWDOS_WORKSPACE_REGISTRY_FILE;
  else process.env.CROWDOS_WORKSPACE_REGISTRY_FILE = prevRegistryFile;
  if (prevLocalPin === undefined) delete process.env.LOCAL_PIN;
  else process.env.LOCAL_PIN = prevLocalPin;
  if (prevDesktopMode === undefined) delete process.env.DESKTOP_MODE;
  else process.env.DESKTOP_MODE = prevDesktopMode;
  (env as any).DATABASE_URL = prevDatabaseUrl;
  rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(async () => {
  const { resetAuthBruteForceForTests } = await import("./shared/auth/auth-gate.js");
  const { resetPinBruteForceForTests, invalidatePinCache, setWorkspacePinResolver } = await import(
    "./shared/auth/pin-gate.js"
  );
  resetAuthBruteForceForTests();
  resetPinBruteForceForTests();
  invalidatePinCache();
  setWorkspacePinResolver(null);
  delete process.env.LOCAL_PIN;
  delete process.env.DESKTOP_MODE;
});

afterEach(async () => {
  const { resetAuthBruteForceForTests } = await import("./shared/auth/auth-gate.js");
  const { resetPinBruteForceForTests, invalidatePinCache, setWorkspacePinResolver } = await import(
    "./shared/auth/pin-gate.js"
  );
  resetAuthBruteForceForTests();
  resetPinBruteForceForTests();
  invalidatePinCache();
  setWorkspacePinResolver(null);
  delete process.env.LOCAL_PIN;
  delete process.env.DESKTOP_MODE;
});

describe("SEC-01 · proxy-aware loopback trust", () => {
  it("rejects non-loopback X-Forwarded-For, Forwarded, and proxy-hop headers in predicates", async () => {
    const { isDirectLoopbackPeer, isLoopbackPeer } = await import("./shared/core/loopback.js");
    const { isDirectLoopbackSocket } = await import("./shared/sockets/socket-auth.js");

    expect(isLoopbackPeer("127.0.0.1")).toBe(true);
    expect(isDirectLoopbackPeer("127.0.0.1", {})).toBe(true);
    expect(isDirectLoopbackPeer("127.0.0.1", { "x-forwarded-for": "127.0.0.1" })).toBe(true);
    expect(isDirectLoopbackPeer("127.0.0.1", { "x-forwarded-for": "203.0.113.7" })).toBe(false);
    expect(isDirectLoopbackPeer("127.0.0.1", { "x-forwarded-for": "203.0.113.7, 127.0.0.1" })).toBe(false);
    expect(isDirectLoopbackPeer("127.0.0.1", { forwarded: "for=203.0.113.7;proto=http" })).toBe(false);
    expect(isDirectLoopbackPeer("127.0.0.1", { forwarded: 'for="[::1]:22077"' })).toBe(true);
    expect(isDirectLoopbackPeer("127.0.0.1", { via: "1.1 caddy" })).toBe(false);
    expect(isDirectLoopbackPeer("127.0.0.1", { "x-real-ip": "203.0.113.7" })).toBe(false);
    expect(isDirectLoopbackPeer("203.0.113.7", { "x-forwarded-for": "127.0.0.1" })).toBe(false);

    expect(isDirectLoopbackSocket({ address: "127.0.0.1", headers: {} })).toBe(true);
    expect(isDirectLoopbackSocket({ address: "127.0.0.1", headers: { "x-forwarded-for": "203.0.113.7" } })).toBe(false);
  });

  it("denies keyless requests arriving from loopback with non-loopback X-Forwarded-For or Forwarded", async () => {
    const xff = await app.inject({
      method: "GET",
      url: "/api/agents",
      remoteAddress: "127.0.0.1",
      headers: { "x-forwarded-for": "203.0.113.7" },
    });
    expect(xff.statusCode).toBe(401);

    const fwd = await app.inject({
      method: "GET",
      url: "/api/agents",
      remoteAddress: "127.0.0.1",
      headers: { forwarded: "for=203.0.113.7" },
    });
    expect(fwd.statusCode).toBe(401);

    const via = await app.inject({
      method: "GET",
      url: "/api/agents",
      remoteAddress: "127.0.0.1",
      headers: { via: "1.1 proxy" },
    });
    expect(via.statusCode).toBe(401);

    const direct = await app.inject({
      method: "GET",
      url: "/api/agents",
      remoteAddress: "127.0.0.1",
    });
    expect(direct.statusCode).not.toBe(401);
  });
});

describe("SEC-04 · /api/workspaces/database/test exemption closed", () => {
  it("requires auth for remote POST /api/workspaces/database/test while keeping portal reads open", async () => {
    const probeRemote = await app.inject({
      method: "POST",
      url: "/api/workspaces/database/test",
      remoteAddress: REMOTE_IP,
      payload: { databaseUrl: "postgresql://127.0.0.1:5432/test" },
    });
    expect(probeRemote.statusCode).toBe(401);

    const probeLoopback = await app.inject({
      method: "POST",
      url: "/api/workspaces/database/test",
      remoteAddress: "127.0.0.1",
      payload: { databaseUrl: "postgresql://127.0.0.1:5432/test" },
    });
    expect(probeLoopback.statusCode).not.toBe(401);

    const list = await app.inject({ method: "GET", url: "/api/workspaces", remoteAddress: REMOTE_IP });
    expect(list.statusCode).not.toBe(401);
  });
});

describe("SEC-02 · centralized RBAC on verified API keys", () => {
  it("allows viewer on GET /api/agents, blocks viewer on /metrics and mutations", async () => {
    const read = await app.inject({
      method: "GET",
      url: "/api/agents",
      remoteAddress: REMOTE_IP,
      headers: { "x-api-key": viewerKey },
    });
    expect(read.statusCode).not.toBe(401);
    expect(read.statusCode).not.toBe(403);

    const metrics = await app.inject({
      method: "GET",
      url: "/metrics",
      remoteAddress: REMOTE_IP,
      headers: { "x-api-key": viewerKey },
    });
    expect(metrics.statusCode).toBe(403);
    expect(metrics.json()).toEqual({
      statusCode: 403,
      error: "Forbidden",
      message: "Requires admin role.",
    });

    const write = await app.inject({
      method: "POST",
      url: "/api/agents",
      remoteAddress: REMOTE_IP,
      headers: { "x-api-key": viewerKey },
      payload: {},
    });
    expect(write.statusCode).toBe(403);
    expect(write.json()).toEqual({
      statusCode: 403,
      error: "Forbidden",
      message: "Requires operator role.",
    });
  });

  it("allows operator on standard mutations, blocks operator on admin-only surfaces", async () => {
    const standardWrite = await app.inject({
      method: "POST",
      url: "/api/agents",
      remoteAddress: REMOTE_IP,
      headers: { "x-api-key": operatorKey },
      payload: {},
    });
    expect(standardWrite.statusCode).not.toBe(401);
    expect(standardWrite.statusCode).not.toBe(403);

    const adminSurfaces = [
      { method: "GET", url: "/metrics" },
      { method: "POST", url: "/api/workspaces" },
      { method: "POST", url: "/api/workspaces/database/test" },
      { method: "POST", url: "/api/workspace/database" },
      { method: "POST", url: "/api/mcp" },
      { method: "POST", url: "/api/tools/execute-test" },
      { method: "POST", url: "/api/safety" },
      { method: "POST", url: "/api/approvals/grants" },
    ];
    for (const target of adminSurfaces) {
      const res = await app.inject({
        method: target.method,
        url: target.url,
        remoteAddress: REMOTE_IP,
        headers: { "x-api-key": operatorKey },
        payload: target.method === "GET" ? undefined : {},
      });
      expect(res.statusCode, `${target.method} ${target.url}`).toBe(403);
      expect(res.json()).toEqual({
        statusCode: 403,
        error: "Forbidden",
        message: "Requires admin role.",
      });
    }
  });

  it("permits admin across /metrics and admin mutations", async () => {
    const metrics = await app.inject({
      method: "GET",
      url: "/metrics",
      remoteAddress: REMOTE_IP,
      headers: { "x-api-key": adminKey },
    });
    expect(metrics.statusCode).not.toBe(401);
    expect(metrics.statusCode).not.toBe(403);

    const wsCreate = await app.inject({
      method: "POST",
      url: "/api/workspaces",
      remoteAddress: REMOTE_IP,
      headers: { "x-api-key": adminKey },
      payload: {},
    });
    expect(wsCreate.statusCode).not.toBe(401);
    expect(wsCreate.statusCode).not.toBe(403);
  });
});

describe("SEC-03 / SEC-11 · rate-limit order, brute-force guards, timing-safe PIN & socket helper", () => {
  it("decrements x-ratelimit-remaining on 401 responses while preserving key bucketing", async () => {
    const ip = "198.51.100.42";
    const first = await app.inject({ method: "GET", url: "/api/agents", remoteAddress: ip });
    const second = await app.inject({ method: "GET", url: "/api/agents", remoteAddress: ip });
    expect(first.statusCode).toBe(401);
    expect(second.statusCode).toBe(401);
    const rem1 = Number(first.headers["x-ratelimit-remaining"]);
    const rem2 = Number(second.headers["x-ratelimit-remaining"]);
    expect(Number.isFinite(rem1)).toBe(true);
    expect(rem2).toBe(rem1 - 1);

    // Distinct API keys on the same IP maintain independent rate-limit buckets.
    const { authGate } = await import("./shared/auth/auth-gate.js");
    const bucketKeyA = (await authGate.createApiKey({ label: "bucket-a", role: "viewer" })).key;
    const bucketKeyB = (await authGate.createApiKey({ label: "bucket-b", role: "viewer" })).key;
    const kA1 = await app.inject({
      method: "GET",
      url: "/api/agents",
      remoteAddress: ip,
      headers: { "x-api-key": bucketKeyA },
    });
    const kA2 = await app.inject({
      method: "GET",
      url: "/api/agents",
      remoteAddress: ip,
      headers: { "x-api-key": bucketKeyA },
    });
    const kB1 = await app.inject({
      method: "GET",
      url: "/api/agents",
      remoteAddress: ip,
      headers: { "x-api-key": bucketKeyB },
    });
    expect(Number(kA2.headers["x-ratelimit-remaining"])).toBe(
      Number(kA1.headers["x-ratelimit-remaining"]) - 1,
    );
    expect(Number(kB1.headers["x-ratelimit-remaining"])).toBe(
      Number(kA1.headers["x-ratelimit-remaining"]),
    );
  });

  it("locks out after 15 failed auth attempts with 429 rate_limited", async () => {
    const ip = "198.51.100.77";
    for (let i = 0; i < 15; i++) {
      const res = await app.inject({
        method: "GET",
        url: "/api/agents",
        remoteAddress: ip,
        headers: { "x-api-key": "crowd_bad-key" },
      });
      expect(res.statusCode, `attempt ${i + 1}`).toBe(401);
    }

    const locked = await app.inject({
      method: "GET",
      url: "/api/agents",
      remoteAddress: ip,
      headers: { "x-api-key": "crowd_bad-key" },
    });
    expect(locked.statusCode).toBe(429);
    expect(locked.headers["retry-after"]).toBeDefined();
    expect(locked.json()).toMatchObject({ statusCode: 429, error: "rate_limited" });

    const { resetAuthBruteForceForTests } = await import("./shared/auth/auth-gate.js");
    resetAuthBruteForceForTests();
    const afterReset = await app.inject({
      method: "GET",
      url: "/api/agents",
      remoteAddress: ip,
      headers: { "x-api-key": "crowd_bad-key" },
    });
    expect(afterReset.statusCode).toBe(401);
  });

  it("locks out after 10 failed PIN attempts with 429 rate_limited and verifies socket PIN", async () => {
    process.env.LOCAL_PIN = "9876";
    const ip = "127.0.0.1";
    const pinRemainings: number[] = [];
    for (let i = 0; i < 10; i++) {
      const res = await app.inject({
        method: "GET",
        url: "/api/agents",
        remoteAddress: ip,
        headers: { "x-pin": "0000" },
      });
      expect(res.statusCode, `pin attempt ${i + 1}`).toBe(401);
      pinRemainings.push(Number(res.headers["x-ratelimit-remaining"]));
    }
    expect(pinRemainings[1]).toBe(pinRemainings[0] - 1);

    const locked = await app.inject({
      method: "GET",
      url: "/api/agents",
      remoteAddress: ip,
      headers: { "x-pin": "0000" },
    });
    expect(locked.statusCode).toBe(429);
    expect(locked.json()).toMatchObject({ statusCode: 429, error: "rate_limited" });

    const { pinGate } = await import("./shared/auth/pin-gate.js");
    pinGate.resetPinBruteForceForTests();

    const ok = await app.inject({
      method: "GET",
      url: "/api/agents",
      remoteAddress: ip,
      headers: { "x-pin": "9876" },
    });
    expect(ok.statusCode).not.toBe(401);
    expect(ok.statusCode).not.toBe(429);

    await expect(pinGate.verifyWorkspacePinForSocket(null, "9876")).resolves.toBe(true);
    await expect(pinGate.verifyWorkspacePinForSocket(null, "0000")).resolves.toBe(false);

    delete process.env.LOCAL_PIN;
    const hash = pinGate.hashScreenLockPin("4321");
    pinGate.setWorkspacePinResolver(async (wsId) => (wsId === "ws-locked" ? hash : null));
    await expect(pinGate.verifyWorkspacePinForSocket("ws-locked", "4321")).resolves.toBe(true);
    await expect(pinGate.verifyWorkspacePinForSocket("ws-locked", "9999")).resolves.toBe(false);
    await expect(pinGate.verifyWorkspacePinForSocket("ws-open", null)).resolves.toBe(true);
  });
});

describe("SEC-09 / BUG-13 · Host check, security headers, CORS tightening, text/plain, unknown workspace 404", () => {
  it("rejects unknown Host headers with 403 and accepts loopback hosts", async () => {
    const badHost = await app.inject({
      method: "GET",
      url: "/health",
      remoteAddress: "127.0.0.1",
      headers: { host: "external.example" },
    });
    expect(badHost.statusCode).toBe(403);

    for (const host of ["localhost:12077", "127.0.0.1:12077", "[::1]:12077", "::1"]) {
      const ok = await app.inject({
        method: "GET",
        url: "/health",
        remoteAddress: "127.0.0.1",
        headers: { host },
      });
      expect(ok.statusCode, host).toBe(200);
    }
  });

  it("emits defensive security headers on responses", async () => {
    const res = await app.inject({ method: "GET", url: "/health", remoteAddress: "127.0.0.1" });
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
  });

  it("blocks wildcard localhost/127.0.0.1 CORS ports unless DESKTOP_MODE=1", async () => {
    const wildcardLocalhost = await app.inject({
      method: "GET",
      url: "/health",
      remoteAddress: "127.0.0.1",
      headers: { origin: "http://localhost:9999" },
    });
    expect(wildcardLocalhost.headers["access-control-allow-origin"]).toBeUndefined();
    expect(wildcardLocalhost.statusCode).toBeGreaterThanOrEqual(400);

    const wildcardLoopback = await app.inject({
      method: "GET",
      url: "/health",
      remoteAddress: "127.0.0.1",
      headers: { origin: "http://127.0.0.1:9999" },
    });
    expect(wildcardLoopback.headers["access-control-allow-origin"]).toBeUndefined();
    expect(wildcardLoopback.statusCode).toBeGreaterThanOrEqual(400);

    const allowedDefault = await app.inject({
      method: "GET",
      url: "/health",
      remoteAddress: "127.0.0.1",
      headers: { origin: "http://localhost:22077" },
    });
    expect(allowedDefault.statusCode).toBe(200);
    expect(allowedDefault.headers["access-control-allow-origin"]).toBe("http://localhost:22077");

    process.env.DESKTOP_MODE = "1";
    const desktopNull = await app.inject({
      method: "GET",
      url: "/health",
      remoteAddress: "127.0.0.1",
      headers: { origin: "null" },
    });
    expect(desktopNull.statusCode).toBe(200);
    expect(desktopNull.headers["access-control-allow-origin"]).toBe("null");

    const desktopLoopback = await app.inject({
      method: "GET",
      url: "/health",
      remoteAddress: "127.0.0.1",
      headers: { origin: "http://127.0.0.1:4321" },
    });
    expect(desktopLoopback.statusCode).toBe(200);
    expect(desktopLoopback.headers["access-control-allow-origin"]).toBe("http://127.0.0.1:4321");

    const desktopAppOrigin = await app.inject({
      method: "GET",
      url: "/health",
      remoteAddress: "127.0.0.1",
      headers: { origin: "app://crowdos" },
    });
    expect(desktopAppOrigin.statusCode).toBe(200);
    expect(desktopAppOrigin.headers["access-control-allow-origin"]).toBe("app://crowdos");
  });

  it("does not parse text/plain payloads as JSON", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/workspaces",
      remoteAddress: "127.0.0.1",
      headers: { "content-type": "text/plain" },
      payload: JSON.stringify({ name: "My Workspace" }),
    });
    expect(res.statusCode).toBe(400);
  });

  it("returns 404 WORKSPACE_NOT_FOUND for an unregistered x-workspace-id", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/agents",
      remoteAddress: "127.0.0.1",
      headers: { "x-workspace-id": "does-not-exist-ws" },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({
      statusCode: 404,
      code: "WORKSPACE_NOT_FOUND",
    });
  });

  it("enforces admin role on GET /api/metrics", async () => {
    const viewerRes = await app.inject({
      method: "GET",
      url: "/api/metrics",
      remoteAddress: REMOTE_IP,
      headers: { "x-api-key": viewerKey },
    });
    expect(viewerRes.statusCode).toBe(403);

    const operatorRes = await app.inject({
      method: "GET",
      url: "/api/metrics",
      remoteAddress: REMOTE_IP,
      headers: { "x-api-key": operatorKey },
    });
    expect(operatorRes.statusCode).toBe(403);

    const adminRes = await app.inject({
      method: "GET",
      url: "/api/metrics",
      remoteAddress: REMOTE_IP,
      headers: { "x-api-key": adminKey },
    });
    expect(adminRes.statusCode).toBe(200);
  });

  it("runs local-mode guard AFTER auth and PIN gates", async () => {
    const unauthRes = await app.inject({
      method: "GET",
      url: "/api/providers/generation",
      remoteAddress: REMOTE_IP,
    });
    expect(unauthRes.statusCode).toBe(401);

    process.env.LOCAL_PIN = "9876";
    const badPinRes = await app.inject({
      method: "GET",
      url: "/api/providers/generation",
      remoteAddress: "127.0.0.1",
      headers: { "x-pin": "0000" },
    });
    expect(badPinRes.statusCode).toBe(401);
    delete process.env.LOCAL_PIN;
  });
});
