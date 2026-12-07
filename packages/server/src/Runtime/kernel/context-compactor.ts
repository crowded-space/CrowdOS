import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { eq } from 'drizzle-orm';
import { getDb } from '../../shared/config/database.js';
import { compressedSummaries, modelModules } from '../../db/schema.js';
import { filesystemGate } from '../../Filesystem/filesystem-gate.js';
import {
  DEFAULT_WORKSPACE_SCOPE,
  resolveLocalStoreDir,
  withStoreLock,
} from '../../shared/core/local-file.js';
import {
  loadRoutingModules,
  resolveModelModule,
  routingEnabled,
} from '../../shared/core/model-routing.js';
import { ProviderRegistry } from '../providers/provider-registry.js';
import { accountPromptTokens, groupAtomicTurns } from './context-budget.js';
import { sanitizeStoreSegment } from './tool-output-formatter.js';
import type {
  HistoryMessage,
  LLMToolDefinition,
  ModelModuleConfig,
  TokenUsage,
} from '../types.js';

export const DEFAULT_COMPACTION_TRIGGER_RATIO = 0.75;

const PRUNE_MIN_TOOL_CHARS = 200;
const SPILLOVER_POINTER_RE = /(\.crowdos\/tool-outputs\/[^\s)\]]+\.log)/;

export function resolveCompactionTriggerRatio(): number {
  const raw = process.env.COMPACTION_TRIGGER_RATIO?.trim();
  if (!raw) return DEFAULT_COMPACTION_TRIGGER_RATIO;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed > 0.1 && parsed <= 0.99) {
    return parsed;
  }
  return DEFAULT_COMPACTION_TRIGGER_RATIO;
}

export interface localSummaryRecord {
  id: string;
  channelId: string;
  workspaceId: string;
  summary: string;
  coversUpToSeq: number;
  createdAt: string;
}

export interface persistCompactionSummaryInput {
  workspaceId?: string | null;
  channelId: string;
  summary: string;
  coversUpToSeq: number;
}

export interface persistCompactionSummaryResult {
  record: localSummaryRecord;
  persistedLocal: boolean;
  persistedPg: boolean;
}

async function resolveContainedSummaryFile(
  workspaceId: string | null | undefined,
  channelId: string,
  createDir: boolean,
): Promise<string | null> {
  const storeDir = resolveLocalStoreDir(workspaceId);
  const rootDir = path.join(storeDir, 'summaries');

  try {
    const rootStat = await fs.lstat(rootDir);
    if (rootStat.isSymbolicLink()) {
      throw new Error('Refusing symlinked summaries store directory');
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    if (!createDir) return null;
    await fs.mkdir(rootDir, { recursive: true });
  }

  const rootReal = await fs.realpath(rootDir);
  const safeChannel = sanitizeStoreSegment(channelId, 'channel');
  const targetFile = path.join(rootReal, `${safeChannel}.jsonl`);
  const targetDirReal = await fs.realpath(path.dirname(targetFile));

  if (!filesystemGate.isInsideRoot(targetDirReal, rootReal)) {
    throw new Error('Summary target directory escaped store root');
  }

  try {
    const fileStat = await fs.lstat(targetFile);
    if (fileStat.isSymbolicLink()) {
      throw new Error('Refusing symlinked summary JSONL file');
    }
    const targetReal = await fs.realpath(targetFile);
    if (!filesystemGate.isInsideRoot(targetReal, rootReal)) {
      throw new Error('Summary file escaped store root');
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }

  return targetFile;
}

function parseSummaryJsonlLines(raw: string, channelId: string): localSummaryRecord[] {
  const records: localSummaryRecord[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<localSummaryRecord>;
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed.summary === 'string' &&
        parsed.summary.length > 0 &&
        typeof parsed.coversUpToSeq === 'number' &&
        parsed.channelId === channelId
      ) {
        records.push({
          id: typeof parsed.id === 'string' ? parsed.id : '',
          channelId: parsed.channelId,
          workspaceId: typeof parsed.workspaceId === 'string' ? parsed.workspaceId : DEFAULT_WORKSPACE_SCOPE,
          summary: parsed.summary,
          coversUpToSeq: parsed.coversUpToSeq,
          createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
        });
      }
    } catch {
      // Skip torn trailing JSONL line
    }
  }
  return records;
}

/**
 * Read the freshest local JSONL summary for (workspaceId, channelId).
 * Returns null if missing; throws on symlink/root-escape tampering.
 */
