import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { env } from "../shared/config/env.js";
import { setLocalStoreDirForTests } from "../shared/core/local-file.js";
import { setupErrorHandler } from "../shared/core/errors.js";
import { validatorCompiler } from "../shared/core/validation.js";
import { registerLocalModeGuard } from "../shared/core/local-mode-guard.js";
import { approvalGate } from "../Approvals/approval-gate.js";
import { runsGate } from "../Runs/runs-gate.js";
import { skillsGate } from "../Skills/skills-gate.js";
import { toolsGate } from "../Tools/tools-gate.js";
import { artifactsGate } from "../Artifacts/artifacts-gate.js";
import { agentGate } from "../Agents/agent-gate.js";
import { channelGate } from "../Channels/channel-gate.js";

import { approvalsRoutes } from "./approvals.js";
import { runsRoutes } from "./runs.js";
import { safetyRoutes } from "./safety.js";
import { skillRoutes } from "./skills.js";
import { toolRoutes } from "./tools.js";
import { mcpRoutes } from "./mcp.js";
import { studioRoutes } from "./studio.js";
import { categoryRoutes } from "./categories.js";
import { moduleRoutes } from "./modules.js";
import { observabilityRoutes } from "./observability.js";
import { artifactsRoutes } from "./artifacts.js";
import { channelMountRoutes } from "./channel-mounts.js";

const prevDatabaseUrl = env.DATABASE_URL;
(env as { DATABASE_URL?: string }).DATABASE_URL = undefined;
const prevRegistryFile = process.env.CROWDOS_WORKSPACE_REGISTRY_FILE;
afterAll(() => {
  (env as { DATABASE_URL?: string }).DATABASE_URL = prevDatabaseUrl;
  if (prevRegistryFile === undefined) delete process.env.CROWDOS_WORKSPACE_REGISTRY_FILE;
  else process.env.CROWDOS_WORKSPACE_REGISTRY_FILE = prevRegistryFile;
});

let tempDir: string;
let regDir: string;
let activeWorkspaceId: string | null = null;
let app: FastifyInstance;

async function buildTestApp(): Promise<FastifyInstance> {
  const instance = Fastify();
  instance.setValidatorCompiler(validatorCompiler);
  setupErrorHandler(instance);
  instance.decorateRequest("db", null);
  instance.decorateRequest("workspaceId", null);
  instance.addHook("onRequest", async (request) => {
    const raw = request.headers["x-workspace-id"];
    const headerWs = Array.isArray(raw) ? raw[0] : raw;
    (request as { workspaceId?: string | null }).workspaceId =
      typeof headerWs === "string" && headerWs.trim() ? headerWs.trim() : activeWorkspaceId;
  });
  await registerLocalModeGuard(instance);
  await instance.register(approvalsRoutes);
  await instance.register(runsRoutes);
  await instance.register(safetyRoutes);
  await instance.register(skillRoutes);
  await instance.register(toolRoutes);
  await instance.register(mcpRoutes);
  await instance.register(studioRoutes);
  await instance.register(categoryRoutes);
  await instance.register(moduleRoutes);
  await instance.register(observabilityRoutes);
  await instance.register(artifactsRoutes);
  await instance.register(channelMountRoutes);
  await instance.ready();
  return instance;
}

beforeEach(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "crowdos-local-routes-"));
  regDir = mkdtempSync(join(tmpdir(), "crowdos-local-routes-reg-"));
  setLocalStoreDirForTests(tempDir);
  const regPath = join(regDir, "workspaces.json");
  writeFileSync(regPath, JSON.stringify({ workspaces: [] }), "utf8");
  process.env.CROWDOS_WORKSPACE_REGISTRY_FILE = regPath;
  activeWorkspaceId = null;
  app = await buildTestApp();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  setLocalStoreDirForTests(null);
  if (prevRegistryFile === undefined) delete process.env.CROWDOS_WORKSPACE_REGISTRY_FILE;
  else process.env.CROWDOS_WORKSPACE_REGISTRY_FILE = prevRegistryFile;
  rmSync(tempDir, { recursive: true, force: true });
  rmSync(regDir, { recursive: true, force: true });
});

