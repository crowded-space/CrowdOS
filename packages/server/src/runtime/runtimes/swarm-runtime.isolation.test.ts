import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.__SOCKET_FAKE_DB__ = "1";
});

import { AgenticRuntime } from "./agentic-runtime.js";
import { CodingRuntime } from "./coding-runtime.js";
import { ResearchRuntime } from "./research-runtime.js";
import { SwarmRuntime } from "./swarm-runtime.js";
import { ContextAssembler } from "../kernel/context-assembler.js";
import { ProviderRegistry } from "../providers/provider-registry.js";
import { ProviderAbortError } from "../providers/provider-errors.js";
import { EventBroker } from "../../event-broker/event-broker-gate.js";
import { swarmGate } from "../../swarm/swarm-gate.js";
import { agentGate } from "../../agents/agent-gate.js";
import { moduleGate } from "../../modules/module-gate.js";
import { skillsGate } from "../../skills/skills-gate.js";
import { searchProviderGate } from "../../search-providers/search-provider-gate.js";
import {
  expandedToolSchemas,
  recordToolExpansion,
  resetToolExpansionsForTests,
} from "../../shared/core/tool-expansion-registry.js";
import type { ContextPacket, IProviderAdapter } from "../types.js";

function makePacket(
  runtimeType: ContextPacket["metadata"]["runtimeType"],
  provider: string,
  overrides: Partial<ContextPacket> = {},
): ContextPacket & { _modelConfig: Record<string, unknown> } {
  return {
    requestId: `req-${runtimeType}-iso`,
    runId: `run-${runtimeType}-parent`,
    agentId: "agent-orch",
    agentName: "Orchestrator",
    authorityLevel: runtimeType === "swarm" ? 2 : 1,
    channelId: "ch-iso",
    workspaceId: "ws-iso",
    userInput: "run task",
    systemPrompt: "You are a helpful agent.",
    history: [],
    policies: {
      maxTokenBudget: 4000,
      maxIterations: 5,
      allowToolCalls: true,
      allowSpawn: true,
      allowDelegation: true,
      loopDetection: false,
      streamOutput: false,
    },
    metadata: {
      runtimeType,
      provider,
      modelName: "iso-model",
      modelModuleId: "mod-iso",
      startedAt: new Date(),
    },
    _modelConfig: {
      provider,
      modelName: "iso-model",
      temperature: 0.1,
      maxOutputTokens: 512,
    },
    ...overrides,
  } as ContextPacket & { _modelConfig: Record<string, unknown> };
}

