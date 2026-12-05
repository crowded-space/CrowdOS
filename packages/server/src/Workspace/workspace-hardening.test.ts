import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const postgresCalls = vi.hoisted(() => [] as Array<{ url: string; opts: Record<string, unknown> }>);

vi.mock("../shared/config/database.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/config/database.js")>();
  return {
    ...actual,
    getDb: () => {
      throw new Error("no global db in workspace-hardening tests");
    },
    closeDatabaseConnection: async () => {},
  };
});

vi.mock("postgres", () => ({
  default: (url: string, opts: Record<string, unknown> = {}) => {
    postgresCalls.push({ url, opts });
    const tag: any = async () => [{ ok: 1 }];
    tag.end = async () => {};
    return tag;
  },
}));

import { validatorCompiler } from "../shared/core/validation.js";
import { setLocalStoreDirForTests } from "../shared/core/local-file.js";
import { workspaceRoutes } from "../routes/workspace.js";
import { parseWorkspaceDatabaseUrl, testWorkspaceDatabaseConnection } from "./workspace-database.js";
import { isCurrentPinAccepted } from "./workspace-pin.js";
import {
  DuplicateWorkspaceError,
  createWorkspaceRecord,
  listWorkspaceRecords,
  saveWorkspaceRecord,
  setRegistryFilePathForTests,
  writeWorkspaceFolderCopy,
  type WorkspaceRecord,
} from "./workspace-registry.js";
import { hashScreenLockPin } from "../shared/auth/pin-gate.js";

let sandboxDir: string;
let regDir: string;
let regFile: string;

beforeEach(() => {
  postgresCalls.length = 0;
  sandboxDir = mkdtempSync(join(tmpdir(), "crowdos-ws-hard-sandbox-"));
  regDir = mkdtempSync(join(tmpdir(), "crowdos-ws-hard-reg-"));
  regFile = join(regDir, "workspaces.json");
  writeFileSync(regFile, JSON.stringify({ workspaces: [] }), "utf8");
  setRegistryFilePathForTests(regFile);
  setLocalStoreDirForTests(sandboxDir);
  vi.stubEnv("WORKSPACE_DIR", sandboxDir);
  vi.stubEnv("CROWDOS_WORKSPACE_REGISTRY_FILE", regFile);
});

afterEach(() => {
  setLocalStoreDirForTests(null);
  setRegistryFilePathForTests(null);
  vi.unstubAllEnvs();
  rmSync(sandboxDir, { recursive: true, force: true });
  rmSync(regDir, { recursive: true, force: true });
});

async function buildApp(opts: { withRateLimit?: boolean } = {}) {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  if (opts.withRateLimit) {
    await app.register(rateLimit, { global: false });
  }
  await workspaceRoutes(app);
  await app.ready();
  return app;
}

