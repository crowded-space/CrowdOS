import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { AnthropicAdapter } from './anthropic-adapter.js'
import { OpenAIAdapter } from './open-ai-adapter.js'
import { GoogleAdapter } from './google-adapter.js'
import {
  isOfficialOpenAiEndpoint,
  formatOpenAiPromptCacheKey,
  buildAnthropicSystemBlocks,
  applyAnthropicCacheBreakpoints,
  withOptionalCacheUsage,
} from './prompt-cache.js'
import { TokenTracker } from '../../shared/core/token-tracker.js'
import { localListTokenUsage } from '../../shared/core/token-usage-local-store.js'
import { setLocalStoreDirForTests } from '../../shared/core/local-file.js'
import { observabilityGate } from '../../Observability/observability-gate.js'
import { EventBroker } from '../../EventBroker/event-broker-gate.js'
import { moduleGate } from '../../Modules/module-gate.js'

function sseStream(events: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(encoder.encode(evt))
      }
      controller.close()
    },
  })
}

function countBreakpoints(obj: unknown): number {
  if (!obj || typeof obj !== 'object') return 0
  if (Array.isArray(obj)) {
    return obj.reduce((sum, item) => sum + countBreakpoints(item), 0)
  }
  const rec = obj as Record<string, unknown>
  let count = rec.cache_control ? 1 : 0
  for (const val of Object.values(rec)) {
    if (val && typeof val === 'object') count += countBreakpoints(val)
  }
  return count
}

