import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { validatorCompiler } from "../shared/core/validation.js";
import { setLocalStoreDirForTests } from "../shared/core/local-file.js";
import { createWorkspaceRecord, removeWorkspaceRecord } from "../workspace/workspace-gate.js";
import { filesystemRoutes } from "../routes/filesystem.js";

let sandboxDir: string;
let regDir: string;
let wsRootA: string;
let wsRootB: string;

async function buildApp(headerWorkspaceId?: string) {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  if (headerWorkspaceId !== undefined) {
    app.addHook("onRequest", async (request) => {
      (request as any).workspaceId = headerWorkspaceId;
    });
  }
  await filesystemRoutes(app);
  await app.ready();
  return app;
}

beforeEach(async () => {
  sandboxDir = mkdtempSync(join(tmpdir(), "crowdos-fs-routes-sandbox-"));
  regDir = mkdtempSync(join(tmpdir(), "crowdos-fs-routes-reg-"));
  const regFile = join(regDir, "workspaces.json");
  writeFileSync(regFile, JSON.stringify({ workspaces: [] }), "utf8");

  setLocalStoreDirForTests(sandboxDir);
  vi.stubEnv("WORKSPACE_DIR", sandboxDir);
  vi.stubEnv("CROWDOS_WORKSPACE_REGISTRY_FILE", regFile);

  wsRootA = join(sandboxDir, "Workspace A");
  wsRootB = join(sandboxDir, "Workspace B");
  mkdirSync(join(wsRootA, "vfs", ".crowdos"), { recursive: true });
  mkdirSync(join(wsRootA, "src"), { recursive: true });
  mkdirSync(join(wsRootB, "src"), { recursive: true });
  writeFileSync(join(wsRootA, "workspace.json"), JSON.stringify({ id: "ws-a" }), "utf8");
  writeFileSync(join(wsRootA, "api-keys.json"), JSON.stringify({ keys: ["secret"] }), "utf8");
  writeFileSync(join(wsRootA, "vfs", ".crowdos", "workspace.json"), JSON.stringify({ secret: true }), "utf8");
  writeFileSync(join(wsRootA, "src", "hello.txt"), "hello-from-a", "utf8");
  writeFileSync(join(wsRootB, "src", "hello.txt"), "hello-from-b", "utf8");

  const now = new Date().toISOString();
  await createWorkspaceRecord({
    id: "ws-a",
    name: "Workspace A",
    icon: "A",
    databaseUrl: "",
    rootPath: wsRootA,
    screenLockPinHash: null,
    createdAt: now,
    updatedAt: now,
  });
  await createWorkspaceRecord({
    id: "ws-b",
    name: "Workspace B",
    icon: "B",
    databaseUrl: "",
    rootPath: wsRootB,
    screenLockPinHash: null,
    createdAt: now,
    updatedAt: now,
  });
});

afterEach(async () => {
  await removeWorkspaceRecord("ws-a").catch(() => {});
  await removeWorkspaceRecord("ws-b").catch(() => {});
  setLocalStoreDirForTests(null);
  vi.unstubAllEnvs();
  rmSync(sandboxDir, { recursive: true, force: true });
  rmSync(regDir, { recursive: true, force: true });
});

