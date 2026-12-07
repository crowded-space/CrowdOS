import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { ContextAssembler } from "./context-assembler.js";
import { ContextPipelineManager } from "./context-pipeline-manager.js";
import { RuntimeKernel } from "./runtime-kernel.js";
import { ProviderRegistry } from "../providers/provider-registry.js";
import { EventBroker } from "../../EventBroker/event-broker-gate.js";
import { skillsGate } from "../../Skills/skills-gate.js";
import { setLocalStoreDirForTests } from "../../shared/core/local-file.js";
import type { IContextMiddleware, MutableContextPacket, ContextBuildContext } from "./context-types.js";
import type { ContextPacket, IProviderAdapter, LLMRequest, LLMResponse } from "../types.js";

describe("Stage 4A · Static/Volatile Prompt Framing & Kernel Forwarding", () => {
  const tempDirs: string[] = [];
  let providerCounter = 0;

  beforeEach(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "prompt-framing-"));
    tempDirs.push(dir);
    setLocalStoreDirForTests(dir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setLocalStoreDirForTests(null);
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  function makeAgent() {
    return {
      id: "agent-framing-1",
      name: "FramingAgent",
      title: "Senior Systems Engineer",
      authorityLevel: 1,
      species: "Crow",
      status: "idle" as const,
      memorySharingPolicy: "full" as const,
      modelModuleId: "mod-framing-1",
    } as any;
  }

  it("produces byte-identical static prefix across consecutive ContextAssembler.assemble calls with changing userInput and volatile context", async () => {
    vi.spyOn(skillsGate, "getAgentSkills").mockResolvedValue([]);
    vi.spyOn(skillsGate, "listMarkdownSummaries").mockResolvedValue([
      {
        id: "sk-deploy",
        name: "Deployment",
        topic: "kubernetes",
        category: "ops",
        description: "Deploy services to Kubernetes.",
      } as any,
    ]);

    const assembler = new ContextAssembler();
    const agent = makeAgent();
    const modelConfig = { provider: "custom", modelName: "test-model" };

    const packet1 = await assembler.assemble({
      agent,
      channelId: "ch-framing-1",
      workspaceId: "ws-framing-1",
      userInput: "Summarize the current architecture.",
      runtimeType: "agentic",
      modelConfig,
      operatorContext: { name: "Alice", tag: "alice", preference: "Be concise." },
    });

    const packet2 = await assembler.assemble({
      agent,
      channelId: "ch-framing-1",
      workspaceId: "ws-framing-1",
      userInput: "Now list the open action items for tomorrow.",
      runtimeType: "agentic",
      modelConfig,
      operatorContext: { name: "Bob", tag: "bob", preference: "Include detailed bullet points." },
    });

    expect(packet1.systemPromptStaticLength).toBeTypeOf("number");
    expect(packet1.systemPromptStaticLength!).toBeGreaterThan(0);
    expect(packet2.systemPromptStaticLength).toBe(packet1.systemPromptStaticLength);

    const staticPrefix1 = packet1.systemPrompt.slice(0, packet1.systemPromptStaticLength);
    const staticPrefix2 = packet2.systemPrompt.slice(0, packet2.systemPromptStaticLength);
    expect(staticPrefix1).toBe(staticPrefix2);

    // Volatile tails differ because operatorContext changed
    const volatileTail1 = packet1.systemPrompt.slice(packet1.systemPromptStaticLength);
    const volatileTail2 = packet2.systemPrompt.slice(packet2.systemPromptStaticLength);
    expect(volatileTail1).not.toBe(volatileTail2);
    expect(volatileTail1).toContain("Alice");
    expect(volatileTail2).toContain("Bob");
  });

  it("preserves CTX-2 precedence (safety_constraints < instruction_stack < identity_authority) at the start of static prefix", async () => {
    const pipeline = new ContextPipelineManager();

    // Inject an instruction_stack block and an early-priority volatile block
    // to verify static blocks always precede volatile blocks and keep CTX-2 order.
    class MockInstructionMiddleware implements IContextMiddleware {
      readonly name = "MockInstructionMiddleware";
      readonly priority = 15;
      async process(packet: MutableContextPacket, _ctx: ContextBuildContext): Promise<void> {
        packet.systemPromptBlocks.push({
          id: "instruction_stack",
          priority: 15,
          content: "[INSTRUCTION STACK]\nFollow workspace engineering standards.",
        });
      }
    }

    class EarlyVolatileMiddleware implements IContextMiddleware {
      readonly name = "EarlyVolatileMiddleware";
      readonly priority = 5;
      async process(packet: MutableContextPacket, _ctx: ContextBuildContext): Promise<void> {
        packet.systemPromptBlocks.push({
          id: "ephemeral_banner",
          priority: 5,
          content: "[EPHEMERAL BANNER]\nTurn-specific notice.",
          cacheTier: "volatile",
        });
      }
    }

    pipeline.use(new MockInstructionMiddleware());
    pipeline.use(new EarlyVolatileMiddleware());

    const compiled = await pipeline.assemble({
      agent: makeAgent(),
      channelId: "ch-ctx2",
      workspaceId: "ws-ctx2",
      userInput: "Check precedence.",
      runtimeType: "agentic",
      modelConfig: { provider: "custom", modelName: "test-model" },
    });

    const staticLen = (compiled as ContextPacket).systemPromptStaticLength ?? 0;
    expect(staticLen).toBeGreaterThan(0);

    const staticPrefix = compiled.systemPrompt.slice(0, staticLen);
    const volatileTail = compiled.systemPrompt.slice(staticLen);

    const idxSafety = staticPrefix.indexOf("[SAFETY INVARIANTS & CONSTRAINTS]");
    const idxInstr = staticPrefix.indexOf("[INSTRUCTION STACK]");
    const idxIdentity = staticPrefix.indexOf("You are @FramingAgent");

    expect(idxSafety).toBeGreaterThanOrEqual(0);
    expect(idxInstr).toBeGreaterThan(idxSafety);
    expect(idxIdentity).toBeGreaterThan(idxInstr);

    expect(staticPrefix).not.toContain("[EPHEMERAL BANNER]");
    expect(volatileTail).toContain("[EPHEMERAL BANNER]");
  });

  it("moves active_skills into the volatile tail when a markdown skill is lexically triggered", async () => {
    vi.spyOn(skillsGate, "getAgentSkills").mockResolvedValue([]);
    vi.spyOn(skillsGate, "listMarkdownSummaries").mockResolvedValue([
      {
        id: "sk-k8s",
        name: "Kubernetes",
        topic: "kubernetes",
        category: "ops",
        description: "Manage k8s clusters.",
      } as any,
    ]);
    vi.spyOn(skillsGate, "getMarkdownSkill").mockResolvedValue({
      id: "sk-k8s",
      name: "Kubernetes",
      category: "ops",
      body: "Always verify namespace before kubectl apply.",
    } as any);

    const assembler = new ContextAssembler();
    const agent = makeAgent();
    const modelConfig = { provider: "custom", modelName: "test-model" };

    // Untriggered: active_skills stays in static prefix
    const untriggered = await assembler.assemble({
      agent,
      channelId: "ch-skill",
      workspaceId: "ws-skill",
      userInput: "Write a unit test for the parser.",
      runtimeType: "agentic",
      modelConfig,
    });

    const untriggeredStatic = untriggered.systemPrompt.slice(0, untriggered.systemPromptStaticLength);
    expect(untriggeredStatic).toContain("[AVAILABLE SKILLS - expand on demand]");
    expect(untriggeredStatic).not.toContain("Always verify namespace before kubectl apply.");

    // Triggered: active_skills moves to volatile tail
    const triggered = await assembler.assemble({
      agent,
      channelId: "ch-skill",
      workspaceId: "ws-skill",
      userInput: "Deploy this service to kubernetes.",
      runtimeType: "agentic",
      modelConfig,
    });

    const triggeredStatic = triggered.systemPrompt.slice(0, triggered.systemPromptStaticLength);
    const triggeredVolatile = triggered.systemPrompt.slice(triggered.systemPromptStaticLength);

    expect(triggeredStatic).not.toContain("[ACTIVE SPECIALIZED SKILLS]");
    expect(triggeredStatic).not.toContain("Always verify namespace before kubectl apply.");
    expect(triggeredVolatile).toContain("[ACTIVE SPECIALIZED SKILLS]");
    expect(triggeredVolatile).toContain("Always verify namespace before kubectl apply.");
  });

  it("RuntimeKernel.callLLM forwards systemPromptStaticLength and promptCacheKey in both non-streaming and streaming paths", async () => {
    const provider = `framing-kernel-test-${++providerCounter}`;
    const capturedRequests: LLMRequest[] = [];

    const adapter: IProviderAdapter = {
      provider,
      supportsStreaming: true,
      supportsTools: true,
      async call(_cfg, request, onChunk): Promise<LLMResponse> {
        capturedRequests.push(request);
        if (onChunk) {
          onChunk({ content: "streamed-ok", isThoughts: false });
        }
        return {
          content: "ok",
          usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
          finishReason: "stop",
        };
      },
    };
    ProviderRegistry.register(adapter);

    const kernel = new RuntimeKernel({ persistMessages: false });
    const broker = new EventBroker();

    const basePacket: ContextPacket & { _modelConfig: Record<string, unknown> } = {
      requestId: "req-kernel-1",
      agentId: "agent-k1",
      agentName: "KernelAgent",
      authorityLevel: 1,
      channelId: "ch-k1",
      workspaceId: "ws-k1",
      userInput: "Hello",
      systemPrompt: "STATIC_PART\n\nVOLATILE_PART",
      systemPromptStaticLength: 11,
      history: [],
      tools: [],
      policies: {
        maxTokenBudget: 4000,
        maxIterations: 3,
        allowToolCalls: true,
        allowSpawn: false,
        allowDelegation: false,
        loopDetection: true,
        streamOutput: false,
      },
      metadata: {
        runtimeType: "agentic",
        provider,
        modelName: "test-model",
        modelModuleId: "mod-k1",
        startedAt: new Date(),
      },
      _modelConfig: {
        provider,
        modelName: "test-model",
      },
    };

    // Non-streaming call
    await kernel.callLLM(basePacket, broker);
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0].systemPromptStaticLength).toBe(11);
    expect(capturedRequests[0].promptCacheKey).toBe("ws-k1:agent-k1:ch-k1");

    // Streaming call
    await kernel.callLLM(
      {
        ...basePacket,
        policies: { ...basePacket.policies, streamOutput: true },
      },
      broker,
    );
    expect(capturedRequests).toHaveLength(2);
    expect(capturedRequests[1].systemPromptStaticLength).toBe(11);
    expect(capturedRequests[1].promptCacheKey).toBe("ws-k1:agent-k1:ch-k1");
  });
});
