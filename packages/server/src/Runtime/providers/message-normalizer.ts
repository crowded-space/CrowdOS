import type { LLMRequest } from '../types.js';

export function shouldAppendUserPrompt(request: LLMRequest): boolean {
  if (!request.userPrompt || request.userPrompt.trim().length === 0) {
    return false;
  }
  if (
    request.history &&
    request.history.length > 0 &&
    request.history[request.history.length - 1].role === 'tool'
  ) {
    return false;
  }
  return true;
}

export function parseToolArguments(rawJson: string | undefined): {
  input: Record<string, unknown>;
  parseError?: string;
  rawArguments?: string;
} {
  if (!rawJson || !rawJson.trim()) {
    return { input: {} };
  }
  try {
    const parsed = JSON.parse(rawJson);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { input: parsed as Record<string, unknown> };
    }
    return {
      input: {},
      parseError: 'Tool arguments must be a JSON object',
      rawArguments: rawJson,
    };
  } catch (err) {
    return {
      input: {},
      parseError: err instanceof Error ? err.message : String(err),
      rawArguments: rawJson,
    };
  }
}

export function estimateFallbackPromptTokens(request: LLMRequest): number {
  let chars = (request.systemPrompt || '').length + (request.userPrompt || '').length;
  if (request.history) {
    for (const msg of request.history) {
      chars += (msg.content || '').length;
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        chars += JSON.stringify(msg.toolCalls).length;
      }
    }
  }
  if (request.tools && request.tools.length > 0) {
    chars += JSON.stringify(request.tools).length;
  }
  return Math.ceil(chars / 4);
}