describe("routes/filesystem.ts VFS isolation and security guards", () => {
  it("rejects mismatched query/body workspaceId with 403 and defaults omitted workspaceId to request.workspaceId (SEC-03)", async () => {
    const app = await buildApp("ws-a");
    try {
      // Omitted query.workspaceId ("default") uses request.workspaceId ("ws-a")
      const okRead = await app.inject({
        method: "GET",
        url: "/api/workspace/files/content?path=src/hello.txt",
      });
      expect(okRead.statusCode).toBe(200);
      expect(okRead.json()).toEqual({ content: "hello-from-a" });

      // Explicit mismatched query.workspaceId -> 403
      const queryMismatch = await app.inject({
        method: "GET",
        url: "/api/workspace/files/content?path=src/hello.txt&workspaceId=ws-b",
      });
      expect(queryMismatch.statusCode).toBe(403);

      const listMismatch = await app.inject({
        method: "GET",
        url: "/api/workspace/files?path=/&workspaceId=ws-b",
      });
      expect(listMismatch.statusCode).toBe(403);

      const mountMismatch = await app.inject({
        method: "GET",
        url: "/api/workspace/mount?workspaceId=ws-b",
      });
      expect(mountMismatch.statusCode).toBe(403);

      // Explicit mismatched body.workspaceId -> 403
      const postMismatch = await app.inject({
        method: "POST",
        url: "/api/workspace/files/content",
        payload: { path: "src/pwn.txt", content: "nope", workspaceId: "ws-b" },
      });
      expect(postMismatch.statusCode).toBe(403);

      const delMismatch = await app.inject({
        method: "DELETE",
        url: "/api/workspace/files?path=src/hello.txt&workspaceId=ws-b",
      });
      expect(delMismatch.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("blocks reserved metadata paths with 403 across read, write, list, and delete (SEC-05)", async () => {
    const app = await buildApp("ws-a");
    try {
      const reservedPaths = [
        "workspace.json",
        "/workspace.json",
        "WORKSPACE.JSON",
        "src/../workspace.json",
        "api-keys.json",
        ".crowdos",
        ".crowdos/channels.json",
        "vfs/.crowdos",
        "vfs/.crowdos/workspace.json",
        "src/../vfs/.crowdos/channels.json",
      ];

      for (const target of reservedPaths) {
        const listRes = await app.inject({
          method: "GET",
          url: `/api/workspace/files?path=${encodeURIComponent(target)}`,
        });
        expect(listRes.statusCode, `GET /files ${target}`).toBe(403);

        const readRes = await app.inject({
          method: "GET",
          url: `/api/workspace/files/content?path=${encodeURIComponent(target)}`,
        });
        expect(readRes.statusCode, `GET /files/content ${target}`).toBe(403);

        const writeRes = await app.inject({
          method: "POST",
          url: "/api/workspace/files/content",
          payload: { path: target, content: "tamper" },
        });
        expect(writeRes.statusCode, `POST /files/content ${target}`).toBe(403);

        const delRes = await app.inject({
          method: "DELETE",
          url: `/api/workspace/files?path=${encodeURIComponent(target)}`,
        });
        expect(delRes.statusCode, `DELETE /files ${target}`).toBe(403);
      }
    } finally {
      await app.close();
    }
  });

  it("maps traversal, unsafe paths, and null bytes to 400/403 without leaking host filesystem paths (BUG-13, SEC-12)", async () => {
    const app = await buildApp("ws-a");
    try {
      const hostile = [
        "../../etc/passwd",
        "src/../../secret.txt",
        "src/bad\0.txt",
        "C:/Windows/win.ini",
        "\\C:\\Windows\\win.ini",
      ];

      for (const target of hostile) {
        const readRes = await app.inject({
          method: "GET",
          url: `/api/workspace/files/content?path=${encodeURIComponent(target)}`,
        });
        expect([400, 403], `GET ${target}`).toContain(readRes.statusCode);
        expect(readRes.body).not.toContain(sandboxDir);
        expect(readRes.body).not.toContain(wsRootA);

        const writeRes = await app.inject({
          method: "POST",
          url: "/api/workspace/files/content",
          payload: { path: target, content: "x" },
        });
        expect([400, 403], `POST ${target}`).toContain(writeRes.statusCode);
        expect(writeRes.body).not.toContain(sandboxDir);
        expect(writeRes.body).not.toContain(wsRootA);
      }

      // Refuses to delete "." (workspace root)
      const delRoot = await app.inject({
        method: "DELETE",
        url: "/api/workspace/files?path=.",
      });
      expect(delRoot.statusCode).toBe(400);

      // Missing regular file returns 404 without leaking host path
      const missing = await app.inject({
        method: "GET",
        url: "/api/workspace/files/content?path=src/does-not-exist.txt",
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.body).not.toContain(sandboxDir);
      expect(missing.body).not.toContain(wsRootA);
    } finally {
      await app.close();
    }
  });
});
