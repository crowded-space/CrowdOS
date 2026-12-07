import { createHash } from 'node:crypto'
import type { ModelModuleConfig, TokenUsage } from '../types.js'

export interface AnthropicSystemBlock {
  type: 'text'
  text: string
  cache_control?: { type: 'ephemeral' }
}

const MAX_ANTHROPIC_BREAKPOINTS = 3

/**
 * Returns true only when targeting the official OpenAI API endpoint.
 * Prevents leaking `prompt_cache_key` to proxies, localhost, Groq, OpenRouter, or custom endpoints.
 */
export function isOfficialOpenAiEndpoint(
  config: Pick<ModelModuleConfig, 'provider' | 'endpointUrl'>
): boolean {
  if (config.provider !== 'openai') return false
  const rawUrl = config.endpointUrl?.trim()
  if (!rawUrl) return true
  try {
    const parsed = new URL(rawUrl)
    return parsed.hostname.toLowerCase() === 'api.openai.com'
  } catch {
    return false
  }
}

/**
 * Formats a raw cache key into a deterministic 36-char `cos_<sha256_32>` identifier
 * well under OpenAI's 64-char `prompt_cache_key` limit.
 */
export function formatOpenAiPromptCacheKey(rawKey?: string): string | undefined {
  if (!rawKey) return undefined
  const digest = createHash('sha256').update(rawKey).digest('hex').slice(0, 32)
  return `cos_${digest}`
}

/**
 * Splits `systemPrompt` into static (cache-tagged) and volatile (untagged) Anthropic blocks
 * when `staticLength` is provided; returns the raw string unchanged otherwise.
 */
export function buildAnthropicSystemBlocks(
  systemPrompt: string,
  staticLength?: number
): string | AnthropicSystemBlock[] {
  if (staticLength === undefined) return systemPrompt
  if (!systemPrompt) return systemPrompt

  const clamped = Math.max(0, Math.min(staticLength, systemPrompt.length))
  const staticPart = systemPrompt.slice(0, clamped)
  const volatilePart = systemPrompt.slice(clamped)

  const blocks: AnthropicSystemBlock[] = []
  if (staticPart.length > 0) {
    blocks.push({
      type: 'text',
      text: staticPart,
      cache_control: { type: 'ephemeral' },
    })
  }
  if (volatilePart.length > 0) {
    blocks.push({
      type: 'text',
      text: volatilePart,
    })
  }
  return blocks
}

/**
 * Applies up to 3 Anthropic `cache_control: { type: 'ephemeral' }` breakpoints:
 * 1. Static system block (already tagged by `buildAnthropicSystemBlocks`)
 * 2. Last tool definition in `body.tools`
 * 3. Latest taggable non-empty text or tool_result block in `body.messages[0 .. length - 2]`
 *    (skipping `thinking`, `redacted_thinking`, and empty text blocks).
 *
 * No-op when `staticLength === undefined`.
 */
export function applyAnthropicCacheBreakpoints(
  body: Record<string, unknown>,
  staticLength?: number
): void {
  if (staticLength === undefined) return

  let breakpoints = 0
  if (Array.isArray(body.system)) {
    for (const block of body.system) {
      if (block && typeof block === 'object' && 'cache_control' in block && (block as any).cache_control) {
        breakpoints++
      }
    }
  }

  if (breakpoints < MAX_ANTHROPIC_BREAKPOINTS && Array.isArray(body.tools) && body.tools.length > 0) {
    const lastTool = body.tools[body.tools.length - 1]
    if (lastTool && typeof lastTool === 'object') {
      ;(lastTool as Record<string, unknown>).cache_control = { type: 'ephemeral' }
      breakpoints++
    }
  }

  if (breakpoints < MAX_ANTHROPIC_BREAKPOINTS && Array.isArray(body.messages) && body.messages.length >= 2) {
    for (let i = body.messages.length - 2; i >= 0; i--) {
      const msg = body.messages[i]
      if (!msg || typeof msg !== 'object') continue
      const record = msg as Record<string, unknown>

      if (typeof record.content === 'string') {
        if (record.content.length > 0) {
          record.content = [
            {
              type: 'text',
              text: record.content,
              cache_control: { type: 'ephemeral' },
            },
          ]
          breakpoints++
          break
        }
        continue
      }

      if (Array.isArray(record.content)) {
        let tagged = false
        for (let j = record.content.length - 1; j >= 0; j--) {
          const part = record.content[j]
          if (!part || typeof part !== 'object') continue
          const block = part as Record<string, unknown>
          if (block.type === 'thinking' || block.type === 'redacted_thinking') continue
          if (block.type === 'text') {
            if (typeof block.text === 'string' && block.text.length > 0) {
              block.cache_control = { type: 'ephemeral' }
              tagged = true
              break
            }
            continue
          }
          if (block.type === 'tool_result') {
            block.cache_control = { type: 'ephemeral' }
            tagged = true
            break
          }
        }
        if (tagged) {
          breakpoints++
          break
        }
      }
    }
  }
}

/**
 * Attaches optional `cacheReadTokens` / `cacheWriteTokens` only when > 0,
 * keeping non-cached `TokenUsage` objects free of zeroed keys for `.toEqual(...)` parity.
 */
export function withOptionalCacheUsage(
  base: { promptTokens: number; completionTokens: number; totalTokens: number },
  cache?: { cacheReadTokens?: number; cacheWriteTokens?: number }
): TokenUsage {
  const usage: TokenUsage = {
    promptTokens: base.promptTokens,
    completionTokens: base.completionTokens,
    totalTokens: base.totalTokens,
  }
  if (typeof cache?.cacheReadTokens === 'number' && cache.cacheReadTokens > 0) {
    usage.cacheReadTokens = cache.cacheReadTokens
  }
  if (typeof cache?.cacheWriteTokens === 'number' && cache.cacheWriteTokens > 0) {
    usage.cacheWriteTokens = cache.cacheWriteTokens
  }
  return usage
}