describe("workspace registry atomicity, uniqueness, and secret stripping", () => {
  it("allows only one concurrent POST /api/workspaces per normalized name/folder and returns 409 for losers (BUG-01)", async () => {
    const app = await buildApp();
    try {
      const results = await Promise.all([
        app.inject({ method: "POST", url: "/api/workspaces", payload: { name: "Alpha Space" } }),
        app.inject({ method: "POST", url: "/api/workspaces", payload: { name: "alpha space" } }),
        app.inject({ method: "POST", url: "/api/workspaces", payload: { name: "  Alpha Space  " } }),
      ]);
      const created = results.filter((r) => r.statusCode === 201);
      const conflicts = results.filter((r) => r.statusCode === 409);
      expect(created).toHaveLength(1);
      expect(conflicts).toHaveLength(2);

      const records = await listWorkspaceRecords();
      expect(records).toHaveLength(1);

      const id = created[0].json().id as string;
      const updated = await app.inject({
        method: "PATCH",
        url: `/api/workspaces/${id}`,
        payload: { icon: "🚀" },
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.json().icon).toBe("🚀");

      const renamed = await app.inject({
        method: "PATCH",
        url: `/api/workspaces/${id}`,
        payload: { name: "Alpha Space Renamed" },
      });
      expect(renamed.statusCode).toBe(200);
      expect(renamed.json().name).toBe("Alpha Space Renamed");
    } finally {
      await app.close();
    }
  });

  it("throws DuplicateWorkspaceError on direct createWorkspaceRecord name/folder collision inside lock", async () => {
    const now = new Date().toISOString();
    const makeRecord = (id: string, name: string): WorkspaceRecord => ({
      id,
      name,
      icon: "💼",
      databaseUrl: "",
      rootPath: join(sandboxDir, name),
      screenLockPinHash: null,
      createdAt: now,
      updatedAt: now,
    });

    await createWorkspaceRecord(makeRecord("ws_1", "Beta:One"));
    await expect(createWorkspaceRecord(makeRecord("ws_2", "BetaOne"))).rejects.toBeInstanceOf(
      DuplicateWorkspaceError,
    );
  });

  it("strips databaseUrl and screenLockPinHash from <folder>/workspace.json (SEC-05)", async () => {
    const folder = join(sandboxDir, "SecretMirror");
    const now = new Date().toISOString();
    const record: WorkspaceRecord = {
      id: "ws_secret",
      name: "SecretMirror",
      icon: "🔒",
      databaseUrl: "postgresql://alice:topsecret@db.internal:5432/prod",
      rootPath: folder,
      screenLockPinHash: hashScreenLockPin("9876"),
      createdAt: now,
      updatedAt: now,
    };

    await saveWorkspaceRecord(record);
    await writeWorkspaceFolderCopy(record);

    const mirrorFile = join(folder, "workspace.json");
    expect(existsSync(mirrorFile)).toBe(true);
    const mirror = JSON.parse(readFileSync(mirrorFile, "utf8"));
    expect(mirror.databaseUrl).toBe("");
    expect(mirror.screenLockPinHash).toBeNull();
    expect(mirror.rootPath).toBe(".");

    // Global registry keeps the authoritative record and leaves no .tmp artifacts.
    const registry = JSON.parse(readFileSync(regFile, "utf8")).workspaces;
    expect(registry[0].databaseUrl).toBe(record.databaseUrl);
    expect(readdirSync(regDir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("serializes concurrent registry reads and atomic writes without observing corrupt JSON", async () => {
    const now = new Date().toISOString();
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        saveWorkspaceRecord({
          id: `ws_seq_${idx}`,
          name: `Workspace ${idx}`,
          icon: "💼",
          databaseUrl: "",
          rootPath: join(sandboxDir, `Workspace ${idx}`),
          screenLockPinHash: null,
          createdAt: now,
          updatedAt: now,
        }),
      ).concat(
        Array.from({ length: 10 }, () => listWorkspaceRecords() as Promise<any>),
      ),
    );
    expect(await listWorkspaceRecords()).toHaveLength(10);
  });
});

describe("BYODB probe hardening, PIN/admin timing-safe checks, and route guards", () => {
  it("rejects cloud metadata / link-local IPs in parseWorkspaceDatabaseUrl", () => {
    expect(() => parseWorkspaceDatabaseUrl("postgresql://u:p@169.254.169.254:5432/db")).toThrow(/blocked/i);
    expect(() => parseWorkspaceDatabaseUrl("postgresql://u:p@[::ffff:169.254.169.254]:5432/db")).toThrow(/blocked/i);
    expect(() => parseWorkspaceDatabaseUrl("postgresql://u:p@[::ffff:a9fe:a9fe]:5432/db")).toThrow(/blocked/i);
  });

  it("opens testWorkspaceDatabaseConnection with max: 1 (SEC-04)", async () => {
    const res = await testWorkspaceDatabaseConnection("postgresql://alice:s3cret@db.internal:5432/appdb");
    expect(res).toEqual({ host: "db.internal", port: 5432, database: "appdb" });
    expect(postgresCalls).toHaveLength(1);
    expect(postgresCalls[0].opts.max).toBe(1);
  });

  it("validates DELETE screen-lock schema, enforces rateLimit max 10 on POST/DELETE, and compares LOCAL_PIN safely", { timeout: 30_000 }, async () => {
    const savedPin = process.env.LOCAL_PIN;
    process.env.LOCAL_PIN = "master-pin";
    try {
      const stored = hashScreenLockPin("ws-pin");
      expect(isCurrentPinAccepted("master-pin", stored)).toBe(true);
      expect(isCurrentPinAccepted("master-pi", stored)).toBe(false);
    } finally {
      if (savedPin === undefined) delete process.env.LOCAL_PIN;
      else process.env.LOCAL_PIN = savedPin;
    }

    const postApp = await buildApp({ withRateLimit: true });
    let id = "";
    try {
      const created = await postApp.inject({
        method: "POST",
        url: "/api/workspaces",
        payload: { name: "Pin WS" },
      });
      id = created.json().id as string;

      // Bad body type on DELETE triggers clearScreenLockPinSchema -> 400
      const badDelete = await postApp.inject({
        method: "DELETE",
        url: `/api/workspaces/${id}/screen-lock`,
        payload: { currentPin: 12345 },
      });
      expect(badDelete.statusCode).toBe(400);

      // Set PIN then exhaust POST rateLimit (max: 10)
      for (let i = 0; i < 10; i++) {
        const res = await postApp.inject({
          method: "POST",
          url: `/api/workspaces/${id}/screen-lock`,
          payload: { pin: "1234", currentPin: "1234" },
        });
        expect(res.statusCode).toBe(200);
      }
      const postLimited = await postApp.inject({
        method: "POST",
        url: `/api/workspaces/${id}/screen-lock`,
        payload: { pin: "1234", currentPin: "1234" },
      });
      expect(postLimited.statusCode).toBe(429);
    } finally {
      await postApp.close();
    }

    const delApp = await buildApp({ withRateLimit: true });
    try {
      // Exhaust DELETE rateLimit (max: 10) on a fresh rate-limit bucket
      for (let i = 0; i < 10; i++) {
        const res = await delApp.inject({
          method: "DELETE",
          url: `/api/workspaces/${id}/screen-lock`,
          ...(i === 0 ? { payload: { currentPin: "1234" } } : {}),
        });
        expect(res.statusCode).toBe(200);
      }
      const delLimited = await delApp.inject({
        method: "DELETE",
        url: `/api/workspaces/${id}/screen-lock`,
      });
      expect(delLimited.statusCode).toBe(429);
    } finally {
      await delApp.close();
    }
  });

  it("validates POST /api/workspace/database body via Zod and enforces timing-safe admin token", async () => {
    vi.stubEnv("ENABLE_DB_CONFIG_MUTATION", "true");
    vi.stubEnv("WORKSPACE_ADMIN_TOKEN", "super-secret-token");
    const app = await buildApp();
    try {
      const missingBody = await app.inject({
        method: "POST",
        url: "/api/workspace/database",
        headers: { "x-admin-token": "super-secret-token" },
        payload: {},
      });
      expect(missingBody.statusCode).toBe(400);

      const wrongToken = await app.inject({
        method: "POST",
        url: "/api/workspace/database",
        headers: { "x-admin-token": "wrong-token" },
        payload: { databaseUrl: "postgresql://u:p@db.internal:5432/db" },
      });
      expect(wrongToken.statusCode).toBe(401);

      const blockedIp = await app.inject({
        method: "POST",
        url: "/api/workspace/database",
        headers: { "x-admin-token": "super-secret-token" },
        payload: { databaseUrl: "postgresql://u:p@169.254.169.254:5432/db" },
      });
      expect(blockedIp.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
