import type { ContextPacket, ExecutionMetadata, HistoryMessage, LLMToolDefinition } from "../types.js";

/**
 * PERF-3 per-iteration context budget.
 *
 * ContextLimitMiddleware enforces the agent-context cap once, at assembly time.
 * Agentic loops then append monologue + tool-result turns every iteration and
 * re-call the LLM with the accumulated history — historically with no re-check,
 * so prompts grew past the cap (O(n²) prompt growth). This module provides the
 * shared accounting/trim helpers so EVERY LLM call can be re-checked against
 * the same cap the assembler used.
 */

export const CHARS_PER_TOKEN = 4;

/** Floor: don't enforce below 1000 tokens (prevents destroying reasoning). */
export const MIN_EFFECTIVE_CAP_TOKENS = 1000;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** Tool JSON schemas ride along on every call but were never counted. */
export function estimateToolSchemaTokens(tools?: LLMToolDefinition[] | null): number {
  if (!tools || tools.length === 0) return 0;
  try {
    return estimateTokens(JSON.stringify(tools));
  } catch {
    return 0;
  }
}

export interface ContextCapInput {
  agentContextTokenCap?: unknown;
  customContextTokenCap?: unknown;
  maxTokenBudget?: number;
}

/**
 * Single source of truth for cap resolution, shared by ContextLimitMiddleware
 * (assembly time) and the per-iteration re-check (via policies.maxTokenBudget,
 * which ContextLimit clamps to the resolved effective cap).
 * Precedence: agent.contextTokenCap > customOverrides.contextTokenCap > packet.policies.maxTokenBudget.
 */
export function resolveEffectiveContextCap(input: ContextCapInput): number | null {
  const candidates = [input.agentContextTokenCap, input.customContextTokenCap];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && candidate > 0) {
      return Math.max(candidate, MIN_EFFECTIVE_CAP_TOKENS);
    }
  }
  if (typeof input.maxTokenBudget === "number" && input.maxTokenBudget > 0) {
    return Math.max(input.maxTokenBudget, MIN_EFFECTIVE_CAP_TOKENS);
  }
  return null;
}

/**
 * Runtime-side view of the same cap: after assembly, ContextLimitMiddleware has
 * clamped policies.maxTokenBudget down to the effective cap, so agentic loops
 * can read the cap from the packet without access to the build context.
 */
export function resolvePacketContextCap(packet: ContextPacket): number | null {
  const budget = packet.policies?.maxTokenBudget;
  if (typeof budget !== "number" || budget <= 0) return null;
  return Math.max(budget, MIN_EFFECTIVE_CAP_TOKENS);
}

export interface PromptTokenAccount {
  systemPromptTokens: number;
  /** Per-history-entry token estimates, index-aligned with the input history. */
  historyTokens: number[];
  /** userPrompt tokens including the memory-preview prefix when present. */
  userPromptTokens: number;
  toolSchemaTokens: number;
  totalTokens: number;
}

/** Estimate tokens for one history entry, including tool call payloads and thinking blocks. */
export function estimateHistoryEntryTokens(
  h: Pick<HistoryMessage, "content"> &
    Partial<Pick<HistoryMessage, "toolCalls" | "toolName" | "toolCallId" | "thinkingBlocks" | "reasoningItems">>
): number {
  let tokens = estimateTokens(h.content || "");
  if (h.toolName) tokens += estimateTokens(h.toolName);
  if (h.toolCallId) tokens += estimateTokens(h.toolCallId);
  if (h.toolCalls && h.toolCalls.length > 0) {
    try {
      tokens += estimateTokens(JSON.stringify(h.toolCalls));
    } catch {}
  }
  if (h.thinkingBlocks && h.thinkingBlocks.length > 0) {
    try {
      tokens += estimateTokens(JSON.stringify(h.thinkingBlocks));
    } catch {}
  }
  if (h.reasoningItems && h.reasoningItems.length > 0) {
    try {
      tokens += estimateTokens(JSON.stringify(h.reasoningItems));
    } catch {}
  }
  return tokens;
}

export interface atomicTurnGroup {
  indices: number[];
  isSelf: boolean;
  tokens: number;
}