describe('prompt-cache helpers & provider wire protocols', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    setLocalStoreDirForTests(null)
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  describe('pure helpers', () => {
    it('gates official OpenAI endpoints strictly', () => {
      expect(isOfficialOpenAiEndpoint({ provider: 'openai' })).toBe(true)
      expect(isOfficialOpenAiEndpoint({ provider: 'openai', endpointUrl: 'https://api.openai.com/v1' })).toBe(true)
      expect(isOfficialOpenAiEndpoint({ provider: 'openai', endpointUrl: 'https://API.OPENAI.COM/v1' })).toBe(true)

      expect(isOfficialOpenAiEndpoint({ provider: 'openai', endpointUrl: 'http://localhost:11434/v1' })).toBe(false)
      expect(isOfficialOpenAiEndpoint({ provider: 'openai', endpointUrl: 'https://api.groq.com/openai/v1' })).toBe(false)
      expect(isOfficialOpenAiEndpoint({ provider: 'openai', endpointUrl: 'https://openrouter.ai/api/v1' })).toBe(false)
      expect(isOfficialOpenAiEndpoint({ provider: 'openai', endpointUrl: 'https://proxy.example.com/v1?host=api.openai.com' })).toBe(false)
      expect(isOfficialOpenAiEndpoint({ provider: 'openai', endpointUrl: 'not-a-valid-url' })).toBe(false)
      expect(isOfficialOpenAiEndpoint({ provider: 'custom', endpointUrl: 'https://api.openai.com/v1' })).toBe(false)
    })

    it('formats OpenAI prompt_cache_key to deterministic 36-char cos_<sha256_32>', () => {
      expect(formatOpenAiPromptCacheKey(undefined)).toBeUndefined()
      expect(formatOpenAiPromptCacheKey('')).toBeUndefined()
      const key1 = formatOpenAiPromptCacheKey('ws1:agent1:ch1')
      const key2 = formatOpenAiPromptCacheKey('ws1:agent1:ch1')
      const key3 = formatOpenAiPromptCacheKey('ws1:agent1:ch2')
      expect(key1).toBe(key2)
      expect(key1).not.toBe(key3)
      expect(key1).toMatch(/^cos_[0-9a-f]{32}$/)
      expect(key1!.length).toBe(36)
    })

    it('builds Anthropic system blocks without empty text blocks', () => {
      expect(buildAnthropicSystemBlocks('hello world', undefined)).toBe('hello world')

      const both = buildAnthropicSystemBlocks('STATIC_PARTVOLATILE_PART', 11)
      expect(both).toEqual([
        { type: 'text', text: 'STATIC_PART', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: 'VOLATILE_PART' },
      ])

      const staticOnly = buildAnthropicSystemBlocks('STATIC_ONLY', 50)
      expect(staticOnly).toEqual([
        { type: 'text', text: 'STATIC_ONLY', cache_control: { type: 'ephemeral' } },
      ])

      const volatileOnly = buildAnthropicSystemBlocks('VOLATILE_ONLY', 0)
      expect(volatileOnly).toEqual([
        { type: 'text', text: 'VOLATILE_ONLY' },
      ])
    })

    it('applies <=3 Anthropic breakpoints and skips thinking/redacted_thinking/empty text', () => {
      const body: Record<string, unknown> = {
        system: buildAnthropicSystemBlocks('STATIC_SYS\n\nVOLATILE_SYS', 10),
        tools: [
          { name: 'read_file', description: 'Read', input_schema: {} },
          { name: 'write_file', description: 'Write', input_schema: {} },
        ],
        messages: [
          { role: 'user', content: 'hi' },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: '' },
              { type: 'thinking', thinking: 'hmm', signature: 'sig' },
              { type: 'redacted_thinking', data: 'abc' },
            ],
          },
          { role: 'user', content: 'latest turn' },
        ],
      }

      applyAnthropicCacheBreakpoints(body, 10)
      expect(countBreakpoints(body)).toBe(3)
      // Tool breakpoint on last tool only
      expect((body.tools as any[])[0].cache_control).toBeUndefined()
      expect((body.tools as any[])[1].cache_control).toEqual({ type: 'ephemeral' })
      // Message 1 had only empty text + thinking + redacted_thinking, so message 0 got tagged instead
      const msgs = body.messages as any[]
      expect(msgs[1].content[0].cache_control).toBeUndefined()
      expect(msgs[1].content[1].cache_control).toBeUndefined()
      expect(msgs[1].content[2].cache_control).toBeUndefined()
      expect(msgs[0].content).toEqual([
        { type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } },
      ])
    })

    it('leaves Anthropic body untouched when staticLength is undefined', () => {
      const body: Record<string, unknown> = {
        system: 'plain system',
        tools: [{ name: 't1', description: 'd', input_schema: {} }],
        messages: [
          { role: 'user', content: 'first' },
          { role: 'assistant', content: 'second' },
        ],
      }
      applyAnthropicCacheBreakpoints(body, undefined)
      expect(countBreakpoints(body)).toBe(0)
      expect(body.system).toBe('plain system')
      expect((body.messages as any[])[0].content).toBe('first')
    })

    it('omits zero or undefined cache fields in withOptionalCacheUsage', () => {
      expect(withOptionalCacheUsage({ promptTokens: 10, completionTokens: 5, totalTokens: 15 })).toEqual({
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
      })
      expect(
        withOptionalCacheUsage(
          { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          { cacheReadTokens: 0, cacheWriteTokens: 0 }
        )
      ).toEqual({
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
      })
      expect(
        withOptionalCacheUsage(
          { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
          { cacheReadTokens: 60, cacheWriteTokens: 30 }
        )
      ).toEqual({
        promptTokens: 100,
        completionTokens: 20,
        totalTokens: 120,
        cacheReadTokens: 60,
        cacheWriteTokens: 30,
      })
    })
  })

  describe('AnthropicAdapter caching', () => {
    it('sends <=3 cache_control breakpoints and sums input + cache_read + cache_creation (non-stream)', async () => {
      let sentBody: Record<string, unknown> | undefined
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        sentBody = JSON.parse(String(init?.body))
        return new Response(
          JSON.stringify({
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: {
              input_tokens: 15,
              cache_read_input_tokens: 80,
              cache_creation_input_tokens: 25,
              output_tokens: 10,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }))

      const adapter = new AnthropicAdapter()
      const res = await adapter.call(
        { provider: 'anthropic', modelName: 'claude-sonnet-4-20250514', apiKey: 'test-key' },
        {
          systemPrompt: 'STATIC_SYS\n\nVOLATILE_SYS',
          systemPromptStaticLength: 10,
          userPrompt: 'current question',
          history: [
            { role: 'user', content: 'prev question', timestamp: new Date() },
            { role: 'assistant', content: 'prev answer', timestamp: new Date() },
          ],
          tools: [{ name: 'read_file', description: 'Read', inputSchema: { type: 'object' } }],
        }
      )

      expect(countBreakpoints(sentBody)).toBe(3)
      expect(res.usage).toEqual({
        promptTokens: 120,
        completionTokens: 10,
        totalTokens: 130,
        cacheReadTokens: 80,
        cacheWriteTokens: 25,
      })
    })

    it('captures streaming cache_read_input_tokens and cache_creation_input_tokens and omits when absent', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => {
        return new Response(
          sseStream([
            'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":40,"cache_creation_input_tokens":5}}}\n\n',
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
            'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n',
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
        )
      }))

      const adapter = new AnthropicAdapter()
      const res = await adapter.call(
        { provider: 'anthropic', modelName: 'claude-sonnet-4-20250514', apiKey: 'test-key' },
        { systemPrompt: 'sys', userPrompt: 'hi' },
        () => {}
      )

      expect(res.usage).toEqual({
        promptTokens: 55,
        completionTokens: 4,
        totalTokens: 59,
        cacheReadTokens: 40,
        cacheWriteTokens: 5,
      })
    })
  })

  describe('OpenAI Chat & Responses caching', () => {
    it('sends prompt_cache_key only on official api.openai.com and parses cached_tokens (Chat non-stream & stream)', async () => {
      const sentBodies: Array<Record<string, unknown>> = []
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body))
        sentBodies.push(parsed)
        if (parsed.stream) {
          return new Response(
            sseStream([
              'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
              'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":5,"total_tokens":105,"prompt_tokens_details":{"cached_tokens":64}}}\n\n',
              'data: [DONE]\n\n',
            ]),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
          )
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 5,
              prompt_tokens_details: { cached_tokens: 80 },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }))

      const adapter = new OpenAIAdapter()

      // Official endpoint -> prompt_cache_key included
      const officialRes = await adapter.call(
        { provider: 'openai', modelName: 'gpt-4o', apiKey: 'k' },
        { systemPrompt: 's', userPrompt: 'u', promptCacheKey: 'ws:ag:ch' }
      )
      expect(sentBodies[0].prompt_cache_key).toMatch(/^cos_[0-9a-f]{32}$/)
      expect(officialRes.usage).toEqual({
        promptTokens: 100,
        completionTokens: 5,
        totalTokens: 105,
        cacheReadTokens: 80,
      })

      // Spoofed/local endpoint -> prompt_cache_key omitted
      await adapter.call(
        { provider: 'openai', modelName: 'llama-3', apiKey: 'k', endpointUrl: 'http://localhost:11434/v1' },
        { systemPrompt: 's', userPrompt: 'u', promptCacheKey: 'ws:ag:ch' },
        () => {}
      )
      expect(sentBodies[1].prompt_cache_key).toBeUndefined()
    })

    it('sends prompt_cache_key only on official endpoint and parses cached_tokens (Responses stream & non-stream)', async () => {
      const sentBodies: Array<Record<string, unknown>> = []
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body))
        sentBodies.push(parsed)
        if (parsed.stream) {
          return new Response(
            sseStream([
              'data: {"type":"response.output_text.delta","delta":"hello"}\n\n',
              'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":90,"output_tokens":10,"total_tokens":100,"input_tokens_details":{"cached_tokens":50}}}}\n\n',
            ]),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
          )
        }
        return new Response(
          JSON.stringify({
            status: 'completed',
            output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
            usage: { input_tokens: 70, output_tokens: 10, total_tokens: 80, input_tokens_details: { cached_tokens: 40 } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }))

      const adapter = new OpenAIAdapter()
      const nonStreamRes = await adapter.call(
        { provider: 'openai', modelName: 'gpt-4o', apiKey: 'k', apiEndpoint: 'openai-responses' },
        { systemPrompt: 's', userPrompt: 'u', promptCacheKey: 'ws:ag:ch' }
      )
      expect(sentBodies[0].prompt_cache_key).toMatch(/^cos_[0-9a-f]{32}$/)
      expect(nonStreamRes.usage).toEqual({
        promptTokens: 70,
        completionTokens: 10,
        totalTokens: 80,
        cacheReadTokens: 40,
      })

      const streamRes = await adapter.call(
        {
          provider: 'openai',
          modelName: 'gpt-4o',
          apiKey: 'k',
          apiEndpoint: 'openai-responses',
          endpointUrl: 'https://proxy.example.com/v1?host=api.openai.com',
        },
        { systemPrompt: 's', userPrompt: 'u', promptCacheKey: 'ws:ag:ch' },
        () => {}
      )
      expect(sentBodies[1].prompt_cache_key).toBeUndefined()
      expect(streamRes.usage).toEqual({
        promptTokens: 90,
        completionTokens: 10,
        totalTokens: 100,
        cacheReadTokens: 50,
      })
    })
  })

  describe('GoogleAdapter caching', () => {
    it('parses cachedContentTokenCount on non-stream and stream', async () => {
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (String(url).includes(':streamGenerateContent')) {
          return new Response(
            sseStream([
              'data: {"candidates":[{"content":{"parts":[{"text":"hello"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":120,"candidatesTokenCount":15,"totalTokenCount":135,"cachedContentTokenCount":90}}\n\n',
            ]),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
          )
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
            usageMetadata: {
              promptTokenCount: 200,
              candidatesTokenCount: 20,
              totalTokenCount: 220,
              cachedContentTokenCount: 150,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }))

      const adapter = new GoogleAdapter()
      const nonStream = await adapter.call(
        { provider: 'google', modelName: 'gemini-2.5-flash', apiKey: 'k' },
        { systemPrompt: 's', userPrompt: 'u' }
      )
      expect(nonStream.usage).toEqual({
        promptTokens: 200,
        completionTokens: 20,
        totalTokens: 220,
        cacheReadTokens: 150,
      })

      const stream = await adapter.call(
        { provider: 'google', modelName: 'gemini-2.5-flash', apiKey: 'k' },
        { systemPrompt: 's', userPrompt: 'u' },
        () => {}
      )
      expect(stream.usage).toEqual({
        promptTokens: 120,
        completionTokens: 15,
        totalTokens: 135,
        cacheReadTokens: 90,
      })
    })
  })

  describe('TokenTracker & cost-ledger cache accounting', () => {
    it('persists optional cacheReadTokens/cacheWriteTokens locally and preserves verifyLedgerAccuracy', async () => {
      const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prompt-cache-ledger-'))
      tempDirs.push(storeDir)
      setLocalStoreDirForTests(storeDir)

      vi.spyOn(moduleGate.model, 'get').mockResolvedValue({ id: 'mod-1', costPer1k: 0.01 } as never)
      vi.spyOn(moduleGate.model, 'list').mockResolvedValue([
        { id: 'mod-1', provider: 'anthropic', modelName: 'claude', costPer1k: 0.01 },
      ] as never)

      const broker = new EventBroker()
      const agent = { id: 'ag-1', name: 'Agent', authorityLevel: 1 } as never

      await TokenTracker.trackUsage(broker, agent, 'ch-1', 'mod-1', 120, 30, 'run-cache-1', 'ws-cache', {
        cacheReadTokens: 80,
        cacheWriteTokens: 20,
      })
      await TokenTracker.trackUsage(broker, agent, 'ch-1', 'mod-1', 50, 10, 'run-cache-1', 'ws-cache')

      const rows = await localListTokenUsage('ws-cache', { runId: 'run-cache-1' })
      expect(rows).toHaveLength(2)
      const cachedRow = rows.find((r) => r.promptTokens === 120)!
      const uncachedRow = rows.find((r) => r.promptTokens === 50)!
      expect(cachedRow.cacheReadTokens).toBe(80)
      expect(cachedRow.cacheWriteTokens).toBe(20)
      expect('cacheReadTokens' in uncachedRow).toBe(false)
      expect('cacheWriteTokens' in uncachedRow).toBe(false)

      const rollups = await observabilityGate.getPerRunRollup({ workspaceId: 'ws-cache', runId: 'run-cache-1' })
      expect(rollups).toHaveLength(1)
      expect(rollups[0].totalPromptTokens).toBe(170)
      expect(rollups[0].totalCompletionTokens).toBe(40)
      expect(rollups[0].totalCacheReadTokens).toBe(80)
      expect(rollups[0].totalCacheWriteTokens).toBe(20)

      const accuracy = await observabilityGate.verifyLedgerAccuracy({ workspaceId: 'ws-cache' })
      expect(accuracy.match).toBe(true)
    })
  })
})
