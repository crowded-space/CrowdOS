import { describe, it, expect } from 'vitest';
import { runAgentLoop } from './agent-loop.js';
import type { AgentTool } from './types.js';
import type { PiModelConfig, PiModelAdapter, PiLLMResponse } from '../ai/types.js';

describe('Pi-Core Agent Loop', () => {
  it('should execute single turn with thoughts and final content', async () => {
    const mockAdapter: PiModelAdapter = async (_config, _messages, _tools, onChunk) => {
      onChunk?.({ isThoughts: true, content: 'Planning response...' });
      onChunk?.({ isThoughts: false, content: 'Hello World!' });
      return {
        content: 'Hello World!',
        thoughts: 'Planning response...',
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      };
    };

    const stream = runAgentLoop({
      modelConfig: { provider: 'google', modelName: 'test-model' },
      modelAdapter: mockAdapter,
      systemPrompt: 'You are a test assistant.',
      history: [],
      userInput: 'Hi',
      tools: [],
    });

    const events: any[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    expect(events.some((e) => e.type === 'agent_start')).toBe(true);
    expect(events.some((e) => e.type === 'thought_delta')).toBe(true);
    expect(events.some((e) => e.type === 'message_delta')).toBe(true);
    expect(events.some((e) => e.type === 'agent_end')).toBe(true);

    const endEvent = events.find((e) => e.type === 'agent_end');
    expect(endEvent?.content).toBe('Hello World!');
    expect(endEvent?.thoughts).toBe('Planning response...');
  });

  it('should iteratively invoke tools and continue turn', async () => {
    let callCount = 0;

    const mockAdapter: PiModelAdapter = async (_config, messages) => {
      callCount++;
      if (callCount === 1) {
        return {
          content: 'I need to check the weather.',
          thoughts: 'Calling weather tool',
          toolCalls: [
            {
              id: 'call_01',
              name: 'get_weather',
              arguments: { city: 'Tokyo' },
            },
          ],
        };
      }
      // Second call after tool execution
      const toolTurn = messages.find((m) => m.role === 'tool');
      return {
        content: `Weather report: ${toolTurn?.content}`,
        thoughts: 'Done',
      };
    };

    const weatherTool: AgentTool = {
      name: 'get_weather',
      description: 'Gets current weather',
      parameters: {
        type: 'object',
        properties: { city: { type: 'string' } },
        required: ['city'],
      },
      execute: async (args) => {
        return { success: true, output: `Sunny in ${args.city}, 22°C` };
      },
    };

    const stream = runAgentLoop({
      modelConfig: { provider: 'google', modelName: 'test-model' },
      modelAdapter: mockAdapter,
      systemPrompt: 'Weather bot',
      history: [],
      userInput: 'How is Tokyo?',
      tools: [weatherTool],
    });

    const events: any[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    expect(callCount).toBe(2);
    expect(events.some((e) => e.type === 'tool_call_start')).toBe(true);
    expect(events.some((e) => e.type === 'tool_call_end')).toBe(true);

    const endEvent = events.find((e) => e.type === 'agent_end');
    expect(endEvent?.content).toContain('Sunny in Tokyo, 22°C');
  });

  it('emits incremental thought_delta without cumulative thoughts field', async () => {
    const mockAdapter: PiModelAdapter = async (_config, _messages, _tools, onChunk) => {
      onChunk?.({ isThoughts: true, content: 'part1-' });
      onChunk?.({ isThoughts: true, content: 'part2' });
      onChunk?.({ isThoughts: false, content: 'answer' });
      return { content: 'answer', thoughts: 'part1-part2' };
    };

    const stream = runAgentLoop({
      modelConfig: { provider: 'google', modelName: 'test-model' },
      modelAdapter: mockAdapter,
      systemPrompt: 'sys',
      history: [],
      userInput: 'go',
      tools: [],
    });

    const thoughtEvents: any[] = [];
    for await (const event of stream) {
      if (event.type === 'thought_delta') thoughtEvents.push(event);
    }

    expect(thoughtEvents).toHaveLength(2);
    expect(thoughtEvents[0].content).toBe('part1-');
    expect(thoughtEvents[0].thoughts).toBeUndefined();
    expect(thoughtEvents[1].content).toBe('part2');
    expect(thoughtEvents[1].thoughts).toBeUndefined();
  });

  it('invokes resolveTools, transformContext, executeToolBatch, formatToolOutput, and getSteeringMessages', async () => {
    const hookOrder: string[] = [];
    let stepCalls = 0;

    const baseTool: AgentTool = {
      name: 'base_tool',
      description: 'Base',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        throw new Error('should not be called when executeToolBatch is provided');
      },
    };
    const dynamicTool: AgentTool = {
      name: 'dynamic_tool',
      description: 'Dynamic',
      parameters: { type: 'object', properties: { x: { type: 'string' } } },
      execute: async () => ({ success: true, output: 'ok' }),
    };

    const mockAdapter: PiModelAdapter = async (_config, messages, tools) => {
      stepCalls++;
      if (stepCalls === 1) {
        expect(tools.map((t) => t.name)).toContain('dynamic_tool');
        expect(messages.some((m) => m.content === 'steer-1')).toBe(true);
        expect(messages.some((m) => m.content === 'transformed')).toBe(true);
        return {
          content: '',
          thinkingBlocks: [{ type: 'thinking', thinking: 't1' }],
          reasoningItems: [{ id: 'r1' }],
          toolCalls: [
            { id: 'c1', name: 'dynamic_tool', arguments: { x: 'hello' } },
          ],
          usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
        };
      }
      const assistantMsg = messages.find((m) => m.role === 'assistant');
      expect(assistantMsg?.thinkingBlocks).toEqual([{ type: 'thinking', thinking: 't1' }]);
      expect(assistantMsg?.reasoningItems).toEqual([{ id: 'r1' }]);
      const toolMsg = messages.find((m) => m.role === 'tool');
      expect(toolMsg?.content).toBe('[CLAMPED]');
      return {
        content: 'final',
        usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
        finishReason: 'stop',
      };
    };

    const stream = runAgentLoop({
      modelConfig: { provider: 'openai', modelName: 'test-model' },
      modelAdapter: mockAdapter,
      systemPrompt: 'sys',
      history: [],
      userInput: 'start',
      tools: [baseTool],
      getSteeringMessages: ({ step }) => {
        hookOrder.push(`steer:${step}`);
        return step === 1 ? [{ role: 'user', content: 'steer-1' }] : [];
      },
      resolveTools: ({ step, currentTools }) => {
        hookOrder.push(`resolve:${step}`);
        return [...currentTools, dynamicTool];
      },
      transformContext: (msgs, { step }) => {
        hookOrder.push(`transform:${step}`);
        return step === 1 ? [...msgs, { role: 'user', content: 'transformed' }] : [...msgs];
      },
      executeToolBatch: async (calls, { step }) => {
        hookOrder.push(`batch:${step}:${calls.map((c) => c.name).join(',')}`);
        return calls.map(() => ({
          success: true,
          output: 'very long raw output',
          durationMs: 7,
          artifacts: [{ type: 'file', path: 'a.ts' }],
        }));
      },
      formatToolOutput: () => ({ content: '[CLAMPED]', truncated: true }),
    });

    const events: any[] = [];
    for await (const e of stream) events.push(e);

    expect(hookOrder).toEqual([
      'steer:1',
      'resolve:1',
      'transform:1',
      'batch:1:dynamic_tool',
      'steer:2',
      'resolve:2',
      'transform:2',
    ]);
    const toolEnd = events.find((e) => e.type === 'tool_call_end');
    expect(toolEnd?.toolResult?.truncated).toBe(true);
    expect(toolEnd?.toolResult?.artifacts).toEqual([{ type: 'file', path: 'a.ts' }]);
    const turnStarts = events.filter((e) => e.type === 'turn_start');
    const turnEnds = events.filter((e) => e.type === 'turn_end');
    expect(turnStarts.map((e) => e.step)).toEqual([1, 2]);
    expect(turnEnds.map((e) => e.step)).toEqual([1, 2]);
    const endEvent = events.find((e) => e.type === 'agent_end');
    expect(endEvent?.stopReason).toBe('completed');
    expect(endEvent?.usage).toEqual({ promptTokens: 15, completionTokens: 7, totalTokens: 22 });
  });

  it('short-circuits parseError calls before executeToolBatch/tool.execute', async () => {
    let step = 0;
    const executedIds: string[] = [];

    const mockAdapter: PiModelAdapter = async (_config, messages) => {
      step++;
      if (step === 1) {
        return {
          content: '',
          toolCalls: [
            { id: 'bad_1', name: 't1', arguments: {}, parseError: 'Unexpected token }' },
            { id: 'good_2', name: 't1', arguments: { ok: true } },
          ],
        };
      }
      const badToolMsg = messages.find((m) => m.role === 'tool' && m.toolCallId === 'bad_1');
      expect(badToolMsg?.content).toContain('Malformed JSON arguments for tool "t1"');
      return { content: 'recovered' };
    };

    const stream = runAgentLoop({
      modelConfig: { provider: 'google', modelName: 'test-model' },
      modelAdapter: mockAdapter,
      systemPrompt: 'sys',
      history: [],
      userInput: 'go',
      tools: [],
      executeToolBatch: async (calls) => {
        for (const c of calls) executedIds.push(c.id);
        return calls.map(() => ({ success: true, output: 'ran' }));
      },
    });

    const events: any[] = [];
    for await (const e of stream) events.push(e);

    expect(executedIds).toEqual(['good_2']);
    const toolEnds = events.filter((e) => e.type === 'tool_call_end');
    expect(toolEnds.map((e) => [e.toolResult.id, e.toolResult.success])).toEqual([
      ['bad_1', false],
      ['good_2', true],
    ]);
  });

  it('sets stopReason max_steps when loop hits maxSteps', async () => {
    const mockAdapter: PiModelAdapter = async () => ({
      content: '',
      toolCalls: [{ id: 'c1', name: 'noop', arguments: {} }],
      usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
    });

    const noopTool: AgentTool = {
      name: 'noop',
      description: 'noop',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ success: true, output: 'ok' }),
    };

    const stream = runAgentLoop({
      modelConfig: { provider: 'google', modelName: 'test-model' },
      modelAdapter: mockAdapter,
      systemPrompt: 'sys',
      history: [],
      userInput: 'loop',
      tools: [noopTool],
      maxSteps: 2,
    });

    const events: any[] = [];
    for await (const e of stream) events.push(e);

    const endEvent = events.find((e) => e.type === 'agent_end');
    expect(endEvent?.stopReason).toBe('max_steps');
    expect(endEvent?.usage).toEqual({ promptTokens: 4, completionTokens: 2, totalTokens: 6 });
  });

  it('preserves accumulated usage and sets stopReason on error and abort', async () => {
    let call = 0;
    const mockAdapter: PiModelAdapter = async () => {
      call++;
      if (call === 1) {
        return {
          content: '',
          toolCalls: [{ id: 'c1', name: 'noop', arguments: {} }],
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
      }
      throw new Error('provider boom');
    };

    const noopTool: AgentTool = {
      name: 'noop',
      description: 'noop',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ success: true, output: 'ok' }),
    };

    const errStream = runAgentLoop({
      modelConfig: { provider: 'google', modelName: 'test-model' },
      modelAdapter: mockAdapter,
      systemPrompt: 'sys',
      history: [],
      userInput: 'fail',
      tools: [noopTool],
    });

    const errEvents: any[] = [];
    for await (const e of errStream) errEvents.push(e);
    const errEnd = errEvents.find((e) => e.type === 'error');
    expect(errEnd?.stopReason).toBe('error');
    expect(errEnd?.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });

    const ac = new AbortController();
    ac.abort();
    const abortStream = runAgentLoop({
      modelConfig: { provider: 'google', modelName: 'test-model' },
      modelAdapter: mockAdapter,
      systemPrompt: 'sys',
      history: [],
      userInput: 'abort',
      tools: [],
      abortSignal: ac.signal,
    });
    const abortEvents: any[] = [];
    for await (const e of abortStream) abortEvents.push(e);
    const abortErr = abortEvents.find((e) => e.type === 'error');
    expect(abortErr?.stopReason).toBe('aborted');
    expect(abortErr?.usage).toEqual({ promptTokens: 0, completionTokens: 0, totalTokens: 0 });
  });
});