/**
 * Partition history into atomic turn groups so trimming never splits an
 * assistant(toolCalls) turn from its immediately following role:'tool' results
 * (which causes provider HTTP 400 orphan tool_use/tool_result errors).
 * Unattached role:'tool' entries (with no preceding assistant toolCalls) remain
 * standalone non-self groups so they stay trimmable before any SELF turn.
 */
export function groupAtomicTurns<M extends HistoryMessage>(
  history: ReadonlyArray<M>,
  tokenCounts?: ReadonlyArray<number>
): atomicTurnGroup[] {
  const groups: atomicTurnGroup[] = [];
  let i = 0;
  while (i < history.length) {
    const entry = history[i];
    const entryTokens = tokenCounts ? tokenCounts[i] : estimateHistoryEntryTokens(entry);
    if (entry.role === "assistant" && Array.isArray(entry.toolCalls) && entry.toolCalls.length > 0) {
      const indices: number[] = [i];
      let groupTokens = entryTokens;
      let isSelf = Boolean(entry.isSelf);
      const expectedCallIds = new Set(
        entry.toolCalls.map((tc) => tc.id).filter((id): id is string => typeof id === "string" && id.length > 0)
      );
      let j = i + 1;
      while (j < history.length && history[j].role === "tool") {
        const toolEntry = history[j];
        if (
          expectedCallIds.size > 0 &&
          toolEntry.toolCallId &&
          !expectedCallIds.has(toolEntry.toolCallId)
        ) {
          break;
        }
        indices.push(j);
        groupTokens += tokenCounts ? tokenCounts[j] : estimateHistoryEntryTokens(toolEntry);
        if (toolEntry.isSelf) isSelf = true;
        j++;
      }
      groups.push({ indices, isSelf, tokens: groupTokens });
      i = j;
    } else {
      groups.push({ indices: [i], isSelf: Boolean(entry.isSelf), tokens: entryTokens });
      i++;
    }
  }
  return groups;
}

/**
 * Estimate the token footprint of an assembled prompt exactly as the provider
 * adapter will receive it: systemPrompt + (preview-prefixed userPrompt) +
 * every history entry (including toolCalls / thinkingBlocks) + serialized tool schemas.
 */
export function accountPromptTokens(input: {
  systemPrompt: string;
  history: ReadonlyArray<
    Pick<HistoryMessage, "content"> &
      Partial<Pick<HistoryMessage, "toolCalls" | "toolName" | "toolCallId" | "thinkingBlocks" | "reasoningItems">>
  >;
  userPrompt: string;
  memoryPreviewBlock?: string;
  tools?: LLMToolDefinition[] | null;
}): PromptTokenAccount {
  // Mirrors RuntimeKernel.buildUserPrompt: `${preview}\n\n${base}`.
  const userChars = input.memoryPreviewBlock
    ? input.memoryPreviewBlock.length + 2 + input.userPrompt.length
    : input.userPrompt.length;
  const historyTokens = input.history.map((h) => estimateHistoryEntryTokens(h));
  const systemPromptTokens = estimateTokens(input.systemPrompt);
  const userPromptTokens = Math.ceil(userChars / CHARS_PER_TOKEN);
  const toolSchemaTokens = estimateToolSchemaTokens(input.tools);
  const historyTotal = historyTokens.reduce((sum, t) => sum + t, 0);
  return {
    systemPromptTokens,
    historyTokens,
    userPromptTokens,
    toolSchemaTokens,
    totalTokens: systemPromptTokens + userPromptTokens + toolSchemaTokens + historyTotal,
  };
}

export interface TrimmedHistory<M> {
  history: M[];
  trimmed: boolean;
  removedCount: number;
  removedTokens: number;
  totalTokensBefore: number;
  totalTokensAfter: number;
}

/**
 * Trim policy (PERF-3): fit fixed pieces + history under capTokens by dropping
 * history only — never the system prompt, user input, preview, or tool schemas.
 *
 * Pass 1: oldest non-self ([OTHER]/tool-result) entries first.
 * Pass 2: oldest self entries if still over — but the LAST self/monologue turn
 *         is always preserved, even when the cap cannot be met without it.
 * Returns the identical array reference untouched when already within budget.
 */
