import type { IProviderAdapter, ModelModuleConfig, LLMRequest, LLMResponse , RawToolCall} from '../types.js'
import { createProviderHttpError, isProviderError } from './provider-errors.js'
import { providerFetch, type GuardedProviderCall } from './provider-http.js'
import { callOpenAIResponses, usesResponsesProtocol } from './openai-responses.js'
import { estimateFallbackPromptTokens, parseToolArguments, shouldAppendUserPrompt } from './message-normalizer.js'
import { formatOpenAiPromptCacheKey, isOfficialOpenAiEndpoint, withOptionalCacheUsage } from './prompt-cache.js'

export class OpenAIAdapter implements IProviderAdapter {
  readonly provider = 'openai'
  readonly supportsStreaming = true
  readonly supportsTools = true

  async call(
    config: ModelModuleConfig,
    request: LLMRequest,
    onChunk?: (chunk: { content: string; thoughts?: string; isThoughts?: boolean }) => void,
    options?: { signal?: AbortSignal }
  ): Promise<LLMResponse> {
    if (usesResponsesProtocol(config)) {
      return callOpenAIResponses(config, request, onChunk, options)
    }
    const modelName = config.modelName
    if (!modelName) {
      throw new Error('[OpenAIAdapter] Missing model name. Bind the agent to a model module with an explicit model.')
    }
    const apiKey = config.apiKey || process.env.OPENAI_API_KEY || ''
    const endpointUrl = (config.endpointUrl || 'https://api.openai.com/v1').replace(/\/+$/, '')

    const messages: any[] = []

    if (request.systemPrompt) {
      messages.push({ role: 'system', content: request.systemPrompt })
    }

    if (request.history) {
      for (const msg of request.history) {
        if (msg.role === 'assistant' && msg.toolCalls?.length) {
          messages.push({
            role: 'assistant',
            content: msg.content || null,
            tool_calls: msg.toolCalls.map(tc => ({
              id: tc.id,
              type: 'function' as const,
              function: { name: tc.name, arguments: JSON.stringify(tc.input) },
            })),
          } as any)
        } else if (msg.role === 'tool') {
          messages.push({
            role: 'tool',
            tool_call_id: msg.toolCallId || "call_0",
            content: msg.content,
          } as any)
        } else if (msg.role === 'user' || msg.role === 'assistant') {
          messages.push({ role: msg.role, content: msg.content })
        }
      }
    }

    if (shouldAppendUserPrompt(request)) {
      messages.push({ role: 'user', content: request.userPrompt })
    }

    const body: Record<string, unknown> = {
      model: modelName,
      messages,
      max_tokens: config.maxOutputTokens ?? 2048,
      temperature: config.temperature ?? 0.7,
    }

    // Thinking level (Model Modules): 'none'/unset = provider default. Raw
    // pass-through — providers validate their own vocabulary (minimal..max).
    if (config.thinkingLevel && config.thinkingLevel !== 'none') {
      body.reasoning_effort = config.thinkingLevel
    }

    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map(t => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema || (t as any).parameters,
        },
      }))
    }

    if (request.promptCacheKey && isOfficialOpenAiEndpoint(config)) {
      const formattedKey = formatOpenAiPromptCacheKey(request.promptCacheKey)
      if (formattedKey) body.prompt_cache_key = formattedKey
    }

    if (onChunk) {
      body.stream = true
      // Ask OpenAI-compatible servers for a final usage chunk (real token accounting)
      body.stream_options = { include_usage: true }

      let guarded: GuardedProviderCall
      try {
        guarded = await providerFetch(
          `${endpointUrl}/chat/completions`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${apiKey}`,
            },
            body: JSON.stringify(body),
          },
          { callerSignal: options?.signal, provider: 'openai' }
        )
      } catch (err) {
        if (isProviderError(err)) throw err
        throw new Error(`[OpenAIAdapter] Network error: ${String(err)}`)
      }
      const response = guarded.response

      if (!response.ok) {
        const errorText = await guarded.text()
        throw createProviderHttpError('OpenAIAdapter', 'openai', response.status, errorText, response.headers?.get?.('retry-after'))
      }

      const reader = response.body
      if (!reader) {
        guarded.finish()
        throw new Error('[OpenAIAdapter] Empty response body from stream API')
      }

      let fullContent = ''
      let fullThoughts = ''
      const decoder = new TextDecoder()
      let sseBuffer = ''

      const toolCallAccumulator = new Map<number, { id: string; name: string; argsJson: string }>()
      let streamFinishReason: string = 'stop'
      let streamUsage: {
        prompt_tokens?: number
        completion_tokens?: number
        total_tokens?: number
        prompt_tokens_details?: { cached_tokens?: number }
      } | undefined

      const processLine = (line: string) => {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data: ')) return
        const dataStr = trimmed.slice(6).trim()
        if (!dataStr || dataStr === '[DONE]') return
        try {
          const json = JSON.parse(dataStr)
          if (json.usage && typeof json.usage.prompt_tokens === 'number') {
            streamUsage = json.usage
          }
          const delta = json.choices?.[0]?.delta
          if (delta) {
            const contentChunk = delta.content || ''
            const reasoningChunk = delta.reasoning_content || delta.reasoning || delta.thinking || ''

            if (reasoningChunk) {
              fullThoughts += reasoningChunk
              onChunk({ content: reasoningChunk, isThoughts: true })
            }
            if (contentChunk) {
              fullContent += contentChunk
              onChunk({ content: contentChunk, isThoughts: false })
            }

            if (delta.tool_calls) {
              for (const tc of delta.tool_calls) {
                const idx = tc.index ?? 0
                if (!toolCallAccumulator.has(idx)) {
                  toolCallAccumulator.set(idx, { id: tc.id || '', name: tc.function?.name || '', argsJson: '' })
                }
                const entry = toolCallAccumulator.get(idx)!
                if (tc.id) entry.id = tc.id
                if (tc.function?.name) entry.name = tc.function.name
                if (tc.function?.arguments) entry.argsJson += tc.function.arguments
              }
            }
          }
          if (json.choices?.[0]?.finish_reason) {
            streamFinishReason = json.choices[0].finish_reason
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
      for (const entry of toolCallAccumulator.values()) {
        const parsedArgs = parseToolArguments(entry.argsJson)
        streamToolCalls.push({
          id: entry.id,
          name: entry.name,
          input: parsedArgs.input,
          ...(parsedArgs.parseError ? { parseError: parsedArgs.parseError, rawArguments: parsedArgs.rawArguments } : {}),
        })
      }

      const promptTokens: number = streamUsage?.prompt_tokens ?? estimateFallbackPromptTokens(request)
      const completionTokens: number = streamUsage?.completion_tokens ?? Math.ceil((fullThoughts.length + fullContent.length) / 4)

      return {
        content: fullContent,
        thoughts: fullThoughts || undefined,
        toolCalls: streamToolCalls.length > 0 ? streamToolCalls : undefined,
        usage: withOptionalCacheUsage(
          {
            promptTokens,
            completionTokens,
            totalTokens: streamUsage?.total_tokens ?? (promptTokens + completionTokens),
          },
          {
            cacheReadTokens: streamUsage?.prompt_tokens_details?.cached_tokens,
          }
        ),
        finishReason: streamFinishReason === 'tool_calls' ? 'tool_use' : streamFinishReason === 'length' ? 'max_tokens' : 'stop',
      }
    }

    let guarded: GuardedProviderCall
    try {
      guarded = await providerFetch(
        `${endpointUrl}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
        },
        { callerSignal: options?.signal, provider: 'openai' }
      )
    } catch (err) {
      if (isProviderError(err)) throw err
      throw new Error(`[OpenAIAdapter] Network error: ${String(err)}`)
    }

    if (!guarded.response.ok) {
      const errorText = await guarded.text()
      throw createProviderHttpError('OpenAIAdapter', 'openai', guarded.response.status, errorText, guarded.response.headers?.get?.('retry-after'))
    }

    const json = await guarded.json() as any
    const message = json.choices?.[0]?.message
    const content: string = message?.content || ''
    const rawToolCalls = message?.tool_calls as any[] | undefined
    const toolCalls: RawToolCall[] = (rawToolCalls || []).map((tc: any) => {
      const parsedArgs = parseToolArguments(tc.function.arguments)
      return {
        id: tc.id,
        name: tc.function.name,
        input: parsedArgs.input,
        ...(parsedArgs.parseError ? { parseError: parsedArgs.parseError, rawArguments: parsedArgs.rawArguments } : {}),
      }
    })

    if (!content && toolCalls.length === 0) {
      throw new Error('[OpenAIAdapter] Empty response from API')
    }

    const promptTokens: number = json.usage?.prompt_tokens ?? estimateFallbackPromptTokens(request)
    const completionTokens: number = json.usage?.completion_tokens ?? Math.ceil(content.length / 4)

    return {
      content,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      usage: withOptionalCacheUsage(
        {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
        },
        {
          cacheReadTokens: json.usage?.prompt_tokens_details?.cached_tokens,
        }
      ),
      finishReason: json.choices?.[0]?.finish_reason === 'tool_calls' ? 'tool_use' : json.choices?.[0]?.finish_reason === 'length' ? 'max_tokens' : 'stop',
    }
  }
}
