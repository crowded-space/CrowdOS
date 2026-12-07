import { describe, it, expect, vi, afterEach } from "vitest";
import {
  accountPromptTokens,
  enforcePerIterationBudget,
  estimateHistoryEntryTokens,
  estimateToolSchemaTokens,
  groupAtomicTurns,
  resolveEffectiveContextCap,
  resolvePacketContextCap,
  trimHistoryToCap,
} from "./context-budget.js";
import { ContextLimitMiddleware } from "./middlewares/context-limit-middleware.js";
import { skillsGate } from "../../Skills/skills-gate.js";
import type { ContextPacket, HistoryMessage } from "../types.js";

function msg(partial: Partial<HistoryMessage> & { content: string }): HistoryMessage {
  return { role: "user", timestamp: new Date(), ...partial } as HistoryMessage;
}

function basePacket(overrides: Partial<ContextPacket>): ContextPacket {
  return {
    requestId: "req-budget",
    agentId: "agent-1",
    agentName: "Budgeteer",
    authorityLevel: 3,
    channelId: "chan-1",
    workspaceId: "ws-1",
    userInput: "do the task",
    systemPrompt: "sys",
    history: [],
    policies: {
      maxTokenBudget: 8000,
      maxIterations: 10,
      allowToolCalls: true,
      allowSpawn: false,
      allowDelegation: false,
      loopDetection: true,
      streamOutput: false,
    },
    metadata: {
      runtimeType: "agentic",
      provider: "p",
      modelName: "m",
      modelModuleId: "mod",
      startedAt: new Date(),
    },
    ...overrides,
  } as ContextPacket;
}

describe("resolveEffectiveContextCap", () => {
  it("prefers agent cap over custom override over policy budget", () => {
    expect(resolveEffectiveContextCap({ agentContextTokenCap: 5000, customContextTokenCap: 6000, maxTokenBudget: 8000 })).toBe(5000);
    expect(resolveEffectiveContextCap({ customContextTokenCap: 6000, maxTokenBudget: 8000 })).toBe(6000);
    expect(resolveEffectiveContextCap({ maxTokenBudget: 8000 })).toBe(8000);
  });

  it("floors small caps at 1000 and returns null when nothing is set", () => {
    expect(resolveEffectiveContextCap({ maxTokenBudget: 10 })).toBe(1000);
    expect(resolveEffectiveContextCap({})).toBeNull();
  });
});

describe("estimateToolSchemaTokens", () => {
  it("counts serialized tool schemas", () => {
    const tools = [{ name: "t", description: "x".repeat(200), inputSchema: { type: "object" } }];
    expect(estimateToolSchemaTokens(tools)).toBeGreaterThan(0);
    expect(estimateToolSchemaTokens([])).toBe(0);
    expect(estimateToolSchemaTokens(undefined)).toBe(0);
  });
});

describe("accountPromptTokens", () => {
  it("mirrors RuntimeKernel preview prefixing exactly", () => {
    const preview = "P".repeat(40);
    const userInput = "U".repeat(36);
    const withPreview = accountPromptTokens({ systemPrompt: "", history: [], userPrompt: userInput, memoryPreviewBlock: preview });
    // preview(40) + "\n\n"(2) + user(36) = 78 chars -> ceil(78/4) = 20
    expect(withPreview.userPromptTokens).toBe(20);
    const withoutPreview = accountPromptTokens({ systemPrompt: "", history: [], userPrompt: userInput });
    expect(withoutPreview.userPromptTokens).toBe(9); // 36/4
  });

  it("includes tool schema tokens in the total", () => {
    const tools = [{ name: "t", description: "d".repeat(400), inputSchema: { type: "object" } }];
    const a = accountPromptTokens({ systemPrompt: "", history: [], userPrompt: "" });
    const b = accountPromptTokens({ systemPrompt: "", history: [], userPrompt: "", tools });
    expect(b.totalTokens - a.totalTokens).toBe(estimateToolSchemaTokens(tools));
  });
});

