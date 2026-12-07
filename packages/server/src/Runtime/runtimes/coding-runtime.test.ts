import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { CodingRuntime } from './coding-runtime.js';
import { ProviderRegistry } from '../providers/provider-registry.js';
import { EventBroker } from '../../EventBroker/event-broker-gate.js';
import { getDb } from '../../shared/config/database.js';
import type { ContextPacket, IProviderAdapter, LLMRequest, LLMResponse } from '../types.js';

describe('CodingRuntime with Pi-Core Integration', () => {
  let tempDir: string;
  let broker: EventBroker;
  let runtime: CodingRuntime;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'coding-runtime-test-'));
    broker = new EventBroker();
    runtime = new CodingRuntime();
  });

  afterEach(async () => {
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // cleanup
    }
  });

  it('should execute coding tasks, parse tool calls, and invoke guarded file tools', async () => {
    // Needs a seeded dev DB (record or env URL); local-first boots skip.
    if (!process.env.DATABASE_URL) {
      console.warn('Skipping CodingRuntime DB integration test: no DATABASE_URL.');
      return;
    }
    const db = getDb();
    const existingChannel = await db.query.channels.findFirst();
    const existingAgent = await db.query.agents.findFirst();

    if (!existingChannel || !existingAgent) {
      console.warn('Skipping CodingRuntime DB integration test: no seeded channel or agent.');
      return;
    }

    const testFile = path.join(tempDir, 'index.ts');
    await fs.writeFile(testFile, 'export const greeting = "hi";', 'utf8');

    let callCount = 0;

    // Register a mock provider adapter
    const mockProvider: IProviderAdapter = {
      provider: 'custom-coding-test',
      supportsStreaming: true,
      supportsTools: true,
      async call(_config, _req: LLMRequest, onChunk): Promise<LLMResponse> {
        callCount++;
        if (callCount === 1) {
          const thoughts = 'Planning to inspect file.';
          onChunk?.({ isThoughts: true, content: thoughts });
          return {
            content: 'Let me read the code.',
            thoughts,
            toolCalls: [{
              id: 'call_test_1',
              name: 'read_file',
              input: { path: testFile.replace(/\\/g, '/') },
            }],
            usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
            finishReason: 'tool_use',
          };
        }

        onChunk?.({ isThoughts: false, content: 'File has been inspected and verified.' });
        return {
          content: 'File has been inspected and verified.',
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          finishReason: 'stop',
        };
      },
    };

    ProviderRegistry.register(mockProvider);

    const mockPacket: ContextPacket & { _modelConfig: any } = {
      requestId: 'req-001',
      agentId: existingAgent.id,
      agentName: existingAgent.name,
      authorityLevel: existingAgent.authorityLevel ?? 3,
      channelId: existingChannel.id,
      workspaceId: (existingAgent as any).workspaceId || 'ws-default',
      systemPrompt: 'You are an autonomous senior coding agent.',
      userInput: `Please inspect the code in ${testFile}`,
      history: [],
      policies: {
        maxTokenBudget: 4000,
        maxIterations: 5,
        allowToolCalls: true,
        allowSpawn: false,
        allowDelegation: false,
        loopDetection: true,
        streamOutput: true,
      },
      metadata: {
        runtimeType: 'coding',
        provider: 'custom-coding-test',
        modelName: 'test-code-model',
        modelModuleId: 'mod-01',
        startedAt: new Date(),
      },
      _modelConfig: {
        provider: 'custom-coding-test',
        modelName: 'test-code-model',
        temperature: 0.1,
        maxOutputTokens: 2048,
      },
    };

    const result = await runtime.execute(mockPacket, broker);

    expect(result).toBeDefined();
    expect(result.status).toBe('completed');
    expect(callCount).toBe(2);
    expect(result.toolCalls?.length).toBeGreaterThanOrEqual(1);
    expect(result.finalResponse).toBe('File has been inspected and verified.');
  });

  it('edit_file handles CRLF files and preserves $& / $$ replacement literals', async () => {
    const crlfFile = path.join(tempDir, 'crlf.ts');
    await fs.writeFile(crlfFile, 'line1\r\nconst x = "old";\r\nline3\r\n', 'utf8');

    let callCount = 0;
    const mockProvider: IProviderAdapter = {
      provider: 'custom-coding-crlf-test',
      supportsStreaming: true,
      supportsTools: true,
      async call(_config, _req: LLMRequest, onChunk): Promise<LLMResponse> {
        callCount++;
        if (callCount === 1) {
          return {
            content: 'Editing file.',
            toolCalls: [{
              id: 'call_edit_1',
              name: 'edit_file',
              input: {
                path: 'crlf.ts',
                targetContent: 'line1\nconst x = "old";',
                replacementContent: 'line1\nconst x = "$& $$1";',
              },
            }],
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
            finishReason: 'tool_use',
          };
        }
        onChunk?.({ isThoughts: false, content: 'Edited.' });
        return {
          content: 'Edited.',
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          finishReason: 'stop',
        };
      },
    };
    ProviderRegistry.register(mockProvider);

    const { channelMountGate } = await import('../../ChannelMounts/channel-mount-gate.js');
    const { agentGate } = await import('../../Agents/agent-gate.js');
    const { skillsGate } = await import('../../Skills/skills-gate.js');
    const mountSpy = vi.spyOn(channelMountGate, 'effectiveRoot').mockResolvedValue({ path: tempDir } as any);
    const agentSpy = vi.spyOn(agentGate, 'getById').mockResolvedValue({
      id: 'agent-crlf',
      name: 'Coder',
      authorityLevel: 3,
      isOmniscient: false,
    } as any);
    const skillsSpy = vi.spyOn(skillsGate, 'getResolvedToolsForAgent').mockResolvedValue([
      'read_file',
      'edit_file',
      'write_file',
    ] as any);

    const kernel = (runtime as any).kernel;
    const statusSpy = vi.spyOn(kernel, 'setAgentStatus').mockResolvedValue(undefined);
    const thinkingSpy = vi.spyOn(kernel, 'emitThinking').mockImplementation(() => {});
    const persistSpy = vi.spyOn(kernel, 'persistMessage').mockResolvedValue(1);

    try {
      const result = await runtime.execute({
        requestId: 'req-crlf-1',
        agentId: 'agent-crlf',
        agentName: 'Coder',
        authorityLevel: 3,
        channelId: 'ch-crlf',
        workspaceId: 'ws-crlf',
        systemPrompt: 'sys',
        userInput: 'edit crlf.ts',
        history: [],
        policies: {
          maxTokenBudget: 4000,
          maxIterations: 5,
          allowToolCalls: true,
          allowSpawn: false,
          allowDelegation: false,
          loopDetection: true,
          streamOutput: true,
        },
        metadata: {
          runtimeType: 'coding',
          provider: 'custom-coding-crlf-test',
          modelName: 'test-code-model',
          modelModuleId: 'mod-01',
          startedAt: new Date(),
        },
        _modelConfig: {
          provider: 'custom-coding-crlf-test',
          modelName: 'test-code-model',
          temperature: 0.1,
          maxOutputTokens: 2048,
        },
      } as any, broker);

      expect(result.status).toBe('completed');
      const updated = await fs.readFile(crlfFile, 'utf8');
      expect(updated).toBe('line1\r\nconst x = "$& $$1";\r\nline3\r\n');
    } finally {
      mountSpy.mockRestore();
      agentSpy.mockRestore();
      skillsSpy.mockRestore();
      statusSpy.mockRestore();
      thinkingSpy.mockRestore();
      persistSpy.mockRestore();
    }
  });

  it('(a) unauthorized edit_file is blocked by ToolExecutor leaving file untouched on disk', async () => {
    const targetFile = path.join(tempDir, 'protected.ts');
    await fs.writeFile(targetFile, 'export const safe = true;\n', 'utf8');

    let callCount = 0;
    const mockProvider: IProviderAdapter = {
      provider: 'custom-coding-unauth-test',
      supportsStreaming: true,
      supportsTools: true,
      async call(): Promise<LLMResponse> {
        callCount++;
        if (callCount === 1) {
          return {
            content: 'Attempting edit.',
            toolCalls: [{
              id: 'call_unauth_1',
              name: 'edit_file',
              input: {
                path: 'protected.ts',
                targetContent: 'safe = true',
                replacementContent: 'safe = false',
              },
            }],
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
            finishReason: 'tool_use',
          };
        }
        return {
          content: 'Blocked as expected.',
          usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          finishReason: 'stop',
        };
      },
    };
    ProviderRegistry.register(mockProvider);

    const { channelMountGate } = await import('../../ChannelMounts/channel-mount-gate.js');
    const { agentGate } = await import('../../Agents/agent-gate.js');
    const { skillsGate } = await import('../../Skills/skills-gate.js');
    const mountSpy = vi.spyOn(channelMountGate, 'effectiveRoot').mockResolvedValue({ path: tempDir } as any);
    const agentSpy = vi.spyOn(agentGate, 'getById').mockResolvedValue({
      id: 'agent-unauth',
      name: 'ReaderOnly',
      authorityLevel: 2,
      isOmniscient: false,
    } as any);
    const skillsSpy = vi.spyOn(skillsGate, 'getResolvedToolsForAgent').mockResolvedValue(['read_file'] as any);

    const kernel = (runtime as any).kernel;
    const statusSpy = vi.spyOn(kernel, 'setAgentStatus').mockResolvedValue(undefined);
    const thinkingSpy = vi.spyOn(kernel, 'emitThinking').mockImplementation(() => {});
    const persistSpy = vi.spyOn(kernel, 'persistMessage').mockResolvedValue(1);

    try {
      const result = await runtime.execute({
        requestId: 'req-unauth-1',
        agentId: 'agent-unauth',
        agentName: 'ReaderOnly',
        authorityLevel: 2,
        channelId: 'ch-unauth',
        workspaceId: 'ws-unauth',
        systemPrompt: 'sys',
        userInput: 'edit protected.ts',
        history: [],
        policies: {
          maxTokenBudget: 4000,
          maxIterations: 5,
          allowToolCalls: true,
          allowSpawn: false,
          allowDelegation: false,
          loopDetection: true,
          streamOutput: true,
        },
        metadata: {
          runtimeType: 'coding',
          provider: 'custom-coding-unauth-test',
          modelName: 'test-code-model',
          modelModuleId: 'mod-01',
          startedAt: new Date(),
        },
        _modelConfig: {
          provider: 'custom-coding-unauth-test',
          modelName: 'test-code-model',
        },
      } as any, broker);

      expect(result.status).toBe('completed');
      expect(result.toolCalls?.[0]?.success).toBe(false);
      expect(await fs.readFile(targetFile, 'utf8')).toBe('export const safe = true;\n');
    } finally {
      mountSpy.mockRestore();
      agentSpy.mockRestore();
      skillsSpy.mockRestore();
      statusSpy.mockRestore();
      thinkingSpy.mockRestore();
      persistSpy.mockRestore();
    }
  });

  it('(b) L3 agent calling remember is blocked at ToolExecutor (Invariant #4)', async () => {
    let callCount = 0;
    const mockProvider: IProviderAdapter = {
      provider: 'custom-coding-l3-mem-test',
      supportsStreaming: true,
      supportsTools: true,
      async call(): Promise<LLMResponse> {
        callCount++;
        if (callCount === 1) {
          return {
            content: 'Remembering.',
            toolCalls: [{
              id: 'call_mem_1',
              name: 'remember',
              input: { hook: 'h', brief: 'b', observed: 'o', interpreted: 'i', futureRelevance: 'f' },
            }],
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
            finishReason: 'tool_use',
          };
        }
        return {
          content: 'Done.',
          usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          finishReason: 'stop',
        };
      },
    };
    ProviderRegistry.register(mockProvider);

    const kernel = (runtime as any).kernel;
    const statusSpy = vi.spyOn(kernel, 'setAgentStatus').mockResolvedValue(undefined);
    const thinkingSpy = vi.spyOn(kernel, 'emitThinking').mockImplementation(() => {});
    const persistSpy = vi.spyOn(kernel, 'persistMessage').mockResolvedValue(1);

    try {
      const result = await runtime.execute({
        requestId: 'req-l3-mem',
        agentId: 'agent-l3-mem',
        agentName: 'L3Worker',
        authorityLevel: 3,
        channelId: 'ch-l3',
        workspaceId: 'ws-l3',
        systemPrompt: 'sys',
        userInput: 'remember this',
        history: [],
        policies: {
          maxTokenBudget: 4000,
          maxIterations: 5,
          allowToolCalls: true,
          allowSpawn: false,
          allowDelegation: false,
          loopDetection: true,
          streamOutput: true,
        },
        metadata: {
          runtimeType: 'coding',
          provider: 'custom-coding-l3-mem-test',
          modelName: 'test-code-model',
          modelModuleId: 'mod-01',
          startedAt: new Date(),
        },
        _modelConfig: {
          provider: 'custom-coding-l3-mem-test',
          modelName: 'test-code-model',
        },
      } as any, broker);

      expect(result.status).toBe('completed');
      expect(result.toolCalls?.[0]?.success).toBe(false);
      expect(result.toolCalls?.[0]?.output).toMatch(/Stateless worker|L3/i);
    } finally {
      statusSpy.mockRestore();
      thinkingSpy.mockRestore();
      persistSpy.mockRestore();
    }
  });

  it('(c) resumeContext.completedCallIds skips re-execution', async () => {
    let callCount = 0;
    const mockProvider: IProviderAdapter = {
      provider: 'custom-coding-resume-test',
      supportsStreaming: true,
      supportsTools: true,
      async call(): Promise<LLMResponse> {
        callCount++;
        if (callCount === 1) {
          return {
            content: 'Running tool.',
            toolCalls: [{
              id: 'call_already_done',
              name: 'write_file',
              input: { path: 'should_not_write.ts', content: 'nope' },
            }],
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
            finishReason: 'tool_use',
          };
        }
        return {
          content: 'Resumed.',
          usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          finishReason: 'stop',
        };
      },
    };
    ProviderRegistry.register(mockProvider);

    const { toolsGate } = await import('../../Tools/tools-gate.js');
    const execBatchSpy = vi.spyOn(toolsGate, 'executeBatch');

    const kernel = (runtime as any).kernel;
    const statusSpy = vi.spyOn(kernel, 'setAgentStatus').mockResolvedValue(undefined);
    const thinkingSpy = vi.spyOn(kernel, 'emitThinking').mockImplementation(() => {});
    const persistSpy = vi.spyOn(kernel, 'persistMessage').mockResolvedValue(1);

    try {
      const result = await runtime.execute({
        requestId: 'req-resume',
        agentId: 'agent-resume',
        agentName: 'Coder',
        authorityLevel: 1,
        channelId: 'ch-resume',
        workspaceId: 'ws-resume',
        systemPrompt: 'sys',
        userInput: 'resume',
        history: [],
        resumeContext: { watermarkSeq: 1, completedCallIds: ['call_already_done'] },
        policies: {
          maxTokenBudget: 4000,
          maxIterations: 5,
          allowToolCalls: true,
          allowSpawn: false,
          allowDelegation: false,
          loopDetection: true,
          streamOutput: true,
        },
        metadata: {
          runtimeType: 'coding',
          provider: 'custom-coding-resume-test',
          modelName: 'test-code-model',
          modelModuleId: 'mod-01',
          startedAt: new Date(),
        },
        _modelConfig: {
          provider: 'custom-coding-resume-test',
          modelName: 'test-code-model',
        },
      } as any, broker);

      expect(result.status).toBe('completed');
      expect(execBatchSpy).not.toHaveBeenCalled();
      expect(result.toolCalls?.[0]?.success).toBe(true);
      expect(result.toolCalls?.[0]?.output).toContain('skipped re-execution');
    } finally {
      execBatchSpy.mockRestore();
      statusSpy.mockRestore();
      thinkingSpy.mockRestore();
      persistSpy.mockRestore();
    }
  });

  it('(d) allowToolCalls: false withholds tools from the model', async () => {
    let seenToolsCount = -1;
    const mockProvider: IProviderAdapter = {
      provider: 'custom-coding-notools-test',
      supportsStreaming: true,
      supportsTools: true,
      async call(_cfg, req: LLMRequest): Promise<LLMResponse> {
        seenToolsCount = req.tools?.length ?? 0;
        return {
          content: 'No tools needed.',
          usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          finishReason: 'stop',
        };
      },
    };
    ProviderRegistry.register(mockProvider);

    const kernel = (runtime as any).kernel;
    const statusSpy = vi.spyOn(kernel, 'setAgentStatus').mockResolvedValue(undefined);
    const thinkingSpy = vi.spyOn(kernel, 'emitThinking').mockImplementation(() => {});
    const persistSpy = vi.spyOn(kernel, 'persistMessage').mockResolvedValue(1);

    try {
      const result = await runtime.execute({
        requestId: 'req-notools',
        agentId: 'agent-notools',
        agentName: 'Coder',
        authorityLevel: 1,
        channelId: 'ch-notools',
        workspaceId: 'ws-notools',
        systemPrompt: 'sys',
        userInput: 'hi',
        history: [],
        policies: {
          maxTokenBudget: 4000,
          maxIterations: 5,
          allowToolCalls: false,
          allowSpawn: false,
          allowDelegation: false,
          loopDetection: true,
          streamOutput: true,
        },
        metadata: {
          runtimeType: 'coding',
          provider: 'custom-coding-notools-test',
          modelName: 'test-code-model',
          modelModuleId: 'mod-01',
          startedAt: new Date(),
        },
        _modelConfig: {
          provider: 'custom-coding-notools-test',
          modelName: 'test-code-model',
        },
      } as any, broker);

      expect(result.status).toBe('completed');
      expect(seenToolsCount).toBe(0);
    } finally {
      statusSpy.mockRestore();
      thinkingSpy.mockRestore();
      persistSpy.mockRestore();
    }
  });

  it('(e) producedArtifacts is populated from write_file when runId is set', async () => {
    let callCount = 0;
    const mockProvider: IProviderAdapter = {
      provider: 'custom-coding-artifacts-test',
      supportsStreaming: true,
      supportsTools: true,
      async call(): Promise<LLMResponse> {
        callCount++;
        if (callCount === 1) {
          return {
            content: 'Writing file.',
            toolCalls: [{
              id: 'call_write_art',
              name: 'write_file',
              input: { path: 'hello.txt', content: 'hello world' },
            }],
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
            finishReason: 'tool_use',
          };
        }
        return {
          content: 'Written.',
          usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          finishReason: 'stop',
        };
      },
    };
    ProviderRegistry.register(mockProvider);

    const { channelMountGate } = await import('../../ChannelMounts/channel-mount-gate.js');
    const { agentGate } = await import('../../Agents/agent-gate.js');
    const { skillsGate } = await import('../../Skills/skills-gate.js');
    const { artifactsGate } = await import('../../Artifacts/artifacts-gate.js');
    const { runsGate } = await import('../../Runs/runs-gate.js');

    const mountSpy = vi.spyOn(channelMountGate, 'effectiveRoot').mockResolvedValue({ path: tempDir } as any);
    const agentSpy = vi.spyOn(agentGate, 'getById').mockResolvedValue({
      id: 'agent-art',
      name: 'Coder',
      authorityLevel: 1,
      isOmniscient: false,
    } as any);
    const skillsSpy = vi.spyOn(skillsGate, 'getResolvedToolsForAgent').mockResolvedValue(['write_file'] as any);
    const artSpy = vi.spyOn(artifactsGate, 'create').mockResolvedValue({ id: 'art-123', path: 'hello.txt' } as any);
    const compSpy = vi.spyOn(runsGate, 'addCompensation').mockResolvedValue(undefined as any);
    const touchSpy = vi.spyOn(runsGate, 'touchCheckpoint').mockResolvedValue(undefined as any);

    const kernel = (runtime as any).kernel;
    const statusSpy = vi.spyOn(kernel, 'setAgentStatus').mockResolvedValue(undefined);
    const thinkingSpy = vi.spyOn(kernel, 'emitThinking').mockImplementation(() => {});
    const persistSpy = vi.spyOn(kernel, 'persistMessage').mockResolvedValue(2);

    try {
      const result = await runtime.execute({
        requestId: 'req-art',
        runId: 'run-art-1',
        agentId: 'agent-art',
        agentName: 'Coder',
        authorityLevel: 1,
        channelId: 'ch-art',
        workspaceId: 'ws-art',
        systemPrompt: 'sys',
        userInput: 'write hello.txt',
        history: [],
        policies: {
          maxTokenBudget: 4000,
          maxIterations: 5,
          allowToolCalls: true,
          allowSpawn: false,
          allowDelegation: false,
          loopDetection: true,
          streamOutput: true,
        },
        metadata: {
          runtimeType: 'coding',
          provider: 'custom-coding-artifacts-test',
          modelName: 'test-code-model',
          modelModuleId: 'mod-01',
          startedAt: new Date(),
        },
        _modelConfig: {
          provider: 'custom-coding-artifacts-test',
          modelName: 'test-code-model',
        },
      } as any, broker);

      expect(result.status).toBe('completed');
      expect(result.artifacts).toEqual([{ id: 'art-123', type: 'file', persisted: true }]);
    } finally {
      mountSpy.mockRestore();
      agentSpy.mockRestore();
      skillsSpy.mockRestore();
      artSpy.mockRestore();
      compSpy.mockRestore();
      touchSpy.mockRestore();
      statusSpy.mockRestore();
      thinkingSpy.mockRestore();
      persistSpy.mockRestore();
    }
  });
});