describe("BUG-02: DB-less local mode honesty across approvals, runs, safety & skills", () => {
  it("approvals repository and routes never 500 when DB is absent", async () => {
    expect(await approvalGate.listByRun("run-missing")).toEqual([]);
    expect(await approvalGate.getById("ap-missing")).toBeNull();
    expect(await approvalGate.sweepOnce()).toBe(0);

    const listRes = await app.inject({ method: "GET", url: "/api/approvals?runId=run-1" });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json()).toEqual({ runId: "run-1", approvals: [] });

    const getRes = await app.inject({ method: "GET", url: "/api/approvals/ap-missing" });
    expect(getRes.statusCode).toBe(404);

    const decideRes = await app.inject({
      method: "POST",
      url: "/api/approvals/ap-missing/decision",
      payload: { decision: "approved" },
    });
    expect(decideRes.statusCode).toBe(404);

    const runApprovalsRes = await app.inject({ method: "GET", url: "/api/runs/run-missing/approvals" });
    expect(runApprovalsRes.statusCode).toBe(404);

    const sweepRes = await app.inject({ method: "POST", url: "/api/approvals/sweep" });
    expect(sweepRes.statusCode).toBe(200);
    expect(sweepRes.json()).toEqual({ swept: 0 });
  });

  it("runs repository and routes degrade cleanly without leaking DATABASE_URL is not set", async () => {
    expect(await runsGate.getById("run-missing", "ws-local")).toBeNull();
    expect(await runsGate.listCompensations("run-missing", "ws-local")).toEqual([]);
    expect(
      await runsGate.addCompensation(
        "run-missing",
        { toolName: "write_file", targetPath: "a.txt", inverseOp: { op: "delete", path: "a.txt" } },
        "ws-local",
      ),
    ).toBeNull();

    const listRes = await app.inject({ method: "GET", url: "/api/runs" });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json()).toEqual({ runs: [], durable: false });

    const getRes = await app.inject({ method: "GET", url: "/api/runs/run-missing" });
    expect(getRes.statusCode).toBe(404);

    const compRes = await app.inject({ method: "GET", url: "/api/runs/run-missing/compensations" });
    expect(compRes.statusCode).toBe(404);

    const resumeRes = await app.inject({ method: "POST", url: "/api/runs/run-missing/resume" });
    expect(resumeRes.statusCode).toBe(400);
    expect(resumeRes.json()).toEqual({ error: "run not resumable", runId: "run-missing" });
    expect(JSON.stringify(resumeRes.json())).not.toContain("DATABASE_URL is not set");
  });

  it("safety routes serve defaults on GET and 501 LOCAL_MODE_DEGRADED on PUT/DELETE", async () => {
    const chGet = await app.inject({ method: "GET", url: "/api/channels/ch-1/safety" });
    expect(chGet.statusCode).toBe(200);
    expect(chGet.json().fsPolicy).toMatchObject({ autoAllowPaths: [], blockPaths: [] });

    const wsGet = await app.inject({ method: "GET", url: "/api/workspaces/ws-1/safety" });
    expect(wsGet.statusCode).toBe(200);
    expect(wsGet.json().fsPolicy).toMatchObject({ autoAllowPaths: [], blockPaths: [] });

    const grantsGet = await app.inject({ method: "GET", url: "/api/approvals/grants" });
    expect(grantsGet.statusCode).toBe(200);
    expect(grantsGet.json()).toEqual({ grants: [] });

    const chPut = await app.inject({
      method: "PUT",
      url: "/api/channels/ch-1/safety",
      payload: { fsPolicy: { blockPaths: ["/etc"] } },
    });
    expect(chPut.statusCode).toBe(501);
    expect(chPut.json().code).toBe("LOCAL_MODE_DEGRADED");

    const wsPut = await app.inject({
      method: "PUT",
      url: "/api/workspaces/ws-1/safety",
      payload: { fsPolicy: { autoAllowPaths: ["/tmp"] } },
    });
    expect(wsPut.statusCode).toBe(501);
    expect(wsPut.json().code).toBe("LOCAL_MODE_DEGRADED");

    const grantDel = await app.inject({ method: "DELETE", url: "/api/approvals/grants/grant-1" });
    expect(grantDel.statusCode).toBe(501);
    expect(grantDel.json().code).toBe("LOCAL_MODE_DEGRADED");
  });

  it("skills agent assignment routes and service return 501 LOCAL_MODE_DEGRADED in DB-less local mode", async () => {
    await expect(skillsGate.assignSkill("ag-1", "sk-1")).rejects.toMatchObject({
      statusCode: 501,
      code: "LOCAL_MODE_DEGRADED",
    });
    await expect(skillsGate.removeSkill("ag-1", "sk-1")).rejects.toMatchObject({
      statusCode: 501,
      code: "LOCAL_MODE_DEGRADED",
    });

    const assignRes = await app.inject({ method: "POST", url: "/api/agents/ag-1/skills/sk-1" });
    expect(assignRes.statusCode).toBe(501);
    expect(assignRes.json().code).toBe("LOCAL_MODE_DEGRADED");

    const removeRes = await app.inject({ method: "DELETE", url: "/api/agents/ag-1/skills/sk-1" });
    expect(removeRes.statusCode).toBe(501);
    expect(removeRes.json().code).toBe("LOCAL_MODE_DEGRADED");
  });
});

