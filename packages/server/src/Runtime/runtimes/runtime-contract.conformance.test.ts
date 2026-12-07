import { describe, it, expect, afterEach, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { ConversationalRuntime } from "./conversational-runtime.js";
import { AgenticRuntime } from "./agentic-runtime.js";
import { CodingRuntime } from "./coding-runtime.js";
import { ResearchRuntime } from "./research-runtime.js";
import { SwarmRuntime } from "./swarm-runtime.js";
import { ProviderRegistry } from "../providers/provider-registry.js";
import { EventBroker } from "../../EventBroker/event-broker-gate.js";
import { agentGate } from "../../Agents/agent-gate.js";
import { skillsGate } from "../../Skills/skills-gate.js";
import { channelMountGate } from "../../ChannelMounts/channel-mount-gate.js";
import { setLocalStoreDirForTests, localStoreDirsForTests } from "../../shared/core/local-file.js";
import * as databaseMod from "../../shared/config/database.js";
import { createProviderHttpError } from "../providers/provider-errors.js";
import type { ContextPacket, HistoryMessage, IProviderAdapter, IRuntime, LLMRequest, LLMResponse } from "../types.js";

/**
 * §23 Conformance Requirement: every runtime — composed, forked, or dedicated —
 * must honor the same contract and the same cross-cutting behaviours. §23 calls
 * a runtime that behaves differently "a defect, not a design choice", so the
 * rule is asserted here rather than left to review.
 *
 * This suite is deliberately structural: it checks the properties that every
 * consumer depends on, not the behaviour of any one runtime. Behavioural
 * coverage lives in each runtime's own test file.
 */
const ALL_RUNTIMES: Array<[string, IRuntime]> = [
  ["conversational", new ConversationalRuntime()],
  ["agentic", new AgenticRuntime()],
  ["coding", new CodingRuntime()],
  ["research", new ResearchRuntime()],
  ["swarm", new SwarmRuntime()],
];

// §25: the reachability test below must ENABLE research/swarm to observe them,
// so it has to restore the flags it set. Leaking them into the rest of the
// worker would make later suites see a configuration the product does not ship.
const ORIGINAL_FLAGS = {
  RESEARCH_V1: process.env.RESEARCH_V1,
  SWARM_V1: process.env.SWARM_V1,
};

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_FLAGS)) {
    if (value === undefined) delete (process.env as Record<string, unknown>)[key];
    else (process.env as Record<string, string>)[key] = value;
  }
});

describe("§23 runtime contract conformance", () => {
  it("exposes exactly the five decided runtimes (§22)", () => {
    expect(ALL_RUNTIMES.map(([name]) => name).sort()).toEqual([
      "agentic",
      "coding",
      "conversational",
      "research",
      "swarm",
    ]);
  });

  it.each(ALL_RUNTIMES)("%s implements IRuntime (type + execute)", (_name, runtime) => {
    expect(typeof runtime.type).toBe("string");
    expect(typeof runtime.execute).toBe("function");
  });

  it.each(ALL_RUNTIMES)("%s declares a unique runtime type", (name, runtime) => {
    expect(runtime.type).toBe(name);
  });

  it("Auto can select every runtime the contract exposes (§25)", async () => {
    // Guards against the two lists drifting: a runtime added to the map but
    // unreachable from Auto would be a selection path that cannot reach it.
    const { RuntimeRouter } = await import("../runtime-router.js");
    const router = new RuntimeRouter();
    // NOTE: RESEARCH_V1 / SWARM_V1 default to FALSE, which rolls both runtimes
    // back to agentic. This test therefore asserts reachability under the
    // ENABLED configuration, not the shipped default — the default is a
    // deliberately narrower set. Restored by afterEach.
    process.env.RESEARCH_V1 = "true";
    process.env.SWARM_V1 = "true";
    const reachable = new Set<string>();
    for (const [mode] of [
      ["chat"],
      ["agentic"],
      ["coding"],
      ["research"],
    ] as const) {
      for (const level of [0, 1, 2, 3]) {
        reachable.add(
          router.route({
            agent: { id: "a", name: "A", authorityLevel: level } as never,
            interpreterOutput: {
              targets: [],
              mode: mode as never,
              executionHints: [],
              ambiguous: false,
              assumptions: [],
            },
          }),
        );
      }
    }
    reachable.add(router.route({ agent: { id: "a", name: "A", authorityLevel: 2 } as never }));
    for (const [name] of ALL_RUNTIMES) {
      expect(reachable.has(name), `${name} is not reachable from Auto`).toBe(true);
    }
  });

  // §34 honesty: with the SHIPPED defaults (RESEARCH_V1 / SWARM_V1 both false)
  // the reachable set is deliberately narrower — both roll back to agentic.
  // Stating that as a test keeps §34's "Auto can reach all five" claim from
  // being read as a default-configuration guarantee it never was.
  it("with the shipped defaults, research and swarm roll back to agentic (§23/§34)", async () => {
    const { RuntimeRouter } = await import("../runtime-router.js");
    const router = new RuntimeRouter();
    delete (process.env as Record<string, unknown>).RESEARCH_V1;
    delete (process.env as Record<string, unknown>).SWARM_V1;

    const research = router.decide({ agent: { id: "a", name: "A", authorityLevel: 1 } as never, explicitRuntime: "research" });
    expect(research.runtime).toBe("agentic");
    expect(research.reason).toBe("rollback");
    expect(research.rolledBackFrom).toBe("research");

    const swarm = router.decide({ agent: { id: "a", name: "A", authorityLevel: 2 } as never, explicitRuntime: "swarm" });
    expect(swarm.runtime).toBe("agentic");
    expect(swarm.reason).toBe("rollback");
    expect(swarm.rolledBackFrom).toBe("swarm");

    // The runtimes that ship enabled still reach their own engine.
    expect(router.route({ agent: { id: "a", name: "A", authorityLevel: 1 } as never, explicitRuntime: "coding" })).toBe("coding");
    expect(router.route({ agent: { id: "a", name: "A", authorityLevel: 1 } as never, explicitRuntime: "conversational" })).toBe("conversational");
  });

  it("the §26 result contract is exhaustive (compile-time)", () => {
    // `Exhaustive` requires EVERY key of RuntimeResult to be present in the
    // literal below. Dropping a field from the contract makes this fail to
    // compile, which is the point: consumers read these fields, so a silent
    // removal must break the build rather than surface as undefined at runtime.
    type Result = import("../types.js").RuntimeResult;
    type Exhaustive<T> = { [K in keyof Required<T>]: unknown };
    const sample: Exhaustive<Result> = {
      requestId: "r",
      agentId: "a",
      channelId: "c",
      finalResponse: "text",
      internalMonologue: undefined,
      toolCalls: undefined,
      memoryCandidates: undefined,
      artifacts: undefined,
      runtimeEvents: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      status: "completed",
    };
    expect(Object.keys(sample)).toContain("artifacts");
  });
});