export async function readLatestLocalSummary(
  workspaceId: string | null | undefined,
  channelId: string,
): Promise<localSummaryRecord | null> {
  const targetFile = await resolveContainedSummaryFile(workspaceId, channelId, false);
  if (!targetFile) return null;

  let raw: string;
  try {
    raw = await fs.readFile(targetFile, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }

  const records = parseSummaryJsonlLines(raw, channelId);
  if (records.length === 0) return null;

  let latest = records[0];
  for (let i = 1; i < records.length; i++) {
    const candidate = records[i];
    if (
      candidate.coversUpToSeq > latest.coversUpToSeq ||
      (candidate.coversUpToSeq === latest.coversUpToSeq && candidate.createdAt >= latest.createdAt)
    ) {
      latest = candidate;
    }
  }
  return latest;
}

/**
 * Persist a compaction summary local-first to
 * `<resolveLocalStoreDir(workspaceId)>/summaries/<safeChannel>.jsonl`,
 * then best-effort replicate to PG `compressed_summaries`.
 */
export async function persistCompactionSummary(
  input: persistCompactionSummaryInput,
): Promise<persistCompactionSummaryResult> {
  const targetFile = await resolveContainedSummaryFile(input.workspaceId, input.channelId, true);
  if (!targetFile) {
    throw new Error('Unable to resolve summary file path');
  }

  const record: localSummaryRecord = {
    id: randomUUID(),
    channelId: input.channelId,
    workspaceId: input.workspaceId?.trim() || DEFAULT_WORKSPACE_SCOPE,
    summary: input.summary,
    coversUpToSeq: input.coversUpToSeq,
    createdAt: new Date().toISOString(),
  };

  await withStoreLock(`summaries:${targetFile}`, async () => {
    await fs.appendFile(targetFile, JSON.stringify(record) + '\n', 'utf8');
  });

  let persistedPg = false;
  try {
    const db = getDb();
    await db.insert(compressedSummaries).values({
      id: record.id,
      channelId: record.channelId,
      summary: record.summary,
      coversUpToSeq: record.coversUpToSeq,
    });
    persistedPg = true;
  } catch {
    // PG replica is best-effort; local-first JSONL remains authoritative offline.
  }

  return {
    record,
    persistedLocal: true,
    persistedPg,
  };
}

export interface pruneToolResultsOutcome<M extends HistoryMessage> {
  history: M[];
  prunedCount: number;
  prunedChars: number;
}

/**
 * Step 1 (zero-LLM): prune `role: 'tool'` bodies > 200 chars in atomic turn
 * groups older than the newest `protectRecentGroups`, preserving any
 * `.crowdos/tool-outputs/...` spillover pointer.
 */
export function pruneOldToolResults<M extends HistoryMessage>(
  history: ReadonlyArray<M>,
  protectRecentGroups = 2,
): pruneToolResultsOutcome<M> {
  const groups = groupAtomicTurns(history);
  if (groups.length <= protectRecentGroups) {
    return { history: [...history], prunedCount: 0, prunedChars: 0 };
  }

  const pruneGroupLimit = groups.length - Math.max(0, protectRecentGroups);
  const indicesToPrune = new Set<number>();
  for (let g = 0; g < pruneGroupLimit; g++) {
    for (const idx of groups[g].indices) {
      if (history[idx].role === 'tool' && history[idx].content.length > PRUNE_MIN_TOOL_CHARS) {
        indicesToPrune.add(idx);
      }
    }
  }

  if (indicesToPrune.size === 0) {
    return { history: [...history], prunedCount: 0, prunedChars: 0 };
  }

  let prunedCount = 0;
  let prunedChars = 0;
  const nextHistory = history.map((msg, idx) => {
    if (!indicesToPrune.has(idx)) return msg;
    const origLen = msg.content.length;
    const spilloverMatch = msg.content.match(SPILLOVER_POINTER_RE);
    const replacement = spilloverMatch
      ? `[tool output pruned (${origLen} chars); full output at ${spilloverMatch[1]}]`
      : `[tool output pruned (${origLen} chars)]`;
    if (replacement.length >= origLen) return msg;
    prunedCount++;
    prunedChars += origLen - replacement.length;
    return { ...msg, content: replacement };
  });

  return { history: nextHistory, prunedCount, prunedChars };
}

export interface proactiveCompactionCheckInput {
  systemPrompt: string;
  history: ReadonlyArray<HistoryMessage>;
  userInput: string;
  memoryPreviewBlock?: string;
  tools?: LLMToolDefinition[] | null;
  capTokens: number | null;
  ratio?: number;
}

export function shouldProactivelyCompact(input: proactiveCompactionCheckInput): boolean {
  if (!input.capTokens || input.capTokens <= 0) return false;
  const ratio = input.ratio ?? resolveCompactionTriggerRatio();
  const account = accountPromptTokens({
    systemPrompt: input.systemPrompt,
    history: input.history,
    userPrompt: input.userInput,
    memoryPreviewBlock: input.memoryPreviewBlock,
    tools: input.tools,
  });
  return account.totalTokens > input.capTokens * ratio;
}

export interface compactContextInput {
  history: HistoryMessage[];
  systemPrompt: string;
  userInput: string;
  memoryPreviewBlock?: string;
  tools?: LLMToolDefinition[] | null;
  capTokens?: number | null;
  force?: boolean;
  protectRecentGroups?: number;
  workspaceId?: string | null;
  channelId: string;
  coversUpToSeq?: number;
  modelConfig?: ModelModuleConfig;
  abortSignal?: AbortSignal;
}

export interface compactContextResult {
  history: HistoryMessage[];
  compacted: boolean;
  strategy: 'none' | 'prune' | 'summarize' | 'truncate_fallback';
  prunedCount: number;
  usage?: TokenUsage;
  summary?: string;
  summaryPersisted: boolean;
}

async function resolveSummarizerConfig(
  fallback: ModelModuleConfig,
): Promise<ModelModuleConfig> {
  const clampMaxOut = (val?: number) => Math.min(val ?? 1024, 1024);
  const baseFallback: ModelModuleConfig = {
    ...fallback,
    thinkingLevel: 'none',
    maxOutputTokens: clampMaxOut(fallback.maxOutputTokens),
  };

  if (!routingEnabled()) return baseFallback;

  try {
    const availableModules = await loadRoutingModules();
    const decision = resolveModelModule({
      runtimeType: 'agentic',
      taskClass: 'summarize',
      availableModules,
      staticModuleId: null,
      requireCredential: true,
    });
    if (!decision.moduleId) return baseFallback;

    const chosenMeta = availableModules.find((m) => m.id === decision.moduleId);
    if (!chosenMeta || !ProviderRegistry.has(chosenMeta.provider)) {
      return baseFallback;
    }

    const db = getDb();
    const row = await db.query.modelModules.findFirst({
      where: eq(modelModules.id, decision.moduleId),
    });
    if (!row) return baseFallback;

    return {
      provider: String(row.provider),
      modelName: row.modelName,
      apiKey: row.apiKey ?? fallback.apiKey,
      endpointUrl: row.endpointUrl ?? undefined,
      apiEndpoint: row.apiEndpoint ?? undefined,
      thinkingLevel: 'none',
      temperature: 0.1,
      maxOutputTokens: clampMaxOut(row.maxOutputTokens ?? fallback.maxOutputTokens),
    };
  } catch {
    return baseFallback;
  }
}

function formatTurnsForSummary(messages: ReadonlyArray<HistoryMessage>): string {
  return messages
    .map((m, idx) => {
      const roleTag = m.toolName ? `${m.role}:${m.toolName}` : m.role;
      const toolCallsNote =
        m.toolCalls && m.toolCalls.length > 0
          ? ` [toolCalls: ${m.toolCalls.map((tc) => tc.name).join(', ')}]`
          : '';
      const body = m.content.length > 1200 ? `${m.content.slice(0, 1200)}... [truncated]` : m.content;
      return `[${idx + 1}] (${roleTag})${toolCallsNote}: ${body}`;
    })
    .join('\n');
}

const SUMMARIZER_SYSTEM_PROMPT = [
  'You are a conversation context compactor.',
  'Summarize the earlier conversation turns concisely and accurately using exactly these 5 sections:',
  '## Goal',
  '## Completed',
  '## Files Touched',
  '## Key Decisions',
  '## Open Items',
  'Preserve exact file paths, symbol names, tool outcomes, and unresolved errors. Do not invent facts.',
].join('\n');

/**
 * Structured two-step context compaction:
 * - Step 1: `pruneOldToolResults` (zero-LLM, atomic-group safe).
 * - Step 2: if still over threshold (or `force: true`), summarize older atomic
 *   turn groups via cheap-tier `summarize` routing (thinkingLevel: 'none'),
 *   persist local-first JSONL + best-effort PG, and inject a synthetic
 *   `role: 'user'` summary entry before kept recent atomic groups.
 */
export async function compactContext(
  input: compactContextInput,
): Promise<compactContextResult> {
  const protectRecentGroups = input.protectRecentGroups ?? 2;
  const step1 = pruneOldToolResults(input.history, protectRecentGroups);

  const stillOverThreshold = input.capTokens
    ? shouldProactivelyCompact({
        systemPrompt: input.systemPrompt,
        history: step1.history,
        userInput: input.userInput,
        memoryPreviewBlock: input.memoryPreviewBlock,
        tools: input.tools,
        capTokens: input.capTokens,
      })
    : false;

  if (!input.force && !stillOverThreshold) {
    return {
      history: step1.history,
      compacted: step1.prunedCount > 0,
      strategy: step1.prunedCount > 0 ? 'prune' : 'none',
      prunedCount: step1.prunedCount,
      summaryPersisted: false,
    };
  }

  const groups = groupAtomicTurns(step1.history);
  if (groups.length <= 1) {
    return {
      history: step1.history,
      compacted: step1.prunedCount > 0,
      strategy: step1.prunedCount > 0 ? 'prune' : 'none',
      prunedCount: step1.prunedCount,
      summaryPersisted: false,
    };
  }

  let splitGroupIdx = groups.length - protectRecentGroups;
  if (splitGroupIdx <= 0) {
    if (!input.force) {
      return {
        history: step1.history,
        compacted: step1.prunedCount > 0,
        strategy: step1.prunedCount > 0 ? 'prune' : 'none',
        prunedCount: step1.prunedCount,
        summaryPersisted: false,
      };
    }
    splitGroupIdx = 1;
  }

  const olderMessages: HistoryMessage[] = [];
  for (let g = 0; g < splitGroupIdx; g++) {
    for (const idx of groups[g].indices) {
      olderMessages.push(step1.history[idx]);
    }
  }

  const keptMessages: HistoryMessage[] = [];
  for (let g = splitGroupIdx; g < groups.length; g++) {
    for (const idx of groups[g].indices) {
      keptMessages.push(step1.history[idx]);
    }
  }

  let summarizerUsage: TokenUsage | undefined;

  if (input.modelConfig && ProviderRegistry.has(input.modelConfig.provider)) {
    try {
      const summarizerConfig = await resolveSummarizerConfig(input.modelConfig);
      const adapter = ProviderRegistry.get(summarizerConfig.provider);
      const transcript = formatTurnsForSummary(olderMessages);
      const response = await adapter.call(
        summarizerConfig,
        {
          systemPrompt: SUMMARIZER_SYSTEM_PROMPT,
          userPrompt: `Summarize these ${olderMessages.length} earlier turns:\n\n${transcript}`,
          history: [],
          temperature: 0.1,
          maxTokens: summarizerConfig.maxOutputTokens,
        },
        undefined,
        { signal: input.abortSignal },
      );

      summarizerUsage = response.usage;
      const summaryText = response.content?.trim();
      if (summaryText) {
        let summaryPersisted = false;
        try {
          const persisted = await persistCompactionSummary({
            workspaceId: input.workspaceId,
            channelId: input.channelId,
            summary: summaryText,
            coversUpToSeq: input.coversUpToSeq ?? 0,
          });
          summaryPersisted = persisted.persistedLocal;
        } catch {
          summaryPersisted = false;
        }

        const summaryMessage: HistoryMessage = {
          role: 'user',
          content: `[CONVERSATION COMPACTED SUMMARY]\n${summaryText}`,
          timestamp: new Date(),
        };

        return {
          history: [summaryMessage, ...keptMessages],
          compacted: true,
          strategy: 'summarize',
          prunedCount: step1.prunedCount,
          usage: summarizerUsage,
          summary: summaryText,
          summaryPersisted,
        };
      }
    } catch {
      // Fall through to honest truncation fallback
    }
  }

  const fallbackMessage: HistoryMessage = {
    role: 'user',
    content: `[truncated ${olderMessages.length} earlier turns due to context limit]`,
    timestamp: new Date(),
  };

  return {
    history: [fallbackMessage, ...keptMessages],
    compacted: true,
    strategy: 'truncate_fallback',
    prunedCount: step1.prunedCount,
    ...(summarizerUsage ? { usage: summarizerUsage } : {}),
    summaryPersisted: false,
  };
}
