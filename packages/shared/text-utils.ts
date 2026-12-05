const CALL_TOOL_REGEX = /<call_tool\b[^>]*\bname=(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/call_tool>/gi;
const STRIP_CALL_TOOL_REGEX = /<call_tool\b[^>]*>[\s\S]*?<\/call_tool>|<call_tool\b[^>]*\/>|<\/call_tool>/gi;

export interface ParsedToolCall {
  name: string;
  input: string;
}

export function parseToolCalls(text: string): ParsedToolCall[] {
  if (!text) return [];
  const toolCalls: ParsedToolCall[] = [];
  let match: RegExpExecArray | null;
  CALL_TOOL_REGEX.lastIndex = 0;
  while ((match = CALL_TOOL_REGEX.exec(text)) !== null) {
    const name = match[2].trim();
    const rawArgs = match[3].trim();
    const cleanArgs = rawArgs
      .replace(/^\s*```(?:json)?\s*\r?\n?/i, '')
      .replace(/\r?\n?\s*```\s*$/, '')
      .trim();
    toolCalls.push({ name, input: cleanArgs });
  }
  return toolCalls;
}

export function stripToolCalls(text: string): string {
  if (!text) return '';
  return text.replace(STRIP_CALL_TOOL_REGEX, '').trim();
}