describe("§23 behavioral runtime contract parity (agentic & coding)", () => {
  const PARITY_RUNTIMES = [
    ["agentic", () => new AgenticRuntime()],
    ["coding", () => new CodingRuntime()],
  ] as const;

  let providerCounter = 0;
  const tempDirs: string[] = [];

  afterEach(async () => {
    setLocalStoreDirForTests(null);
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function makeTempRoot(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "conformance-parity-"));
    tempDirs.push(dir);
    return dir;
  }

  function makePacket(
    runtimeType: "agentic" | "coding",
    provider: string,
    overrides: Partial<ContextPacket> = {},
  ): ContextPacket & { _modelConfig: Record<string, unknown> } {
    return {
      requestId: `req-${provider}`,
      agentId: "agent-conformance",
      agentName: "ConformanceAgent",
      authorityLevel: 1,
      channelId: "ch-conformance",
      workspaceId: "ws-conformance",
      systemPrompt: "You are a conformance test agent.",
      userInput: "Execute the requested task.",
      history: [],
      tools: [
        {
          name: "read_file",
          description: "Read a file.",
          inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
        {
          name: "write_file",
          description: "Write a file.",
          inputSchema: {
            type: "object",
            properties: { path: { type: "string" }, content: { type: "string" } },
            required: ["path", "content"],
          },
        },
        {
          name: "edit_file",
          description: "Edit a file.",
          inputSchema: {
            type: "object",
            properties: {
              path: { type: "string" },
              targetContent: { type: "string" },
              replacementContent: { type: "string" },
            },
            required: ["path", "targetContent", "replacementContent"],
          },
        },
        {
          name: "open_detail",
          description: "Expand a deferred capability or tool.",
          inputSchema: {
            type: "object",
            properties: { capability_id: { type: "string" }, tool_id: { type: "string" } },
          },
        },
        {
          name: "remember",
          description: "Write private agent memory.",
          inputSchema: { type: "object", properties: { hook: { type: "string" } } },
        },
      ],
      policies: {
        maxTokenBudget: 8000,
        maxIterations: 5,
        allowToolCalls: true,
        allowSpawn: false,
        allowDelegation: false,
        loopDetection: true,
        streamOutput: false,
      },
      metadata: {
        runtimeType,
        provider,
        modelName: "conformance-model",
        modelModuleId: "mod-conformance",
        startedAt: new Date(),
      },
      _modelConfig: {
        provider,
        modelName: "conformance-model",
        temperature: 0,
        maxOutputTokens: 1024,
      },
      ...overrides,
    };
  }

  function spyKernel(runtime: AgenticRuntime | CodingRuntime) {
    const kernel = (runtime as unknown as {
      kernel: {
        setAgentStatus: (...a: unknown[]) => Promise<void>;
        emitThinking: (...a: unknown[]) => void;
        persistMessage: (...a: unknown[]) => Promise<number>;
      };
    }).kernel;
    const statusSpy = vi.spyOn(kernel, "setAgentStatus").mockResolvedValue(undefined);
    const thinkingSpy = vi.spyOn(kernel, "emitThinking").mockImplementation(() => {});
    const persistSpy = vi.spyOn(kernel, "persistMessage").mockResolvedValue(1);
    return { statusSpy, thinkingSpy, persistSpy };
  }

  it.each(PARITY_RUNTIMES)(
    "%s: (1) pre-aborted and mid-tool AbortSignal -> status 'cancelled', zero final message persisted, preserves usage",
    async (runtimeType, createRuntime) => {
      // Sub-case A: pre-aborted
      {
        const provider = `conf-abort-pre-${runtimeType}-${++providerCounter}`;
        let calls = 0;
        const adapter: IProviderAdapter = {
          provider,
          supportsStreaming: false,
          supportsTools: true,
          async call(): Promise<LLMResponse> {
            calls++;
            return { content: "should not run", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, finishReason: "stop" };
          },
        };
        ProviderRegistry.register(adapter);

        const runtime = createRuntime();
        const { persistSpy } = spyKernel(runtime);
        const controller = new AbortController();
        controller.abort();

        const res = await runtime.execute(
          makePacket(runtimeType, provider, { abortSignal: controller.signal }),
          new EventBroker(),
        );

        expect(res.status).toBe("cancelled");
        expect(calls).toBe(0);
        const nonMonologuePersists = persistSpy.mock.calls.filter((c) => c[6] === false);
        expect(nonMonologuePersists).toHaveLength(0);
        expect(res.usage).toEqual({ promptTokens: 0, completionTokens: 0, totalTokens: 0 });
      }

      // Sub-case B: mid-tool abort after step 1 accumulates usage
      {
        const root = await makeTempRoot();
        await fs.writeFile(path.join(root, "note.txt"), "hello", "utf8");
        const provider = `conf-abort-mid-${runtimeType}-${++providerCounter}`;
        const controller = new AbortController();
        let step = 0;

        const adapter: IProviderAdapter = {
          provider,
          supportsStreaming: false,
          supportsTools: true,
          async call(): Promise<LLMResponse> {
            step++;
            if (step === 1) {
              return {
                content: "Reading note.",
                toolCalls: [{ id: "call_mid_1", name: "read_file", input: { path: "note.txt" } }],
                usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
                finishReason: "tool_use",
              };
            }
            return {
              content: "Should not reach step 2.",
              usage: { promptTokens: 100, completionTokens: 100, totalTokens: 200 },
              finishReason: "stop",
            };
          },
        };
        ProviderRegistry.register(adapter);

        vi.spyOn(channelMountGate, "effectiveRoot").mockResolvedValue({ path: root } as never);
        vi.spyOn(agentGate, "getById").mockResolvedValue({
          id: "agent-conformance",
          name: "ConformanceAgent",
          authorityLevel: 1,
          isOmniscient: false,
        } as never);
        vi.spyOn(skillsGate, "getResolvedToolsForAgent").mockImplementation(async () => {
          controller.abort();
          return ["read_file"];
        });

        const runtime = createRuntime();
        const { persistSpy } = spyKernel(runtime);

        const res = await runtime.execute(
          makePacket(runtimeType, provider, { abortSignal: controller.signal }),
          new EventBroker(),
        );

        expect(res.status).toBe("cancelled");
        expect(step).toBe(1);
        const nonMonologuePersists = persistSpy.mock.calls.filter((c) => c[6] === false);
        expect(nonMonologuePersists).toHaveLength(0);
        expect(res.usage).toEqual({ promptTokens: 11, completionTokens: 7, totalTokens: 18 });
      }
    },
  );

  it.each(PARITY_RUNTIMES)(
    "%s: (2) L3 agent calling remember is blocked at ToolExecutor (Invariant #4)",
    async (runtimeType, createRuntime) => {
      const provider = `conf-l3-mem-${runtimeType}-${++providerCounter}`;
      let step = 0;
      const adapter: IProviderAdapter = {
        provider,
        supportsStreaming: false,
        supportsTools: true,
        async call(): Promise<LLMResponse> {
          step++;
          if (step === 1) {
            return {
              content: "Attempting remember.",
              toolCalls: [{
                id: "call_mem_1",
                name: "remember",
                input: { hook: "h", brief: "b", observed: "o", interpreted: "i", futureRelevance: "f" },
              }],
              usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
              finishReason: "tool_use",
            };
          }
          return {
            content: "Completed without memory write.",
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
            finishReason: "stop",
          };
        },
      };
      ProviderRegistry.register(adapter);

      vi.spyOn(agentGate, "getById").mockResolvedValue({
        id: "agent-l3",
        name: "L3Worker",
        authorityLevel: 3,
        isOmniscient: false,
      } as never);
      vi.spyOn(skillsGate, "getResolvedToolsForAgent").mockResolvedValue(["remember"]);

      const runtime = createRuntime();
      spyKernel(runtime);

      const res = await runtime.execute(
        makePacket(runtimeType, provider, {
          agentId: "agent-l3",
          agentName: "L3Worker",
          authorityLevel: 3,
        }),
        new EventBroker(),
      );

      expect(res.status).toBe("completed");
      expect(res.toolCalls?.[0]?.success).toBe(false);
      expect(res.toolCalls?.[0]?.output).toMatch(/Stateless worker|§31/i);
    },
  );

  it.each(PARITY_RUNTIMES)(
    "%s: (3) write_file/edit_file enforces skill whitelist AND fsPolicy.blockPaths leaving disk untouched",
    async (runtimeType, createRuntime) => {
      const root = await makeTempRoot();
      const whitelistFile = path.join(root, "whitelist.txt");
      const blockedDir = path.join(root, "blocked_dir");
      await fs.mkdir(blockedDir, { recursive: true });
      const blockedFile = path.join(blockedDir, "secret.txt");
      await fs.writeFile(whitelistFile, "untouched-whitelist", "utf8");
      await fs.writeFile(blockedFile, "untouched-blocked", "utf8");

      const provider = `conf-fs-policy-${runtimeType}-${++providerCounter}`;
      let step = 0;
      const adapter: IProviderAdapter = {
        provider,
        supportsStreaming: false,
        supportsTools: true,
        async call(): Promise<LLMResponse> {
          step++;
          if (step === 1) {
            // Unauthorized edit_file (skill whitelist only allows read_file)
            return {
              content: "Trying unauthorized edit.",
              toolCalls: [{
                id: "call_wl_1",
                name: "edit_file",
                input: { path: "whitelist.txt", targetContent: "untouched", replacementContent: "pwned" },
              }],
              usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
              finishReason: "tool_use",
            };
          }
          if (step === 2) {
            // Authorized write_file, but target is inside fsPolicy.blockPaths
            return {
              content: "Trying blocked path write.",
              toolCalls: [{
                id: "call_bp_1",
                name: "write_file",
                input: { path: "blocked_dir/secret.txt", content: "overwritten" },
              }],
              usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
              finishReason: "tool_use",
            };
          }
          return {
            content: "Both writes blocked.",
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
            finishReason: "stop",
          };
        },
      };
      ProviderRegistry.register(adapter);

      vi.spyOn(channelMountGate, "effectiveRoot").mockResolvedValue({ path: root } as never);
      vi.spyOn(agentGate, "getById").mockResolvedValue({
        id: "agent-conformance",
        name: "ConformanceAgent",
        authorityLevel: 1,
        isOmniscient: false,
      } as never);

      // Step 1: only read_file authorized; Step 2: write_file authorized so fsPolicy.blockPaths is exercised
      let skillCall = 0;
      vi.spyOn(skillsGate, "getResolvedToolsForAgent").mockImplementation(async () => {
        skillCall++;
        return skillCall === 1 ? ["read_file"] : ["read_file", "write_file", "edit_file"];
      });

      vi.spyOn(databaseMod, "getDb").mockReturnValue({
        query: {
          workspaceSafetySettings: {
            findFirst: async () => ({
              fsPolicy: {
                requireApprovalFor: ["delete", "execute"],
                autoAllowPaths: [],
                blockPaths: ["blocked_dir"],
              },
            }),
          },
          channelSettings: {
            findFirst: async () => null,
          },
        },
      } as never);

      const runtime = createRuntime();
      spyKernel(runtime);

      const res = await runtime.execute(makePacket(runtimeType, provider), new EventBroker());

      expect(res.status).toBe("completed");
      expect(res.toolCalls).toHaveLength(2);
      expect(res.toolCalls?.[0]?.success).toBe(false);
      expect(res.toolCalls?.[0]?.output).toMatch(/Security breach/i);
      expect(res.toolCalls?.[1]?.success).toBe(false);
      expect(res.toolCalls?.[1]?.output).toMatch(/fsPolicy\.blockPaths|Safety DENY/i);
      expect(await fs.readFile(whitelistFile, "utf8")).toBe("untouched-whitelist");
      expect(await fs.readFile(blockedFile, "utf8")).toBe("untouched-blocked");
    },
  );

  it.each(PARITY_RUNTIMES)(
    "%s: (4) open_detail expands a deferred tool and the next step receives its schema and invokes it",
    async (runtimeType, createRuntime) => {
      const root = await makeTempRoot();
      await fs.writeFile(path.join(root, "alpha.ts"), "export const a = 1;", "utf8");
      const provider = `conf-expand-${runtimeType}-${++providerCounter}`;
      const toolNamesPerStep: string[][] = [];
      let step = 0;

      const adapter: IProviderAdapter = {
        provider,
        supportsStreaming: false,
        supportsTools: true,
        async call(_cfg, req: LLMRequest): Promise<LLMResponse> {
          step++;
          toolNamesPerStep.push((req.tools ?? []).map((t) => t.name));
          if (step === 1) {
            return {
              content: "Expanding list_directory.",
              toolCalls: [{ id: "call_exp_1", name: "open_detail", input: { tool_id: "list_directory" } }],
              usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
              finishReason: "tool_use",
            };
          }
          if (step === 2) {
            return {
              content: "Listing directory.",
              toolCalls: [{ id: "call_exp_2", name: "list_directory", input: { path: "." } }],
              usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
              finishReason: "tool_use",
            };
          }
          return {
            content: "Listed.",
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
            finishReason: "stop",
          };
        },
      };
      ProviderRegistry.register(adapter);

      vi.spyOn(channelMountGate, "effectiveRoot").mockResolvedValue({ path: root } as never);
      vi.spyOn(agentGate, "getById").mockResolvedValue({
        id: "agent-conformance",
        name: "ConformanceAgent",
        authorityLevel: 1,
        isOmniscient: false,
      } as never);
      vi.spyOn(skillsGate, "getResolvedToolsForAgent").mockResolvedValue(["open_detail", "list_directory"]);

      const runtime = createRuntime();
      spyKernel(runtime);

      const res = await runtime.execute(
        makePacket(runtimeType, provider, { runId: `run-expand-${runtimeType}-${providerCounter}` }),
        new EventBroker(),
      );

      expect(res.status).toBe("completed");
      expect(toolNamesPerStep[0]).not.toContain("list_directory");
      expect(toolNamesPerStep[1]).toContain("list_directory");
      expect(res.toolCalls).toHaveLength(2);
      expect(res.toolCalls?.[0]?.success).toBe(true);
      expect(res.toolCalls?.[1]?.toolName).toBe("list_directory");
      expect(res.toolCalls?.[1]?.success).toBe(true);
    },
  );

  it.each(PARITY_RUNTIMES)(
    "%s: (5) oversized tool output (>8KB) is clamped before the next LLM call",
    async (runtimeType, createRuntime) => {
      const root = await makeTempRoot();
      const bigContent = "X".repeat(12_000);
      await fs.writeFile(path.join(root, "big.txt"), bigContent, "utf8");

      const provider = `conf-clamp-${runtimeType}-${++providerCounter}`;
      let step = 0;
      let seenToolContent = "";

      const adapter: IProviderAdapter = {
        provider,
        supportsStreaming: false,
        supportsTools: true,
        async call(_cfg, req: LLMRequest): Promise<LLMResponse> {
          step++;
          if (step === 1) {
            return {
              content: "Reading big file.",
              toolCalls: [{ id: "call_big_1", name: "read_file", input: { path: "big.txt" } }],
              usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
              finishReason: "tool_use",
            };
          }
          const toolMsg = (req.history ?? []).find((m) => m.role === "tool");
          seenToolContent = toolMsg?.content ?? "";
          return {
            content: "Done reading.",
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
            finishReason: "stop",
          };
        },
      };
      ProviderRegistry.register(adapter);

      vi.spyOn(channelMountGate, "effectiveRoot").mockResolvedValue({ path: root } as never);
      vi.spyOn(agentGate, "getById").mockResolvedValue({
        id: "agent-conformance",
        name: "ConformanceAgent",
        authorityLevel: 1,
        isOmniscient: false,
      } as never);
      vi.spyOn(skillsGate, "getResolvedToolsForAgent").mockResolvedValue(["read_file"]);

      const runtime = createRuntime();
      spyKernel(runtime);

      const res = await runtime.execute(makePacket(runtimeType, provider), new EventBroker());

      expect(res.status).toBe("completed");
      expect(seenToolContent.length).toBeGreaterThan(0);
      expect(seenToolContent.length).toBeLessThanOrEqual(8200);
      expect(seenToolContent).toContain("[... output truncated");
    },
  );

  it.each(PARITY_RUNTIMES)(
    "%s: (6) tool:start and tool:complete carry matching callId, runId, and non-empty input/args",
    async (runtimeType, createRuntime) => {
      const root = await makeTempRoot();
      await fs.writeFile(path.join(root, "sample.txt"), "ok", "utf8");

      const provider = `conf-events-${runtimeType}-${++providerCounter}`;
      let step = 0;
      const adapter: IProviderAdapter = {
        provider,
        supportsStreaming: false,
        supportsTools: true,
        async call(): Promise<LLMResponse> {
          step++;
          if (step === 1) {
            return {
              content: "Reading sample.",
              toolCalls: [{ id: "call_evt_1", name: "read_file", input: { path: "sample.txt" } }],
              usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
              finishReason: "tool_use",
            };
          }
          return {
            content: "Done.",
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
            finishReason: "stop",
          };
        },
      };
      ProviderRegistry.register(adapter);

      vi.spyOn(channelMountGate, "effectiveRoot").mockResolvedValue({ path: root } as never);
      vi.spyOn(agentGate, "getById").mockResolvedValue({
        id: "agent-conformance",
        name: "ConformanceAgent",
        authorityLevel: 1,
        isOmniscient: false,
      } as never);
      vi.spyOn(skillsGate, "getResolvedToolsForAgent").mockResolvedValue(["read_file"]);

      const broker = new EventBroker();
      const emitSpy = vi.spyOn(broker, "emit");

      const runtime = createRuntime();
      spyKernel(runtime);

      const runId = `run-evt-${runtimeType}`;
      const res = await runtime.execute(makePacket(runtimeType, provider, { runId }), broker);

      expect(res.status).toBe("completed");

      const startEvents = emitSpy.mock.calls.filter(([evt]) => evt === "tool:start");
      const completeEvents = emitSpy.mock.calls.filter(([evt]) => evt === "tool:complete");

      expect(startEvents).toHaveLength(1);
      expect(completeEvents).toHaveLength(1);

      const startPayload = startEvents[0][1] as Record<string, unknown>;
      const completePayload = completeEvents[0][1] as Record<string, unknown>;

      expect(startPayload.callId).toBe("call_evt_1");
      expect(startPayload.runId).toBe(runId);
      expect(startPayload.input).toEqual({ path: "sample.txt" });

      expect(completePayload.callId).toBe("call_evt_1");
      expect(completePayload.runId).toBe(runId);
      expect(completePayload.success).toBe(true);
      if (completePayload.structuredToolCall) {
        expect((completePayload.structuredToolCall as Record<string, unknown>).args).toEqual({
          path: "sample.txt",
        });
      }
    },
  );

  it.each(PARITY_RUNTIMES)(
    "%s: (7) oversized tool output with runId spills full output to workspace .crowdos/tool-outputs/ and returns head+tail preview",
    async (runtimeType, createRuntime) => {
      const root = await makeTempRoot();
      const storeBase = await makeTempRoot();
      setLocalStoreDirForTests(storeBase);

      const bigContent = "HEAD_SIG_" + "A".repeat(12_000) + "_TAIL_SIG";
      await fs.writeFile(path.join(root, "spill.txt"), bigContent, "utf8");

      const provider = `conf-spill-${runtimeType}-${++providerCounter}`;
      let step = 0;
      let seenToolContent = "";

      const adapter: IProviderAdapter = {
        provider,
        supportsStreaming: false,
        supportsTools: true,
        async call(_cfg, req: LLMRequest): Promise<LLMResponse> {
          step++;
          if (step === 1) {
            return {
              content: "Reading spill file.",
              toolCalls: [{ id: "call_spill_1", name: "read_file", input: { path: "spill.txt" } }],
              usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
              finishReason: "tool_use",
            };
          }
          const toolMsg = (req.history ?? []).find((m) => m.role === "tool");
          seenToolContent = toolMsg?.content ?? "";
          return {
            content: "Spill handled.",
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
            finishReason: "stop",
          };
        },
      };
      ProviderRegistry.register(adapter);

      vi.spyOn(channelMountGate, "effectiveRoot").mockResolvedValue({ path: root } as never);
      vi.spyOn(agentGate, "getById").mockResolvedValue({
        id: "agent-conformance",
        name: "ConformanceAgent",
        authorityLevel: 1,
        isOmniscient: false,
      } as never);
      vi.spyOn(skillsGate, "getResolvedToolsForAgent").mockResolvedValue(["read_file"]);

      const runtime = createRuntime();
      spyKernel(runtime);

      const res = await runtime.execute(
        makePacket(runtimeType, provider, {
          workspaceId: "ws-spill-conf",
          runId: `run-spill-${runtimeType}`,
        }),
        new EventBroker(),
      );

      expect(res.status).toBe("completed");
      expect(seenToolContent.length).toBeLessThanOrEqual(8000);
      expect(seenToolContent).toContain("[... output truncated");
      expect(seenToolContent).toContain(".crowdos/tool-outputs/");
      expect(seenToolContent).toContain("HEAD_SIG_");
      expect(seenToolContent).toContain("_TAIL_SIG");

      const match = seenToolContent.match(/(\.crowdos\/tool-outputs\/[^\s)]+\.log)/);
      expect(match).not.toBeNull();
      const { crowdos } = localStoreDirsForTests("ws-spill-conf");
      const diskPath = path.join(crowdos, match![1].replace(/^\.crowdos\//, ""));
      const spilled = await fs.readFile(diskPath, "utf8");
      expect(spilled).toBe(bigContent);
    },
  );

  it.each(PARITY_RUNTIMES)(
    "%s: (8) doom-loop nudges on 3rd identical call and halts pre-dispatch on 4th repeat with status 'loop_detected'",
    async (runtimeType, createRuntime) => {
      const root = await makeTempRoot();
      await fs.writeFile(path.join(root, "loop.txt"), "loop-content", "utf8");

      const provider = `conf-loop-${runtimeType}-${++providerCounter}`;
      let step = 0;
      let sawNudgeOnStep4 = false;

      const adapter: IProviderAdapter = {
        provider,
        supportsStreaming: false,
        supportsTools: true,
        async call(_cfg, req: LLMRequest): Promise<LLMResponse> {
          step++;
          if (step === 4) {
            const toolMsgs = (req.history ?? []).filter((m) => m.role === "tool");
            sawNudgeOnStep4 = toolMsgs.some((m) => m.content.includes("[Loop detected:"));
          }
          return {
            content: `Step ${step}`,
            toolCalls: [{ id: `call_loop_${step}`, name: "read_file", input: { path: "loop.txt" } }],
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
            finishReason: "tool_use",
          };
        },
      };
      ProviderRegistry.register(adapter);

      vi.spyOn(channelMountGate, "effectiveRoot").mockResolvedValue({ path: root } as never);
      vi.spyOn(agentGate, "getById").mockResolvedValue({
        id: "agent-conformance",
        name: "ConformanceAgent",
        authorityLevel: 1,
        isOmniscient: false,
      } as never);
      vi.spyOn(skillsGate, "getResolvedToolsForAgent").mockResolvedValue(["read_file"]);

      const broker = new EventBroker();
      const emitSpy = vi.spyOn(broker, "emit");
      const runtime = createRuntime();
      spyKernel(runtime);

      const res = await runtime.execute(makePacket(runtimeType, provider), broker);

      expect(res.status).toBe("loop_detected");
      expect(sawNudgeOnStep4).toBe(true);
      expect(res.toolCalls).toHaveLength(3); // 4th duplicate call was halted pre-dispatch
      expect(res.runtimeEvents.some((e) => e.type === "loop:detected")).toBe(true);
      expect(emitSpy.mock.calls.filter(([evt]) => (evt as string) === "loop:detected")).toHaveLength(0);
      expect(res.usage.promptTokens).toBe(40);
      expect(res.usage.completionTokens).toBe(20);
      expect(res.usage.totalTokens).toBe(60);
    },
  );

  it.each(PARITY_RUNTIMES)(
    "%s: (9) preserves optional cacheReadTokens and cacheWriteTokens on RuntimeResult.usage",
    async (runtimeType, createRuntime) => {
      const provider = `conf-cache-usage-${runtimeType}-${++providerCounter}`;
      const adapter: IProviderAdapter = {
        provider,
        supportsStreaming: false,
        supportsTools: true,
        async call(): Promise<LLMResponse> {
          return {
            content: "Cached response.",
            usage: {
              promptTokens: 120,
              completionTokens: 30,
              totalTokens: 150,
              cacheReadTokens: 80,
              cacheWriteTokens: 20,
            } as LLMResponse["usage"],
            finishReason: "stop",
          };
        },
      };
      ProviderRegistry.register(adapter);

      const runtime = createRuntime();
      spyKernel(runtime);

      const res = await runtime.execute(makePacket(runtimeType, provider), new EventBroker());

      expect(res.status).toBe("completed");
      expect(res.usage).toEqual({
        promptTokens: 120,
        completionTokens: 30,
        totalTokens: 150,
        cacheReadTokens: 80,
        cacheWriteTokens: 20,
      });
    },
  );

  it.each(PARITY_RUNTIMES)(
    "%s: (10) reactive ProviderContextLengthError triggers compaction + 1 retry, persists compacted history across k+1/k+2, and accounts summarizer tokens",
    async (runtimeType, createRuntime) => {
      const root = await makeTempRoot();
      const storeBase = await makeTempRoot();
      setLocalStoreDirForTests(storeBase);
      await fs.writeFile(path.join(root, "step.txt"), "ok", "utf8");

      const provider = `conf-overflow-recover-${runtimeType}-${++providerCounter}`;
      let mainCalls = 0;
      let summarizerCalls = 0;
      const historyLengths: number[] = [];
      const sawSummaryFlags: boolean[] = [];

      const seedHistory: HistoryMessage[] = [
        { role: "user", content: "Earlier user turn 1", timestamp: new Date() },
        { role: "assistant", content: "Earlier assistant turn 1", isSelf: true, timestamp: new Date() },
        { role: "user", content: "Earlier user turn 2", timestamp: new Date() },
        { role: "assistant", content: "Earlier assistant turn 2", isSelf: true, timestamp: new Date() },
        { role: "user", content: "Earlier user turn 3", timestamp: new Date() },
        { role: "assistant", content: "Earlier assistant turn 3", isSelf: true, timestamp: new Date() },
      ];

      const adapter: IProviderAdapter = {
        provider,
        supportsStreaming: false,
        supportsTools: true,
        async call(_cfg, req: LLMRequest): Promise<LLMResponse> {
          if (req.systemPrompt.includes("You are a conversation context compactor.")) {
            summarizerCalls++;
            return {
              content: "## Goal\nRecover\n## Completed\nTurns 1-2\n## Files Touched\nstep.txt\n## Key Decisions\nCompact\n## Open Items\nContinue",
              usage: { promptTokens: 25, completionTokens: 15, totalTokens: 40 },
              finishReason: "stop",
            };
          }

          mainCalls++;
          const hist = req.history ?? [];
          historyLengths.push(hist.length);
          sawSummaryFlags.push(hist.some((m) => m.content.includes("[CONVERSATION COMPACTED SUMMARY]")));

          if (mainCalls === 1) {
            throw createProviderHttpError("TestAdapter", provider, 413, "payload too large");
          }
          if (mainCalls === 2) {
            return {
              content: "Step 1 recovered.",
              toolCalls: [{ id: "call_rec_1", name: "read_file", input: { path: "step.txt" } }],
              usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
              finishReason: "tool_use",
            };
          }
          if (mainCalls === 3) {
            return {
              content: "Step k+1.",
              toolCalls: [{ id: "call_rec_2", name: "read_file", input: { path: "step.txt" } }],
              usage: { promptTokens: 55, completionTokens: 10, totalTokens: 65 },
              finishReason: "tool_use",
            };
          }
          return {
            content: "Step k+2 completed.",
            usage: { promptTokens: 60, completionTokens: 12, totalTokens: 72 },
            finishReason: "stop",
          };
        },
      };
      ProviderRegistry.register(adapter);

      vi.spyOn(channelMountGate, "effectiveRoot").mockResolvedValue({ path: root } as never);
      vi.spyOn(agentGate, "getById").mockResolvedValue({
        id: "agent-conformance",
        name: "ConformanceAgent",
        authorityLevel: 1,
        isOmniscient: false,
      } as never);
      vi.spyOn(skillsGate, "getResolvedToolsForAgent").mockResolvedValue(["read_file"]);

      const runtime = createRuntime();
      spyKernel(runtime);

      const res = await runtime.execute(
        makePacket(runtimeType, provider, {
          workspaceId: "ws-overflow-conf",
          channelId: `ch-overflow-${runtimeType}`,
          history: seedHistory,
        }),
        new EventBroker(),
      );

      expect(res.status).toBe("completed");
      expect(mainCalls).toBe(4);
      expect(summarizerCalls).toBe(1);
      // Initial call had full uncompacted history; retry + k+1 + k+2 all carry the compacted summary
      expect(sawSummaryFlags).toEqual([false, true, true, true]);
      expect(historyLengths[1]).toBeLessThan(historyLengths[0]);
      expect(historyLengths[2]).toBeLessThan(historyLengths[0] + 2);
      expect(historyLengths[2]).toBeLessThanOrEqual(historyLengths[1] + 3);
      expect(historyLengths[3]).toBe(historyLengths[2] + 2);
      // Summarizer (25/15/40) + 3 successful main calls (50/10/60 + 55/10/65 + 60/12/72)
      expect(res.usage).toEqual({
        promptTokens: 190,
        completionTokens: 47,
        totalTokens: 237,
      });
    },
  );

  it.each(PARITY_RUNTIMES)(
    "%s: (11) reactive overflow retry is capped at max 1 retry per step and fails cleanly if retry also overflows",
    async (runtimeType, createRuntime) => {
      const storeBase = await makeTempRoot();
      setLocalStoreDirForTests(storeBase);

      const provider = `conf-overflow-cap-${runtimeType}-${++providerCounter}`;
      let mainCalls = 0;
      let summarizerCalls = 0;

      const seedHistory: HistoryMessage[] = [
        { role: "user", content: "Turn 1", timestamp: new Date() },
        { role: "assistant", content: "Reply 1", isSelf: true, timestamp: new Date() },
        { role: "user", content: "Turn 2", timestamp: new Date() },
        { role: "assistant", content: "Reply 2", isSelf: true, timestamp: new Date() },
        { role: "user", content: "Turn 3", timestamp: new Date() },
        { role: "assistant", content: "Reply 3", isSelf: true, timestamp: new Date() },
      ];

      const adapter: IProviderAdapter = {
        provider,
        supportsStreaming: false,
        supportsTools: true,
        async call(_cfg, req: LLMRequest): Promise<LLMResponse> {
          if (req.systemPrompt.includes("You are a conversation context compactor.")) {
            summarizerCalls++;
            return {
              content: "## Goal\nTest\n## Completed\nNone\n## Files Touched\nNone\n## Key Decisions\nNone\n## Open Items\nFail",
              usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
              finishReason: "stop",
            };
          }
          mainCalls++;
          throw createProviderHttpError("TestAdapter", provider, 400, "context_length_exceeded");
        },
      };
      ProviderRegistry.register(adapter);

      const runtime = createRuntime();
      spyKernel(runtime);

      const res = await runtime.execute(
        makePacket(runtimeType, provider, {
          workspaceId: "ws-overflow-cap",
          channelId: `ch-overflow-cap-${runtimeType}`,
          history: seedHistory,
        }),
        new EventBroker(),
      );

      expect(res.status).toBe("failed");
      expect(mainCalls).toBe(2);
      expect(summarizerCalls).toBe(1);
      expect(res.usage).toEqual({
        promptTokens: 20,
        completionTokens: 10,
        totalTokens: 30,
      });
    },
  );
});