describe("BUG-06/13/19: Fastify Zod validation & workspace ownership checks", () => {
  it("validates approvals query and decision body", async () => {
    expect((await app.inject({ method: "GET", url: "/api/approvals" })).statusCode).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/approvals/ap-1/decision",
          payload: { decision: "maybe" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/approvals/ap-1/decision",
          payload: { decision: "approved", expiresAt: "not-a-date" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/approvals/ap-1/decision",
          payload: { decision: "approved", reuse: "yes" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/approvals/ap-1/decision",
          payload: { decision: "approved", scope: 123 },
        })
      ).statusCode,
    ).toBe(400);
  });

  it("validates tools limit and execute-test body + workspaceId forwarding", async () => {
    expect((await app.inject({ method: "GET", url: "/api/tools?limit=abc" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/tools?limit=0" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/tools?limit=201" })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/tools/execute-test", payload: {} })).statusCode).toBe(400);

    const execSpy = vi.spyOn(toolsGate, "execute").mockResolvedValue({ success: true, output: "ok" } as any);
    const res = await app.inject({
      method: "POST",
      url: "/api/tools/execute-test",
      headers: { "x-workspace-id": "ws-hdr" },
      payload: { agentId: "ag-1", toolName: "read_file", args: { path: "README.md" }, channelId: "ch-9" },
    });
    expect(res.statusCode).toBe(200);
    expect(execSpy).toHaveBeenCalledWith(
      "ag-1",
      "read_file",
      { path: "README.md" },
      { workspaceId: "ws-hdr", channelId: "ch-9" },
    );

    const mismatch = await app.inject({
      method: "POST",
      url: "/api/tools/execute-test",
      headers: { "x-workspace-id": "ws-hdr" },
      payload: { toolName: "read_file", workspaceId: "ws-other" },
    });
    expect(mismatch.statusCode).toBe(403);
  });

  it("validates MCP registration body and returns 404 on unknown server connect/disconnect", async () => {
    const badMcp = await app.inject({
      method: "POST",
      url: "/api/mcp/servers",
      payload: { id: "srv-1", name: "Test", transport: "stdio" },
    });
    expect(badMcp.statusCode).toBe(400);

    const connectMissing = await app.inject({ method: "POST", url: "/api/mcp/servers/no-such-mcp/connect" });
    expect(connectMissing.statusCode).toBe(404);

    const disconnectMissing = await app.inject({ method: "POST", url: "/api/mcp/servers/no-such-mcp/disconnect" });
    expect(disconnectMissing.statusCode).toBe(404);
  });

  it("validates studio manifest & inspect-prompt schemas and maps missing module IDs to 400 (not 500)", async () => {
    const ag = await agentGate.create({
      workspaceId: "ws-studio",
      name: "studio-agent",
      title: "Studio Agent",
      authorityLevel: 1,
      modelModuleId: null,
      instructionModuleId: "instr-default",
      memorySharingPolicy: "vertical",
    });

    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/api/studio/agents/${ag.id}/manifest`,
          headers: { "x-workspace-id": "ws-studio", "content-type": "application/json" },
          payload: "null",
        })
      ).statusCode,
    ).toBe(400);

    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/api/studio/agents/${ag.id}/manifest`,
          headers: { "x-workspace-id": "ws-studio" },
          payload: { modelModuleId: 123, instructionModuleIds: "bad" },
        })
      ).statusCode,
    ).toBe(400);

    const missingMod = await app.inject({
      method: "PUT",
      url: `/api/studio/agents/${ag.id}/manifest`,
      headers: { "x-workspace-id": "ws-studio" },
      payload: { instructionModuleIds: ["instr-does-not-exist"] },
    });
    expect(missingMod.statusCode).toBe(400);

    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/studio/inspect-prompt",
          headers: { "content-type": "application/json" },
          payload: "null",
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/studio/inspect-prompt",
          payload: { agentId: 123 },
        })
      ).statusCode,
    ).toBe(400);
  });

  it("validates categories/modules/observability query schemas and enforces workspace ownership on runs, categories & artifacts", async () => {
    expect((await app.inject({ method: "GET", url: "/api/categories?limit=abc" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/categories?offset=-1" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/modules?limit=abc" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/modules/model?limit=-1" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/modules/instruction?offset=-2" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/observability/traces?limit=abc" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/observability/cost/ledger?limit=-1" })).statusCode).toBe(400);

    // Categories workspace ownership
    const cat = await channelGate.createCategory({
      name: "WsACat",
      workspaceId: "ws-a",
      createdBy: "system",
    });
    const catPatchForbidden = await app.inject({
      method: "PATCH",
      url: `/api/categories/${(cat as { id: string }).id}`,
      headers: { "x-workspace-id": "ws-b" },
      payload: { name: "Hijacked" },
    });
    expect(catPatchForbidden.statusCode).toBe(403);
    const catDelForbidden = await app.inject({
      method: "DELETE",
      url: `/api/categories/${(cat as { id: string }).id}`,
      headers: { "x-workspace-id": "ws-b" },
    });
    expect(catDelForbidden.statusCode).toBe(403);

    // Runs workspace ownership
    vi.spyOn(runsGate, "getById").mockResolvedValue({
      id: "run-a",
      workspaceId: "ws-a",
      agentId: "ag-1",
      channelId: "ch-1",
      runtimeType: "agentic",
      status: "resumable",
    } as any);
    expect(
      (await app.inject({ method: "GET", url: "/api/runs/run-a", headers: { "x-workspace-id": "ws-b" } })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: "/api/runs/run-a/compensations", headers: { "x-workspace-id": "ws-b" } })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: "POST", url: "/api/runs/run-a/resume", headers: { "x-workspace-id": "ws-b" } })).statusCode,
    ).toBe(403);

    // Artifacts workspace ownership (by id, by runId, and combined runId+workspaceId)
    vi.spyOn(artifactsGate, "getById").mockResolvedValue({
      id: "art-a",
      workspaceId: "ws-a",
      runId: "run-a",
    } as any);
    vi.spyOn(artifactsGate, "listByRun").mockResolvedValue([
      { id: "art-a", workspaceId: "ws-a", runId: "run-a" } as any,
    ]);
    expect(
      (await app.inject({ method: "GET", url: "/api/artifacts/art-a", headers: { "x-workspace-id": "ws-b" } })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: "/api/artifacts?runId=run-a", headers: { "x-workspace-id": "ws-b" } })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: "/api/artifacts?runId=run-a&workspaceId=ws-a", headers: { "x-workspace-id": "ws-b" } })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: "/api/runs/run-a/artifacts", headers: { "x-workspace-id": "ws-b" } })).statusCode,
    ).toBe(403);

    // Approvals workspace ownership on GET /api/approvals and GET /api/approvals/:id
    vi.spyOn(approvalGate, "getById").mockResolvedValue({
      id: "ap-a",
      runId: "run-a",
      status: "pending",
    } as any);
    expect(
      (await app.inject({ method: "GET", url: "/api/approvals?runId=run-a", headers: { "x-workspace-id": "ws-b" } })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: "/api/approvals/ap-a", headers: { "x-workspace-id": "ws-b" } })).statusCode,
    ).toBe(403);
  });

  it("PATCH /api/workspaces/:id returns 404 for unknown workspace ID", async () => {
    const { workspaceRoutes } = await import("./workspace.js");
    const wsApp = Fastify();
    wsApp.setValidatorCompiler(validatorCompiler);
    setupErrorHandler(wsApp);
    wsApp.decorateRequest("db", null);
    wsApp.decorateRequest("workspaceId", null);
    await wsApp.register(workspaceRoutes);
    await wsApp.ready();

    try {
      const res = await wsApp.inject({
        method: "PATCH",
        url: "/api/workspaces/no-such-workspace",
        payload: { name: "Ghost" },
      });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ error: "Workspace not found" });
    } finally {
      await wsApp.close();
    }
  });
});
