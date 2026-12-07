import type { IProviderAdapter, ModelModuleConfig, LLMRequest, LLMResponse, RawToolCall } from '../types.js'
import { createProviderHttpError, isProviderError } from './provider-errors.js'
import { providerFetch, type GuardedProviderCall } from './provider-http.js'
import { estimateFallbackPromptTokens, parseToolArguments, shouldAppendUserPrompt } from './message-normalizer.js'
import { applyAnthropicCacheBreakpoints, buildAnthropicSystemBlocks, withOptionalCacheUsage } from './prompt-cache.js'

export class AnthropicAdapter implements IProviderAdapter {
  readonly provider = 'anthropic'
  readonly supportsStreaming = true
  readonly supportsTools = true

  async call(
    config: ModelModuleConfig,
    request: LLMRequest,
    onChunk?: (chunk: { content: string; thoughts?: string; isThoughts?: boolean }) => void,
    options?: { signal?: AbortSignal }
  ): Promise<LLMResponse> {
    const modelName = config.modelName
    if (!modelName) {
      throw new Error('[AnthropicAdapter] Missing model name. Bind the agent to a model module with an explicit model.')
    }
    const apiKey = config.apiKey || process.env.ANTHROPIC_API_KEY || ''
    const rawEndpoint = (config.endpointUrl || '').replace(/\/+$/, '')
    const endpointUrl = rawEndpoint
      ? (rawEndpoint.endsWith('/messages') ? rawEndpoint : `${rawEndpoint}/v1/messages`)
      : 'https://api.anthropic.com/v1/messages'

    const messages: Array<{ role: string; content: any }> = []

    const pushUserPart = (part: any) => {
      const prev = messages[messages.length - 1]
      if (prev && prev.role === 'user') {
        if (typeof prev.content === 'string') {
          prev.content = prev.content ? [{ type: 'text', text: prev.content }, part] : [part]
        } else if (Array.isArray(prev.content)) {
          prev.content.push(part)
        }
      } else {
        messages.push({ role: 'user', content: [part] })
      }
    }

    if (request.history) {
      for (const msg of request.history) {
        if (msg.role === 'assistant' && (msg.toolCalls?.length || msg.thinkingBlocks?.length)) {
          // Assistant turn with thinking / tool calls: thinking blocks must precede tool_use
          const contentBlocks: any[] = []
          if (msg.thinkingBlocks?.length) {
            for (const tb of msg.thinkingBlocks) {
              contentBlocks.push(tb)
            }
          }
          if (msg.content) contentBlocks.push({ type: 'text', text: msg.content })
          for (const tc of msg.toolCalls || []) {
            contentBlocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
          }
          messages.push({ role: 'assistant', content: contentBlocks })
        } else if (msg.role === 'tool') {
          // Tool result: Anthropic expects consecutive tool_results coalesced into one user turn
          pushUserPart({
            type: 'tool_result',
            tool_use_id: msg.toolCallId || "call_0",
            content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
          })
        } else if (msg.role === 'user') {
          const prev = messages[messages.length - 1]
          if (prev && prev.role === 'user') {
            pushUserPart({ type: 'text', text: msg.content })
          } else {
            messages.push({ role: 'user', content: msg.content })
          }
        } else if (msg.role === 'assistant') {
          messages.push({ role: 'assistant', content: msg.content })
        }
      }
    }

    if (shouldAppendUserPrompt(request)) {
      const prev = messages[messages.length - 1]
      if (prev && prev.role === 'user') {
        pushUserPart({ type: 'text', text: request.userPrompt })
      } else {
        messages.push({ role: 'user', content: request.userPrompt })
      }
    }

    const body: Record<string, unknown> = {
      model: modelName,
      max_tokens: config.maxOutputTokens ?? 2048,
      messages,
    }

    // Thinking level (Model Modules): Anthropic has no level enum, so levels
    // map to thinking budget_tokens (ponytail: flat map, not a dollars SDK).
    // 'none'/unset = provider default. While thinking is on the API requires
    // the default temperature (1), so the knob is omitted, and max_tokens
    // must exceed the budget.
    const thinkingBudget: Record<string, number> = {
      minimal: 1024,
      low: 2048,
      medium: 4096,
      high: 8192,
      xhigh: 16384,
      max: 32000,
    }
    const budget = config.thinkingLevel ? thinkingBudget[config.thinkingLevel] : undefined
    if (budget) {
      body.thinking = { type: 'enabled', budget_tokens: budget }
      body.max_tokens = Math.max(config.maxOutputTokens ?? 2048, budget + 1)
    }

    if (request.systemPrompt) {
      body.system = buildAnthropicSystemBlocks(request.systemPrompt, request.systemPromptStaticLength)
    }

    if (request.temperature !== undefined) {
      if (!budget) body.temperature = request.temperature
    } else if (config.temperature !== undefined && !budget) {
      // ponytail: request wins, config fallback — was config-silent vs openai/ollama/custom
      body.temperature = config.temperature
    }

    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map(t => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema || (t as any).parameters,
      }))
    }

    applyAnthropicCacheBreakpoints(body, request.systemPromptStaticLength)

    if (onChunk) {
      body.stream = true

      let guarded: GuardedProviderCall
      try {
        guarded = await providerFetch(
          endpointUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': apiKey,
              'anthropic-version': '2023-06-01',
            },
            body: JSON.stringify(body),
          },
          { callerSignal: options?.signal, provider: 'anthropic' }
        )
      } catch (err) {
        if (isProviderError(err)) throw err
        throw new Error(`[AnthropicAdapter] Network error: ${String(err)}`)
      }
      const response = guarded.response

      if (!response.ok) {
        const errorText = await guarded.text()
        throw createProviderHttpError('AnthropicAdapter', 'anthropic', response.status, errorText, response.headers?.get?.('retry-after'))
      }

      const reader = response.body
      if (!reader) {
        guarded.finish()
        throw new Error('[AnthropicAdapter] Empty response body from stream API')
      }

      let fullContent = ''
      let fullThoughts = ''
      const decoder = new TextDecoder()
      let sseBuffer = ''
      const toolBlockAccumulator = new Map<number, { id: string; name: string; argsJson: string }>()
      const thinkingBlockAccumulator = new Map<number, { type: 'thinking' | 'redacted_thinking'; thinking: string; signature: string; data?: string }>()
      let streamFinishReason: string = 'stop'
      let streamUsage: {
        inputTokens?: number
        outputTokens?: number
        cacheReadTokens?: number
        cacheWriteTokens?: number
      } = {}

      const processLine = (line: string) => {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data: ')) return
        const dataStr = trimmed.slice(6).trim()
        if (!dataStr) return
        try {
          const json = JSON.parse(dataStr)
          if (json.type === 'message_start' && json.message?.usage) {
            streamUsage.inputTokens = json.message.usage.input_tokens
            if (json.message.usage.output_tokens) streamUsage.outputTokens = json.message.usage.output_tokens
            if (typeof json.message.usage.cache_read_input_tokens === 'number') {
              streamUsage.cacheReadTokens = json.message.usage.cache_read_input_tokens
            }
            if (typeof json.message.usage.cache_creation_input_tokens === 'number') {
              streamUsage.cacheWriteTokens = json.message.usage.cache_creation_input_tokens
            }
          } else if (json.type === 'message_delta' && json.usage) {
            if (json.usage.output_tokens !== undefined) {
              streamUsage.outputTokens = json.usage.output_tokens
            }
            if (typeof json.usage.cache_read_input_tokens === 'number') {
              streamUsage.cacheReadTokens = json.usage.cache_read_input_tokens
            }
            if (typeof json.usage.cache_creation_input_tokens === 'number') {
              streamUsage.cacheWriteTokens = json.usage.cache_creation_input_tokens
            }
          }
          if (json.type === 'content_block_start' && json.content_block?.type === 'tool_use') {
            toolBlockAccumulator.set(json.index, {
              id: json.content_block.id,
              name: json.content_block.name,
              argsJson: ''
            })
          } else if (json.type === 'content_block_start' && (json.content_block?.type === 'thinking' || json.content_block?.type === 'redacted_thinking')) {
            thinkingBlockAccumulator.set(json.index, {
              type: json.content_block.type,
              thinking: json.content_block.thinking || '',
              signature: json.content_block.signature || '',
              data: json.content_block.data,
            })
          } else if (json.type === 'content_block_delta') {
            if (json.delta?.thinking) {
              fullThoughts += json.delta.thinking
              const tb = thinkingBlockAccumulator.get(json.index)
              if (tb) tb.thinking += json.delta.thinking
              onChunk({ content: json.delta.thinking, isThoughts: true })
            } else if (json.delta?.type === 'signature_delta' && json.delta?.signature) {
              const tb = thinkingBlockAccumulator.get(json.index)
              if (tb) tb.signature += json.delta.signature
            } else if (json.delta?.text) {
              fullContent += json.delta.text
              onChunk({ content: json.delta.text, isThoughts: false })
            } else if (json.delta?.type === 'input_json_delta') {
              const entry = toolBlockAccumulator.get(json.index)
              if (entry) {
                entry.argsJson += json.delta.partial_json
              }
            }
          } else if (json.type === 'message_delta') {
            if (json.delta?.stop_reason) {
              streamFinishReason = json.delta.stop_reason
            }
          }
        } catch {
          // ignore JSON parse errors for incomplete chunk lines
        }
      }

      for await (const chunkBytes of guarded.stream(reader)) {
        sseBuffer += decoder.decode(chunkBytes, { stream: true })
        const lines = sseBuffer.split('\n')
        sseBuffer = lines.pop() || ''
        for (const line of lines) processLine(line)
      }
      sseBuffer += decoder.decode()
      if (sseBuffer.trim()) processLine(sseBuffer)

      const streamToolCalls: RawToolCall[] = []
      for (const entry of toolBlockAccumulator.values()) {
        const parsedArgs = parseToolArguments(entry.argsJson)
        streamToolCalls.push({
          id: entry.id,
          name: entry.name,
          input: parsedArgs.input,
          ...(parsedArgs.parseError ? { parseError: parsedArgs.parseError, rawArguments: parsedArgs.rawArguments } : {}),
        })
      }

      const thinkingBlocks = Array.from(thinkingBlockAccumulator.values()).map((tb) =>
        tb.type === 'redacted_thinking'
          ? { type: 'redacted_thinking' as const, data: tb.data ?? '' }
          : { type: 'thinking' as const, thinking: tb.thinking, ...(tb.signature ? { signature: tb.signature } : {}) }
      )

      const promptTokens: number = streamUsage.inputTokens !== undefined
        ? streamUsage.inputTokens + (streamUsage.cacheReadTokens ?? 0) + (streamUsage.cacheWriteTokens ?? 0)
        : estimateFallbackPromptTokens(request)
      const completionTokens: number = streamUsage.outputTokens ?? Math.ceil((fullThoughts.length + fullContent.length) / 4)

      return {
        content: fullContent,
        thoughts: fullThoughts || undefined,
        toolCalls: streamToolCalls.length > 0 ? streamToolCalls : undefined,
        thinkingBlocks: thinkingBlocks.length > 0 ? thinkingBlocks : undefined,
        usage: withOptionalCacheUsage(
          {
            promptTokens,
            completionTokens,
            totalTokens: promptTokens + completionTokens,
          },
          {
            cacheReadTokens: streamUsage.cacheReadTokens,
            cacheWriteTokens: streamUsage.cacheWriteTokens,
          }
        ),
        finishReason: streamFinishReason === 'tool_use' ? 'tool_use' : streamFinishReason === 'max_tokens' ? 'max_tokens' : 'stop',
      }
    }

    let guarded: GuardedProviderCall
    try {
      guarded = await providerFetch(
        endpointUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(body),
        },
        { callerSignal: options?.signal, provider: 'anthropic' }
      )
    } catch (err) {
      if (isProviderError(err)) throw err
      throw new Error(`[AnthropicAdapter] Network error: ${String(err)}`)
    }

    if (!guarded.response.ok) {
      const errorText = await guarded.text()
      throw createProviderHttpError('AnthropicAdapter', 'anthropic', guarded.response.status, errorText, guarded.response.headers?.get?.('retry-after'))
    }

    const json = await guarded.json() as any
    
    let content = ''
    let thoughts = ''
    const toolCalls: RawToolCall[] = []
    const thinkingBlocks: Array<{ type: 'thinking' | 'redacted_thinking'; thinking?: string; signature?: string; data?: string }> = []

    if (json.content && Array.isArray(json.content)) {
      for (const block of json.content) {
        if (block.type === 'thinking' && block.thinking) {
          thoughts += block.thinking
          thinkingBlocks.push({
            type: 'thinking',
            thinking: block.thinking,
            ...(block.signature ? { signature: block.signature } : {}),
          })
        } else if (block.type === 'redacted_thinking') {
          thinkingBlocks.push({ type: 'redacted_thinking', data: block.data ?? '' })
        } else if (block.type === 'text') {
          content += block.text
        } else if (block.type === 'tool_use') {
          toolCalls.push({ id: block.id, name: block.name, input: block.input })
        }
      }
    }

    if (!content && toolCalls.length === 0) {
      throw new Error('[AnthropicAdapter] Empty response from API')
    }

    const cacheReadTokens: number | undefined = typeof json.usage?.cache_read_input_tokens === 'number'
      ? json.usage.cache_read_input_tokens
      : undefined
    const cacheWriteTokens: number | undefined = typeof json.usage?.cache_creation_input_tokens === 'number'
      ? json.usage.cache_creation_input_tokens
      : undefined
    const promptTokens: number = typeof json.usage?.input_tokens === 'number'
      ? json.usage.input_tokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
      : estimateFallbackPromptTokens(request)
    const completionTokens: number = json.usage?.output_tokens ?? Math.ceil((thoughts.length + content.length) / 4)

    return {
      content,
      thoughts: thoughts || undefined,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      thinkingBlocks: thinkingBlocks.length > 0 ? thinkingBlocks : undefined,
      usage: withOptionalCacheUsage(
        {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
        },
        {
          cacheReadTokens,
          cacheWriteTokens,
        }
      ),
      finishReason: json.stop_reason === 'tool_use' ? 'tool_use' : json.stop_reason === 'max_tokens' ? 'max_tokens' : 'stop',
    }
  }
}
