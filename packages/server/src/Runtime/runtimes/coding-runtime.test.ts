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
    const mountSpy = vi.spyOn(channelMountGate, 'effectiveRoot').mockResolvedValue({ path: tempDir } as any);

    const kernel = (runtime as any).kernel;
    vi.spyOn(kernel, 'setAgentStatus').mockResolvedValue(undefined);
    vi.spyOn(kernel, 'emitThinking').mockImplementation(() => {});
    vi.spyOn(kernel, 'persistMessage').mockResolvedValue(1);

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
    }
  });
});