describe("trimHistoryToCap", () => {
  it("trims oldest OTHER entries first and keeps all SELF", () => {
    const history = [
      msg({ content: "o1".repeat(500), isSelf: false }),
      msg({ content: "s1".repeat(500), isSelf: true }),
      msg({ content: "o2".repeat(500), isSelf: false }),
      msg({ content: "s2".repeat(500), isSelf: true }),
    ];
    const fixed = 100;
    // total = fixed + 4*250 = 1100; cap 700 -> drop 400 -> drops o1,o2 (250 each)
    const result = trimHistoryToCap(history, { capTokens: 700, fixedTokens: fixed });
    expect(result.trimmed).toBe(true);
    expect(result.history.map((h) => h.content)).toEqual([history[1].content, history[3].content]);
    expect(result.removedCount).toBe(2);
  });

  it("falls back to oldest SELF only after OTHERs are gone, never dropping the last SELF turn", () => {
    const history = [
      msg({ content: "s-old".repeat(400), isSelf: true }),
      msg({ content: "s-last".repeat(400), isSelf: true }),
    ];
    // total = fixed 1000 + 2*600 = 2200; cap 650 -> drop s-old, keep s-last
    // even though the remaining total (1600) still exceeds the cap.
    const result = trimHistoryToCap(history, { capTokens: 650, fixedTokens: 1000 });
    expect(result.history).toHaveLength(1);
    expect(result.history[0].content).toBe(history[1].content);
    expect(result.totalTokensAfter).toBe(1000 + Math.ceil(2400 / 4));
    expect(result.totalTokensAfter).toBeGreaterThan(650); // last self kept despite overflow
  });

  it("returns the same array reference untouched when within budget", () => {
    const history = [msg({ content: "a" }), msg({ content: "b", isSelf: true })];
    const result = trimHistoryToCap(history, { capTokens: 1000, fixedTokens: 10 });
    expect(result.trimmed).toBe(false);
    expect(result.history).toBe(history);
  });

  it("counts tool-result turns as non-self (trimmable before any SELF turn)", () => {
    const history = [
      msg({ role: "assistant", content: "self".repeat(300), isSelf: true }),
      msg({ role: "tool", content: "tool-out".repeat(300), toolCallId: "c1" }),
    ];
    const result = trimHistoryToCap(history, { capTokens: 400, fixedTokens: 0 });
    expect(result.history.map((h) => h.role)).toEqual(["assistant"]);
    expect(result.history[0].isSelf).toBe(true);
  });
});

describe("enforcePerIterationBudget", () => {
  it("drops the memory preview when asked and keeps it on iteration 1", () => {
    const packet = basePacket({
      memoryPreviewBlock: "PREVIEW-BLOCK",
      policies: { maxTokenBudget: 8000, maxIterations: 10, allowToolCalls: true, allowSpawn: false, allowDelegation: false, loopDetection: true, streamOutput: false },
    });
    const first = enforcePerIterationBudget(packet, { iterationIndex: 1 });
    expect(first.memoryPreviewBlock).toBe("PREVIEW-BLOCK");
    const later = enforcePerIterationBudget(packet, { dropMemoryPreview: true, iterationIndex: 2 });
    expect(later.memoryPreviewBlock).toBeUndefined();
    expect((later.metadata as unknown as Record<string, unknown>).perIterationBudget).toMatchObject({ memoryPreviewDropped: true });
  });

  it("is a no-op passthrough for under-cap packets", () => {
    const packet = basePacket({});
    expect(enforcePerIterationBudget(packet, { iterationIndex: 3 })).toBe(packet);
  });

  it("trims appended history against the clamped policy cap", () => {
    const packet = basePacket({
      policies: { maxTokenBudget: 1100, maxIterations: 10, allowToolCalls: true, allowSpawn: false, allowDelegation: false, loopDetection: true, streamOutput: false },
      history: [
        msg({ content: "x".repeat(2400), isSelf: false }),
        msg({ content: "y".repeat(2400), isSelf: false }),
        msg({ content: "z".repeat(400), isSelf: true }),
      ],
    });
    const result = enforcePerIterationBudget(packet, { iterationIndex: 5 });
    expect(result).not.toBe(packet);
    expect(result.history).toHaveLength(2);
    expect(result.history.some((h) => h.isSelf)).toBe(true);
  });
});

