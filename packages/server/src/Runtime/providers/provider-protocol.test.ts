import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnthropicAdapter } from './anthropic-adapter.js';
import { GoogleAdapter } from './google-adapter.js';
import { OpenAIAdapter } from './open-ai-adapter.js';
import { callOpenAIResponses } from './openai-responses.js';
import { AgenticRuntime } from '../runtimes/agentic-runtime.js';
import { ProviderRegistry } from './provider-registry.js';
import { EventBroker } from '../../EventBroker/event-broker-gate.js';
import { toolsGate } from '../../Tools/tools-gate.js';
import type { ContextPacket, IProviderAdapter, LLMRequest, LLMResponse } from '../types.js';

const encoder = new TextEncoder();

function sseStream(events: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(encoder.encode(evt));
      }
      controller.close();
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Stage 1 · Multi-turn wire protocol & thinking continuity', () => {
  it('AnthropicAdapter coalesces parallel tool_results into one user turn, omits repeated userPrompt, and round-trips thinking signatures', async () => {
    const capturedBodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}'));
        capturedBodies.push(body);
        if (capturedBodies.length === 1) {
          return {
            ok: true,
            status: 200,
            body: sseStream([
              'data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n',
              'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
              'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"plan step"}}\n\n',
              'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_abc123"}}\n\n',
              'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_1","name":"read_file"}}\n\n',
              'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.ts\\"}"}}\n\n',
              'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu_2","name":"read_file"}}\n\n',
              'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{bad json"}}\n\n',
              'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":15}}\n\n',
            ]),
          } as unknown as Response;
        }
        return {
          ok: true,
          status: 200,
          body: sseStream([
            'data: {"type":"message_start","message":{"usage":{"input_tokens":20}}}\n\n',
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"text","text":"truncated"}}\n\n',
            'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":5}}\n\n',
          ]),
        } as unknown as Response;
      }),
    );

    const adapter = new AnthropicAdapter();
    const res1 = await adapter.call(
      { provider: 'anthropic', modelName: 'claude-sonnet-4-5', apiKey: 'test', thinkingLevel: 'low' },
      { systemPrompt: 'sys', userPrompt: 'inspect files', history: [] },
      () => {},
    );

    expect(res1.thinkingBlocks).toEqual([
      { type: 'thinking', thinking: 'plan step', signature: 'sig_abc123' },
    ]);
    expect(res1.toolCalls?.[0].input).toEqual({ path: 'a.ts' });
    expect(res1.toolCalls?.[1].parseError).toBeTruthy();

    const res2 = await adapter.call(
      { provider: 'anthropic', modelName: 'claude-sonnet-4-5', apiKey: 'test', thinkingLevel: 'low' },
      {
        systemPrompt: 'sys',
        userPrompt: 'inspect files',
        history: [
          { role: 'user', content: 'inspect files', timestamp: new Date() },
          {
            role: 'assistant',
            content: '',
            toolCalls: res1.toolCalls,
            thinkingBlocks: res1.thinkingBlocks,
            timestamp: new Date(),
          },
          { role: 'tool', toolCallId: 'tu_1', toolName: 'read_file', content: 'ok1', timestamp: new Date() },
          { role: 'tool', toolCallId: 'tu_2', toolName: 'read_file', content: 'err2', timestamp: new Date() },
        ],
      },
      () => {},
    );

    expect(res2.finishReason).toBe('max_tokens');
    const sent2 = capturedBodies[1];
    expect(sent2.messages).toHaveLength(3);
    expect(sent2.messages[1].content[0]).toEqual({
      type: 'thinking',
      thinking: 'plan step',
      signature: 'sig_abc123',
    });
    expect(sent2.messages[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tu_1', content: 'ok1' },
        { type: 'tool_result', tool_use_id: 'tu_2', content: 'err2' },
      ],
    });
  });

  it('GoogleAdapter coalesces parallel functionResponse parts, sets includeThoughts, and round-trips thoughtSignature', async () => {
    const capturedBodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}'));
        capturedBodies.push(body);
        if (capturedBodies.length === 1) {
          return {
            ok: true,
            status: 200,
            body: sseStream([
              'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"thinking..."},{"functionCall":{"name":"read_file","args":{"path":"x.ts"}},"thoughtSignature":"gsig_1"}]}}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":8,"totalTokenCount":20}}\n\n',
            ]),
          } as unknown as Response;
        }
        return {
          ok: true,
          status: 200,
          body: sseStream([
            'data: {"candidates":[{"content":{"parts":[{"text":"cut off"}]},"finishReason":"MAX_TOKENS"}],"usageMetadata":{"promptTokenCount":18,"candidatesTokenCount":4,"totalTokenCount":22}}\n\n',
          ]),
        } as unknown as Response;
      }),
    );

    const adapter = new GoogleAdapter();
    const res1 = await adapter.call(
      { provider: 'google', modelName: 'gemini-2.5-flash', apiKey: 'test', thinkingLevel: 'medium' },
      { systemPrompt: 'sys', userPrompt: 'go', history: [] },
      () => {},
    );

    expect(capturedBodies[0].generationConfig.thinkingConfig).toEqual({
      thinkingLevel: 'medium',
    });
    expect(res1.toolCalls?.[0].thoughtSignature).toBe('gsig_1');

    const res2 = await adapter.call(
      { provider: 'google', modelName: 'gemini-2.5-flash', apiKey: 'test', thinkingLevel: 'medium' },
      {
        systemPrompt: 'sys',
        userPrompt: 'go',
        history: [
          { role: 'user', content: 'go', timestamp: new Date() },
          { role: 'assistant', content: '', toolCalls: res1.toolCalls, timestamp: new Date() },
          { role: 'tool', toolCallId: 'c1', toolName: 'read_file', content: 'fileA', timestamp: new Date() },
          { role: 'tool', toolCallId: 'c2', toolName: 'read_file', content: 'fileB', timestamp: new Date() },
        ],
      },
      () => {},
    );

    expect(res2.finishReason).toBe('max_tokens');
    const sent2 = capturedBodies[1];
    expect(sent2.contents).toHaveLength(3);
    expect(sent2.contents[1].parts[0].thoughtSignature).toBe('gsig_1');
    expect(sent2.contents[2]).toEqual({
      role: 'user',
      parts: [
        { functionResponse: { name: 'read_file', response: { result: 'fileA' } } },
        { functionResponse: { name: 'read_file', response: { result: 'fileB' } } },
      ],
    });
  });

  it('OpenAIAdapter and callOpenAIResponses omit repeated userPrompt after tool turns, surface parseError, and replay reasoningItems', async () => {
    const capturedBodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}'));
        capturedBodies.push({ url: String(url), body });
        if (String(url).endsWith('/responses')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              status: 'incomplete',
              output: [
                { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'reasoned' }] },
                { type: 'message', content: [{ type: 'output_text', text: 'done' }] },
              ],
              usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            }),
          } as unknown as Response;
        }
        return {
          ok: true,
          status: 200,
          body: sseStream([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"{broken"}}]}}]}\n\n',
            'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
          ]),
        } as unknown as Response;
      }),
    );

    const openai = new OpenAIAdapter();
    const chatRes = await openai.call(
      { provider: 'openai', modelName: 'gpt-4o', apiKey: 'test' },
      {
        systemPrompt: 'sys',
        userPrompt: 'original',
        history: [
          { role: 'user', content: 'original', timestamp: new Date() },
          { role: 'assistant', content: '', toolCalls: [{ id: 'c0', name: 'read_file', input: {} }], timestamp: new Date() },
          { role: 'tool', toolCallId: 'c0', toolName: 'read_file', content: 'data', timestamp: new Date() },
        ],
      },
      () => {},
    );

    expect(chatRes.toolCalls?.[0].parseError).toBeTruthy();
    expect(capturedBodies[0].body.messages.at(-1).role).toBe('tool');

    const respRes = await callOpenAIResponses(
      { provider: 'openai', modelName: 'o3', apiKey: 'test', apiEndpoint: 'openai-responses' },
      {
        systemPrompt: 'sys',
        userPrompt: 'original',
        history: [
          { role: 'user', content: 'original', timestamp: new Date() },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'fc_1', name: 'read_file', input: {} }],
            reasoningItems: [{ type: 'reasoning', id: 'rs_prev', summary: [] }],
            timestamp: new Date(),
          },
          { role: 'tool', toolCallId: 'fc_1', toolName: 'read_file', content: 'ok', timestamp: new Date() },
        ],
      },
    );

    expect(respRes.finishReason).toBe('max_tokens');
    expect(respRes.reasoningItems).toHaveLength(1);
    expect(capturedBodies[1].body.input.some((i: any) => i.id === 'rs_prev')).toBe(true);
    expect(capturedBodies[1].body.input.at(-1).type).toBe('function_call_output');
  });

  it('AgenticRuntime short-circuits malformed tool JSON without invoking toolsGate.executeBatch', async () => {
    const executeBatchSpy = vi.spyOn(toolsGate, 'executeBatch');
    const seenReqs: LLMRequest[] = [];
    let turn = 0;

    const provider: IProviderAdapter = {
      provider: 'stage1-malformed-test',
      supportsStreaming: false,
      supportsTools: true,
      async call(_cfg, req: LLMRequest): Promise<LLMResponse> {
        seenReqs.push(req);
        turn++;
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [
              {
                id: 'bad_call_1',
                name: 'read_file',
                input: {},
                parseError: 'Unexpected end of JSON input',
                rawArguments: '{"path":',
              },
            ],
            finishReason: 'tool_use',
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          };
        }
        return {
          content: 'Recovered after schema error.',
          finishReason: 'stop',
          usage: { promptTokens: 20, completionTokens: 5, totalTokens: 25 },
        };
      },
    };
    ProviderRegistry.register(provider);

    const fakeKernel = {
      setAgentStatus: vi.fn(async () => {}),
      emitThinking: vi.fn(),
      persistMessage: vi.fn(async () => 1),
      callLLM: vi.fn(async (pkt: ContextPacket, _broker: unknown, override?: string) =>
        provider.call((pkt as any)._modelConfig, {
          systemPrompt: pkt.systemPrompt,
          userPrompt: override ?? pkt.userInput,
          history: pkt.history,
          tools: pkt.tools,
        }),
      ),
      buildEvent: (type: string, payload: Record<string, unknown>) => ({ type, payload, timestamp: new Date() }),
    } as any;

    const runtime = new AgenticRuntime({ kernel: fakeKernel });
    const result = await runtime.execute(
      {
        requestId: 'req-malformed-1',
        agentId: 'a1',
        agentName: 'Tester',
        authorityLevel: 1,
        channelId: 'ch-1',
        workspaceId: 'ws-1',
        systemPrompt: 'sys',
        userInput: 'read a.ts',
        history: [],
        policies: {
          maxTokenBudget: 4000,
          maxIterations: 4,
          allowToolCalls: true,
          allowSpawn: false,
          allowDelegation: false,
          loopDetection: true,
          streamOutput: false,
        },
        metadata: {
          runtimeType: 'agentic',
          provider: 'stage1-malformed-test',
          modelName: 'test',
          modelModuleId: 'm1',
          startedAt: new Date(),
        },
        _modelConfig: { provider: 'stage1-malformed-test', modelName: 'test' },
      } as any,
      new EventBroker(),
    );

    expect(result.status).toBe('completed');
    expect(result.finalResponse).toBe('Recovered after schema error.');
    expect(executeBatchSpy).not.toHaveBeenCalled();
    expect(seenReqs[1].userPrompt).toBe('');
    const toolTurn = seenReqs[1].history?.find((m) => m.role === 'tool');
    expect(toolTurn?.content).toContain('Malformed JSON arguments');
  });
});