describe("BUG-08 · Runtime usage accounting & Swarm worker runId isolation", () => {
  let broker: EventBroker;

  beforeEach(async () => {
    broker = new EventBroker();
    resetToolExpansionsForTests();
    const dbMod = await import("../../shared/config/database.js");
    const testDb = (dbMod as unknown as {
      __socketTestDb?: {
        store: Record<string, Array<Record<string, unknown>>>;
        reset(): void;
      };
    }).__socketTestDb;
    if (testDb) {
      testDb.reset();
      testDb.store.channels.push({ id: "ch-iso", name: "iso", workspaceId: "ws-iso" });
      testDb.store.agents.push(
        { id: "agent-orch", name: "Orchestrator", authorityLevel: 2, status: "idle", memorySharingPolicy: "full" },
        { id: "worker-a", name: "Worker-A", authorityLevel: 3, status: "idle", modelModuleId: "mod-worker", memorySharingPolicy: "none" },
        { id: "worker-b", name: "Worker-B", authorityLevel: 3, status: "idle", modelModuleId: "mod-worker", memorySharingPolicy: "none" },
      );
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetToolExpansionsForTests();
  });

  it("AgenticRuntime preserves accumulated totalUsage in buildFailedResult on error and abort (§5.5)", async () => {
    vi.spyOn(skillsGate, "getResolvedToolsForAgent").mockResolvedValue(["remember"]);
    let errorCall = 0;
    const errProvider: IProviderAdapter = {
      provider: "iso-agentic-err",
      supportsStreaming: false,
      supportsTools: true,
      async call() {
        errorCall += 1;
        if (errorCall === 1) {
          return {
            content: "",
            toolCalls: [{ id: "tc-1", name: "nonexistent_probe_tool", input: {} }],
            usage: { promptTokens: 40, completionTokens: 15, totalTokens: 55 },
            finishReason: "tool_use",
          };
        }
        throw new Error("provider fatal error");
      },
    };
    ProviderRegistry.register(errProvider);

    const runtime = new AgenticRuntime({ persistMemories: false });
    const failedRes = await runtime.execute(makePacket("agentic", "iso-agentic-err"), broker);
    expect(failedRes.status).toBe("failed");
    expect(failedRes.usage).toEqual({ promptTokens: 40, completionTokens: 15, totalTokens: 55 });

    const abortController = new AbortController();
    let abortCall = 0;
    const abortProvider: IProviderAdapter = {
      provider: "iso-agentic-abort",
      supportsStreaming: false,
      supportsTools: true,
      async call() {
        abortCall += 1;
        if (abortCall === 1) {
          return {
            content: "",
            toolCalls: [{ id: "tc-2", name: "nonexistent_probe_tool", input: {} }],
            usage: { promptTokens: 30, completionTokens: 10, totalTokens: 40 },
            finishReason: "tool_use",
          };
        }
        abortController.abort();
        throw new ProviderAbortError("aborted");
      },
    };
    ProviderRegistry.register(abortProvider);

    const cancelledRes = await runtime.execute(
      makePacket("agentic", "iso-agentic-abort", { abortSignal: abortController.signal }),
      broker,
    );
    expect(cancelledRes.status).toBe("cancelled");
    expect(cancelledRes.usage).toEqual({ promptTokens: 30, completionTokens: 10, totalTokens: 40 });
  });

  it("CodingRuntime preserves accumulated totalUsage on error and abort (§5.5)", async () => {
    let errTurn = 0;
    const errCodingProvider: IProviderAdapter = {
      provider: "iso-coding-err",
      supportsStreaming: false,
      supportsTools: true,
      async call() {
        errTurn += 1;
        if (errTurn === 1) {
          return {
            content: "",
            toolCalls: [{ id: "c-1", name: "read_file", input: { path: "missing.txt" } }],
            usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
            finishReason: "tool_use",
          };
        }
        throw new Error("coding provider down");
      },
    };
    ProviderRegistry.register(errCodingProvider);

    const runtime = new CodingRuntime({ persistMemories: false });
    const failedRes = await runtime.execute(makePacket("coding", "iso-coding-err"), broker);
    expect(failedRes.status).toBe("failed");
    expect(failedRes.usage).toEqual({ promptTokens: 50, completionTokens: 20, totalTokens: 70 });

    const abortController = new AbortController();
    let abortTurn = 0;
    const abortCodingProvider: IProviderAdapter = {
      provider: "iso-coding-abort",
      supportsStreaming: false,
      supportsTools: true,
      async call() {
        abortTurn += 1;
        if (abortTurn === 1) {
          return {
            content: "",
            toolCalls: [{ id: "c-2", name: "read_file", input: { path: "missing.txt" } }],
            usage: { promptTokens: 22, completionTokens: 8, totalTokens: 30 },
            finishReason: "tool_use",
          };
        }
        abortController.abort();
        throw new ProviderAbortError("user stopped coding run");
      },
    };
    ProviderRegistry.register(abortCodingProvider);

    const cancelledRes = await runtime.execute(
      makePacket("coding", "iso-coding-abort", { abortSignal: abortController.signal }),
      broker,
    );
    expect(cancelledRes.status).toBe("cancelled");
    expect(cancelledRes.usage).toEqual({ promptTokens: 22, completionTokens: 8, totalTokens: 30 });
  });

  it("ResearchRuntime skips synthesis on post-subrun abort and preserves decomposition usage (§5.5)", async () => {
    const abortController = new AbortController();
    let calls = 0;
    const resProvider: IProviderAdapter = {
      provider: "iso-research-abort",
      supportsStreaming: false,
      supportsTools: false,
      async call() {
        calls += 1;
        return {
          content: JSON.stringify(["sub-q-1", "sub-q-2"]),
          usage: { promptTokens: 25, completionTokens: 10, totalTokens: 35 },
          finishReason: "stop",
        };
      },
    };
    ProviderRegistry.register(resProvider);
    vi.spyOn(searchProviderGate, "search").mockImplementation(async () => {
      abortController.abort();
      return [];
    });

    const runtime = new ResearchRuntime({ persistMemories: false });
    const res = await runtime.execute(
      makePacket("research", "iso-research-abort", {
        userInput: "compare benchmarks",
        abortSignal: abortController.signal,
      }),
      broker,
    );

    expect(calls).toBe(1);
    expect(res.status).toBe("cancelled");
    expect(res.usage).toEqual({ promptTokens: 25, completionTokens: 10, totalTokens: 35 });
  });

  it("SwarmRuntime assigns distinct per-worker runIds, prevents sibling clearToolExpansions wipes, and skips aggregate/verify on abort with preserved usage", async () => {
    vi.stubEnv("SWARM_V1", "true");
    const roster = [
      { id: "agent-orch", name: "Orchestrator", authorityLevel: 2, status: "idle", modelModuleId: "mod-worker" },
      { id: "worker-a", name: "Worker-A", authorityLevel: 3, status: "idle", modelModuleId: "mod-worker" },
      { id: "worker-b", name: "Worker-B", authorityLevel: 3, status: "idle", modelModuleId: "mod-worker" },
    ];
    vi.spyOn(agentGate, "list").mockResolvedValue(roster as never);
    vi.spyOn(agentGate, "getById").mockImplementation(async (id: string) =>
      (roster.find((a) => a.id === id) ?? null) as never,
    );
    vi.spyOn(moduleGate.model, "get").mockResolvedValue({
      provider: "iso-swarm",
      modelName: "iso-model",
      temperature: 0.1,
      maxOutputTokens: 512,
    } as never);
    vi.spyOn(swarmGate, "deleteByRun").mockResolvedValue(undefined as never);
    vi.spyOn(swarmGate, "createTasks").mockResolvedValue([] as never);
    const aggSpy = vi.spyOn(swarmGate, "aggregate");
    const verifySpy = vi.spyOn(swarmGate, "verify");

    const workerRunIds = new Map<string, string>();
    const origAssemble = ContextAssembler.prototype.assemble;
    vi.spyOn(ContextAssembler.prototype, "assemble").mockImplementation(async function (this: ContextAssembler, input) {
      const assembled = await origAssemble.call(this, input);
      workerRunIds.set(input.agent.id, assembled.runId ?? "");
      return assembled;
    });

    const abortController = new AbortController();
    let releaseWorkerB!: () => void;
    const workerBWait = new Promise<void>((r) => { releaseWorkerB = r; });
    let markBothAssembled!: () => void;
    const bothAssembled = new Promise<void>((r) => { markBothAssembled = r; });

    let workerAStarted = false;
    let workerBStarted = false;
    let schemasSeenInWorkerB: string[] = [];

    const swarmProvider: IProviderAdapter = {
      provider: "iso-swarm",
      supportsStreaming: false,
      supportsTools: false,
      async call(_cfg, req) {
        const text = `${req.systemPrompt}\n${req.userPrompt}`;
        if (text.includes("subtask-alpha")) {
          workerAStarted = true;
          if (workerBStarted) markBothAssembled();
          await bothAssembled;
          // Seed an expanded schema for sibling worker-b BEFORE worker-a exits & clears its own runId
          const runB = workerRunIds.get("worker-b")!;
          recordToolExpansion(runB, "cap.b", [
            { name: "b_only_tool", description: "b", inputSchema: { type: "object" } },
          ]);
          setTimeout(() => releaseWorkerB(), 25);
          return {
            content: "alpha done",
            usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 },
            finishReason: "stop",
          };
        }
        if (text.includes("subtask-beta")) {
          workerBStarted = true;
          if (workerAStarted) markBothAssembled();
          await workerBWait;
          const runB = workerRunIds.get("worker-b")!;
          schemasSeenInWorkerB = expandedToolSchemas(runB).map((s) => s.name);
          abortController.abort();
          return {
            content: "beta done",
            usage: { promptTokens: 60, completionTokens: 15, totalTokens: 75 },
            finishReason: "stop",
          };
        }
        return {
          content: JSON.stringify({
            tasks: [
              { id: "t-a", dependsOn: [], assigneeTemplate: "worker-a", goal: "subtask-alpha" },
              { id: "t-b", dependsOn: [], assigneeTemplate: "worker-b", goal: "subtask-beta" },
            ],
          }),
          usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
          finishReason: "stop",
        };
      },
    };
    ProviderRegistry.register(swarmProvider);

    const swarmRuntime = new SwarmRuntime({ persistMemories: false });
    const res = await swarmRuntime.execute(
      makePacket("swarm", "iso-swarm", {
        runId: "run-swarm-parent",
        abortSignal: abortController.signal,
      }),
      broker,
    );

    const runA = workerRunIds.get("worker-a");
    const runB = workerRunIds.get("worker-b");
    expect(runA).toBeTruthy();
    expect(runB).toBeTruthy();
    expect(runA).not.toBe("run-swarm-parent");
    expect(runB).not.toBe("run-swarm-parent");
    expect(runA).not.toBe(runB);
    expect(schemasSeenInWorkerB).toEqual(["b_only_tool"]);

    expect(aggSpy).not.toHaveBeenCalled();
    expect(verifySpy).not.toHaveBeenCalled();
    expect(res.status).toBe("cancelled");
    expect(res.usage).toEqual({ promptTokens: 200, completionTokens: 45, totalTokens: 245 });
  });
});