describe("Stage 3: atomic tool-pair trimming, full token accounting & tenant scope", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("counts toolCalls, toolName, toolCallId, and thinkingBlocks in accountPromptTokens", () => {
    const plain = msg({ role: "assistant", content: "hi" });
    const rich = msg({
      role: "assistant",
      content: "hi",
      toolCalls: [{ id: "call_1", name: "read_file", input: { path: "a".repeat(200) } }],
      thinkingBlocks: [{ type: "thinking", thinking: "t".repeat(200), signature: "sig_123" }],
    });
    const a = accountPromptTokens({ systemPrompt: "", history: [plain], userPrompt: "" });
    const b = accountPromptTokens({ systemPrompt: "", history: [rich], userPrompt: "" });
    expect(estimateHistoryEntryTokens(rich)).toBeGreaterThan(estimateHistoryEntryTokens(plain));
    expect(b.totalTokens).toBeGreaterThan(a.totalTokens + 80);
  });

  it("groupAtomicTurns binds assistant(toolCalls) inseparably with its tool results", () => {
    const history: HistoryMessage[] = [
      msg({ role: "user", content: "check files", isSelf: false }),
      msg({
        role: "assistant",
        content: "",
        isSelf: true,
        toolCalls: [
          { id: "c1", name: "read_file", input: { path: "a.ts" } },
          { id: "c2", name: "read_file", input: { path: "b.ts" } },
        ],
      }),
      msg({ role: "tool", content: "contents-a", toolCallId: "c1", toolName: "read_file" }),
      msg({ role: "tool", content: "contents-b", toolCallId: "c2", toolName: "read_file" }),
    ];
    const groups = groupAtomicTurns(history);
    expect(groups.map((g) => ({ indices: g.indices, isSelf: g.isSelf }))).toEqual([
      { indices: [0], isSelf: false },
      { indices: [1, 2, 3], isSelf: true },
    ]);
  });

  it("trimHistoryToCap never splits an assistant(toolCalls) turn from its tool results", () => {
    const history: HistoryMessage[] = [
      msg({ role: "user", content: "u".repeat(400), isSelf: false }),
      msg({
        role: "assistant",
        content: "step1",
        isSelf: true,
        toolCalls: [{ id: "old_1", name: "read_file", input: { path: "old.ts" } }],
      }),
      msg({ role: "tool", content: "o".repeat(800), toolCallId: "old_1", toolName: "read_file" }),
      msg({
        role: "assistant",
        content: "step2",
        isSelf: true,
        toolCalls: [{ id: "new_1", name: "read_file", input: { path: "new.ts" } }],
      }),
      msg({ role: "tool", content: "n".repeat(800), toolCallId: "new_1", toolName: "read_file" }),
    ];
    // Cap forces Pass 1 (drops user turn) + Pass 2 (drops older tool group),
    // while keeping the newest self assistant(toolCalls) + its tool result intact.
    const result = trimHistoryToCap(history, { capTokens: 300, fixedTokens: 50 });
    expect(result.trimmed).toBe(true);
    expect(result.history.map((h) => ({ role: h.role, callId: h.toolCallId ?? h.toolCalls?.[0]?.id }))).toEqual([
      { role: "assistant", callId: "new_1" },
      { role: "tool", callId: "new_1" },
    ]);
  });

  it("ContextLimitMiddleware reserves notice tokens before trimming", async () => {
    const middleware = new ContextLimitMiddleware();
    const packet: any = {
      systemPromptBlocks: [{ id: "base", priority: 10, content: "s".repeat(1600) }],
      history: [
        msg({ content: "a".repeat(2400), isSelf: false }),
        msg({ content: "b".repeat(800), isSelf: false }),
        msg({ content: "c".repeat(400), isSelf: true }),
      ],
      userPrompt: "go",
      policies: { maxTokenBudget: 1000 },
      metadata: {},
      tools: [],
    };
    await middleware.process(packet, {
      agent: { id: "a1", name: "Agent", contextTokenCap: 1000 } as any,
      channelId: "ch-1",
      workspaceId: "ws-1",
      runtimeType: "agentic",
    } as any);
    expect(packet.systemPromptBlocks.some((b: any) => b.id === "context_limit_notice")).toBe(true);
    const finalTotal = accountPromptTokens({
      systemPrompt: packet.systemPromptBlocks.map((b: any) => b.content).join("\n\n"),
      history: packet.history,
      userPrompt: packet.userPrompt,
      tools: packet.tools,
    }).totalTokens;
    expect(finalTotal).toBeLessThanOrEqual(1000);
  });

  it("ToolSchemaMiddleware passes ctx.workspaceId to skillsGate.getResolvedToolsForAgent", async () => {
    await import("./context-pipeline-manager.js");
    const { ToolSchemaMiddleware } = await import("./middlewares/tool-schema-middleware.js");
    const spy = vi.spyOn(skillsGate, "getResolvedToolsForAgent").mockResolvedValue([]);
    const middleware = new ToolSchemaMiddleware();
    const packet: any = {
      systemPromptBlocks: [],
      history: [],
      userPrompt: "hi",
      policies: { maxTokenBudget: 8000 },
      metadata: {},
      tools: [],
    };
    await middleware.process(packet, {
      agent: { id: "agent-ws-test", name: "Scoped", authorityLevel: 1 } as any,
      channelId: "ch-1",
      workspaceId: "ws-tenant-42",
      runtimeType: "agentic",
    } as any);
    expect(spy).toHaveBeenCalledWith("agent-ws-test", "ws-tenant-42");
  });
});