export function trimHistoryToCap<M extends HistoryMessage>(
  history: M[],
  opts: { capTokens: number; fixedTokens: number }
): TrimmedHistory<M> {
  const tokens = history.map((h) => estimateHistoryEntryTokens(h));
  const totalBefore = opts.fixedTokens + tokens.reduce((sum, t) => sum + t, 0);

  let excess = totalBefore - opts.capTokens;
  if (excess <= 0) {
    return { history, trimmed: false, removedCount: 0, removedTokens: 0, totalTokensBefore: totalBefore, totalTokensAfter: totalBefore };
  }

  const groups = groupAtomicTurns(history, tokens);
  const removedFlags = new Array<boolean>(history.length).fill(false);
  let lastSelfGroupIdx = -1;
  for (let g = 0; g < groups.length; g++) {
    if (groups[g].isSelf) lastSelfGroupIdx = g;
  }

  // Pass 1: oldest non-self atomic groups first
  for (let g = 0; g < groups.length && excess > 0; g++) {
    if (groups[g].isSelf) continue;
    for (const idx of groups[g].indices) removedFlags[idx] = true;
    excess -= groups[g].tokens;
  }
  // Pass 2: oldest self atomic groups next, protecting the newest self group
  // (including its attached role:'tool' results so tool pairs stay intact).
  for (let g = 0; g < groups.length && excess > 0; g++) {
    if (!groups[g].isSelf || g === lastSelfGroupIdx) continue;
    for (const idx of groups[g].indices) removedFlags[idx] = true;
    excess -= groups[g].tokens;
  }

  const kept: M[] = [];
  let removedCount = 0;
  let removedTokens = 0;
  for (let i = 0; i < history.length; i++) {
    if (removedFlags[i]) {
      removedCount++;
      removedTokens += tokens[i];
    } else {
      kept.push(history[i]);
    }
  }

  if (removedCount === 0) {
    return { history, trimmed: false, removedCount: 0, removedTokens: 0, totalTokensBefore: totalBefore, totalTokensAfter: totalBefore };
  }

  const totalAfter = totalBefore - removedTokens;
  return { history: kept, trimmed: true, removedCount, removedTokens, totalTokensBefore: totalBefore, totalTokensAfter: totalAfter };
}

export interface PerIterationBudgetOptions {
  /** Drop the memory preview for iterations > 1 (it is already in history context). */
  dropMemoryPreview?: boolean;
  iterationIndex?: number;
}

/**
 * Re-check one LLM call's assembled prompt against the assembler's cap and
 * trim history if needed. Returns the identical packet reference when nothing
 * changes (under-cap runs stay byte-identical).
 */
export function enforcePerIterationBudget(
  packet: ContextPacket,
  opts: PerIterationBudgetOptions = {}
): ContextPacket {
  let source = packet;
  if (opts.dropMemoryPreview && source.memoryPreviewBlock !== undefined) {
    source = { ...source, memoryPreviewBlock: undefined };
  }

  const cap = resolvePacketContextCap(source);
  if (!cap) return source;

  const account = accountPromptTokens({
    systemPrompt: source.systemPrompt,
    history: source.history,
    userPrompt: source.userInput,
    memoryPreviewBlock: source.memoryPreviewBlock,
    tools: source.tools,
  });
  const historyTotal = account.historyTokens.reduce((sum, t) => sum + t, 0);
  const result = trimHistoryToCap(source.history, { capTokens: cap, fixedTokens: account.totalTokens - historyTotal });

  if (!result.trimmed && source === packet) return packet;

  const metadata: ExecutionMetadata = { ...source.metadata };
  (metadata as unknown as Record<string, unknown>).perIterationBudget = {
    iterationIndex: opts.iterationIndex,
    capTokens: cap,
    totalTokensBefore: result.totalTokensBefore,
    totalTokensAfter: result.totalTokensAfter,
    removedCount: result.removedCount,
    removedTokens: result.removedTokens,
    memoryPreviewDropped: source !== packet,
  };
  return { ...source, history: result.history, metadata };
}
