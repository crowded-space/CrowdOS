import { describe, expect, it, vi, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const h = vi.hoisted(() => ({
  wsRoot: "",
  wsBlockPaths: [] as string[],
}));

vi.mock("../shared/config/database.js", () => ({
  getDb: () => ({
    query: {
      agents: {
        findFirst: async () => ({
          id: "agent-1",
          name: "AgentOne",
          authorityLevel: 1,
          isOmniscient: false,
        }),
      },
      workspaceSafetySettings: {
        findFirst: async () => ({
          workspaceId: "ws-1",
          fsPolicy: { blockPaths: h.wsBlockPaths },
        }),
      },
      channelSettings: {
        findFirst: async () => null,
      },
    },
  }),
  runWithDb: (_db: unknown, fn: () => unknown) => fn(),
  isDatabaseConfigured: () => true,
  isConnectionError: () => false,
  isNoDatabaseError: () => false,
}));

vi.mock("../Skills/skills-gate.js", () => ({
  skillsGate: {
    getResolvedToolsForAgent: async () => ["write_file"],
  },
}));

vi.mock("../ChannelMounts/channel-mount-gate.js", () => ({
  channelMountGate: {
    effectiveRoot: async () => ({ rootPath: h.wsRoot, zone: "A" }),
  },
}));

vi.mock("./tool-root.js", () => ({
  resolveToolRoot: async () => h.wsRoot,
}));

import { ToolExecutor } from "./tool-executor.js";
import { toolRegistry } from "./tool-registry.js";

let dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe("WP-4 fsPolicy workspace blockPaths without channelId", () => {
  it("enforces workspaceSafetySettings.fsPolicy.blockPaths even when channelId is absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crowdos-fspolicy-"));
    dirs.push(dir);
    mkdirSync(join(dir, "protected"), { recursive: true });
    h.wsRoot = dir;
    h.wsBlockPaths = ["protected"];

    const existing = toolRegistry.get("write_file");
    expect(existing).toBeTruthy();

    const res = await ToolExecutor.execute(
      "agent-1",
      "write_file",
      { path: "protected/secret.txt", content: "x" },
      { workspaceId: "ws-1" },
    );

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/hits fsPolicy\.blockPaths/);
  });
});
