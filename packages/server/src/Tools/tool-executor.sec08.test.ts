import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import { ToolExecutor } from "./tool-executor.js";
import { toolRegistry } from "./tool-registry.js";
import type { ToolDefinition } from "./tool-types.js";
import * as workspaceGateMod from "../workspace/workspace-gate.js";
import { skillsGate } from "../skills/skills-gate.js";
import { approvalGate } from "../approvals/approval-gate.js";
import { runsGate } from "../runs/runs-gate.js";

const dbAls = new AsyncLocalStorage<unknown>();
let currentChannelFsPolicy: unknown = null;
let currentAgentRow: unknown = {
  id: "agent-sec08",
  name: "SecAgent",
  authorityLevel: 0,
  isOmniscient: false,
};

const ambientDb = {
  query: {
    agents: {
      findFirst: vi.fn(async () => currentAgentRow),
    },
    channelSettings: {
      findFirst: vi.fn(async () => null),
    },
    workspaceSafetySettings: {
      findFirst: vi.fn(async () => null),
    },
  },
};

const tenantDb = {
  __isTenantDb: true,
  query: {
    agents: {
      findFirst: vi.fn(async () => currentAgentRow),
    },
    channelSettings: {
      findFirst: vi.fn(async () =>
        currentChannelFsPolicy ? { fsPolicy: currentChannelFsPolicy } : null,
      ),
    },
    workspaceSafetySettings: {
      findFirst: vi.fn(async () => null),
    },
  },
};

vi.mock("../shared/config/database.js", () => ({
  getDb: vi.fn(() => dbAls.getStore() ?? ambientDb),
  runWithDb: vi.fn((db: unknown, fn: () => unknown) => dbAls.run(db, fn)),
  dbForWorkspace: vi.fn(() => dbAls.getStore() ?? ambientDb),
  getSqlClient: vi.fn(() => {
    throw new Error("no ambient sql");
  }),
  getClient: vi.fn(() => null),
  isConnectionError: vi.fn(() => false),
  queryWithRetry: vi.fn((fn: () => unknown) => fn()),
}));

describe("SEC-08 · ToolExecutor fail-closed blockPaths & agentDb scoping", () => {
  let origWriteDef: ToolDefinition | undefined;
  let origBashDef: ToolDefinition | undefined;
  const writeHandler = vi.fn(async () => ({ success: true, output: "write-ok" }));
  const bashHandler = vi.fn(async () => ({ success: true, output: "bash-ok" }));

  beforeEach(() => {
    origWriteDef = toolRegistry.get("write_file");
    origBashDef = toolRegistry.get("execute_bash");
    writeHandler.mockClear();
    bashHandler.mockClear();
    currentChannelFsPolicy = null;
    currentAgentRow = {
      id: "agent-sec08",
      name: "SecAgent",
      authorityLevel: 0,
      isOmniscient: false,
    };

    toolRegistry.register(
      {
        id: "write_file",
        name: "write_file",
        displayName: "write_file",
        description: "test write",
        parameters: { type: "object", properties: { path: { type: "string" } } },
        category: "filesystem",
        sourceType: "native",
        dangerLevel: "moderate",
        authLevelRequired: 0,
        handler: writeHandler,
      },
      { overwrite: true },
    );
    toolRegistry.register(
      {
        id: "execute_bash",
        name: "execute_bash",
        displayName: "execute_bash",
        description: "test bash",
        parameters: { type: "object", properties: { command: { type: "string" } } },
        category: "execution",
        sourceType: "native",
        dangerLevel: "dangerous",
        authLevelRequired: 0,
        handler: bashHandler,
      },
      { overwrite: true },
    );

    vi.spyOn(workspaceGateMod, "getWorkspaceDb").mockResolvedValue({
      db: tenantDb,
      workspaceId: "ws-sec08",
    } as never);
    vi.spyOn(workspaceGateMod, "resolveWorkspaceLocalRoot").mockResolvedValue(null as never);
    vi.spyOn(skillsGate, "getResolvedToolsForAgent").mockResolvedValue([
      "write_file",
      "execute_bash",
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (origWriteDef) toolRegistry.register(origWriteDef, { overwrite: true });
    if (origBashDef) toolRegistry.register(origBashDef, { overwrite: true });
  });

  it("fails closed when fsPolicy.blockPaths is non-empty and resolveToolRoot throws", async () => {
    currentChannelFsPolicy = {
      requireApprovalFor: ["delete"],
      autoAllowPaths: [],
      blockPaths: ["secrets/"],
    };

    const res = await ToolExecutor.execute(
      "agent-sec08",
      "write_file",
      { path: "secrets/token.txt", content: "leaked" },
      { workspaceId: "ws-unresolvable-sec08", channelId: "ch-sec08", runId: "run-sec08" },
    );

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/cannot verify fsPolicy\.blockPaths/i);
    expect(writeHandler).not.toHaveBeenCalled();
  });

  it("runs fsPolicy DB lookup and approvalGate calls inside runWithDb(agentDb) for FS tools", async () => {
    vi.stubEnv("APPROVALS_ENABLED", "true");
    currentChannelFsPolicy = {
      requireApprovalFor: ["write"],
      autoAllowPaths: [],
      blockPaths: [],
    };
    const dbSeenInFindGrant: unknown[] = [];
    const dbSeenInCreateApproved: unknown[] = [];

    const dbMod = await import("../shared/config/database.js");
    vi.spyOn(approvalGate, "findReusableGrant").mockImplementation(async () => {
      dbSeenInFindGrant.push(dbMod.getDb());
      return { id: "grant-1", decidedBy: "operator-1" } as never;
    });
    vi.spyOn(approvalGate, "createApproved").mockImplementation(async () => {
      dbSeenInCreateApproved.push(dbMod.getDb());
      return {
        id: "appr-auto-1",
        decidedBy: "operator-1",
        riskClass: "medium",
      } as never;
    });

    const res = await ToolExecutor.execute(
      "agent-sec08",
      "write_file",
      { path: "notes/ok.txt", content: "hi" },
      { workspaceId: "ws-sec08", channelId: "ch-sec08", runId: "run-sec08" },
    );

    expect(res.success).toBe(true);
    expect(tenantDb.query.channelSettings.findFirst).toHaveBeenCalled();
    expect(ambientDb.query.channelSettings.findFirst).not.toHaveBeenCalled();
    expect(dbSeenInFindGrant).toEqual([tenantDb]);
    expect(dbSeenInCreateApproved).toEqual([tenantDb]);
  });

  it("runs execute_bash approvalGate lookup and pending wait inside runWithDb(agentDb)", async () => {
    vi.stubEnv("APPROVALS_ENABLED", "true");
    const dbSeenInFindGrant: unknown[] = [];
    const dbSeenInCreatePending: unknown[] = [];
    const dbSeenInGetById: unknown[] = [];

    const dbMod = await import("../shared/config/database.js");
    vi.spyOn(approvalGate, "findReusableGrant").mockImplementation(async () => {
      dbSeenInFindGrant.push(dbMod.getDb());
      return null;
    });
    vi.spyOn(approvalGate, "createPending").mockImplementation(async () => {
      dbSeenInCreatePending.push(dbMod.getDb());
      return { id: "pending-1" } as never;
    });
    vi.spyOn(approvalGate, "getById").mockImplementation(async () => {
      dbSeenInGetById.push(dbMod.getDb());
      return { id: "pending-1", status: "approved", decidedBy: "operator-1" } as never;
    });
    vi.spyOn(runsGate, "transition").mockResolvedValue(undefined as never);

    const res = await ToolExecutor.execute(
      "agent-sec08",
      "execute_bash",
      { command: "npm install left-pad" },
      { workspaceId: "ws-sec08", channelId: "ch-sec08", runId: "run-sec08" },
    );

    expect(res.success).toBe(true);
    expect(bashHandler).toHaveBeenCalledOnce();
    expect(dbSeenInFindGrant).toEqual([tenantDb]);
    expect(dbSeenInCreatePending).toEqual([tenantDb]);
    expect(dbSeenInGetById.length).toBeGreaterThanOrEqual(1);
    expect(dbSeenInGetById.every((d) => d === tenantDb)).toBe(true);
  });
});
