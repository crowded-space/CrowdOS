import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ProviderContextLengthError,
  ProviderHttpError,
  createProviderHttpError,
  isContextLengthError,
} from '../providers/provider-errors.js';
import { ProviderRegistry } from '../providers/provider-registry.js';
import {
  DEFAULT_COMPACTION_TRIGGER_RATIO,
  compactContext,
  persistCompactionSummary,
  pruneOldToolResults,
  readLatestLocalSummary,
  resolveCompactionTriggerRatio,
  shouldProactivelyCompact,
} from './context-compactor.js';
import { groupAtomicTurns } from './context-budget.js';
import { HistoryCompressionMiddleware } from './middlewares/history-compression-middleware.js';
import { localStoreDirsForTests, setLocalStoreDirForTests } from '../../shared/core/local-file.js';
import * as databaseMod from '../../shared/config/database.js';
import type { HistoryMessage, IProviderAdapter, LLMResponse, ModelModuleConfig } from '../types.js';
import type { MutableContextPacket, ContextBuildContext } from './context-types.js';

describe('Stage 4B · ProviderContextLengthError & context-compactor', () => {
  const tempDirs: string[] = [];
  const originalDbUrl = process.env.DATABASE_URL;
  const originalRatio = process.env.COMPACTION_TRIGGER_RATIO;
  let providerCounter = 0;

  afterEach(async () => {
    setLocalStoreDirForTests(null);
    vi.restoreAllMocks();
    if (originalDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDbUrl;
    if (originalRatio === undefined) delete process.env.COMPACTION_TRIGGER_RATIO;
    else process.env.COMPACTION_TRIGGER_RATIO = originalRatio;

    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function makeTempRoot(prefix = 'compactor-test-'): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function makeMsg(
    role: HistoryMessage['role'],
    content: string,
    extra: Partial<HistoryMessage> = {},
  ): HistoryMessage {
    return {
      role,
      content,
      timestamp: new Date(),
      ...extra,
    };
  }

  describe('provider-errors classification', () => {
    it('classifies HTTP 400, 413, and 422 overflow errors as non-retryable ProviderContextLengthError', () => {
      const err400 = createProviderHttpError('OpenAI', 'openai', 400, 'Error: context_length_exceeded for model');
      expect(err400).toBeInstanceOf(ProviderContextLengthError);
      expect(isContextLengthError(err400)).toBe(true);
      expect(err400.retryable).toBe(false);
      expect(err400.status).toBe(400);

      const err413 = createProviderHttpError('Anthropic', 'anthropic', 413, 'Request body too large');
      expect(err413).toBeInstanceOf(ProviderContextLengthError);
      expect(isContextLengthError(err413)).toBe(true);
      expect(err413.retryable).toBe(false);
      expect(err413.status).toBe(413);

      const err422 = createProviderHttpError('Custom', 'custom', 422, 'Unprocessable: token limit exceeded');
      expect(err422).toBeInstanceOf(ProviderContextLengthError);
      expect(isContextLengthError(err422)).toBe(true);
      expect(err422.retryable).toBe(false);
      expect(err422.status).toBe(422);

      const nonOverflow400 = createProviderHttpError('OpenAI', 'openai', 400, 'Invalid JSON schema');
      expect(nonOverflow400).toBeInstanceOf(ProviderHttpError);
      expect(isContextLengthError(nonOverflow400)).toBe(false);

      const nonOverflow422 = createProviderHttpError('Custom', 'custom', 422, 'Missing required field');
      expect(isContextLengthError(nonOverflow422)).toBe(false);
    });
  });

  describe('resolveCompactionTriggerRatio & shouldProactivelyCompact', () => {
    it('defaults to 0.75 and validates COMPACTION_TRIGGER_RATIO in (0.1, 0.99]', () => {
      delete process.env.COMPACTION_TRIGGER_RATIO;
      expect(resolveCompactionTriggerRatio()).toBe(DEFAULT_COMPACTION_TRIGGER_RATIO);

      process.env.COMPACTION_TRIGGER_RATIO = '0.8';
      expect(resolveCompactionTriggerRatio()).toBe(0.8);

      process.env.COMPACTION_TRIGGER_RATIO = '0.05';
      expect(resolveCompactionTriggerRatio()).toBe(DEFAULT_COMPACTION_TRIGGER_RATIO);

      process.env.COMPACTION_TRIGGER_RATIO = '1.2';
      expect(resolveCompactionTriggerRatio()).toBe(DEFAULT_COMPACTION_TRIGGER_RATIO);

      process.env.COMPACTION_TRIGGER_RATIO = 'not-a-number';
      expect(resolveCompactionTriggerRatio()).toBe(DEFAULT_COMPACTION_TRIGGER_RATIO);
    });

    it('detects when prompt tokens exceed capTokens * ratio', () => {
      const largeHistory = [makeMsg('user', 'A'.repeat(4000))];
      expect(
        shouldProactivelyCompact({
          systemPrompt: 'sys',
          history: largeHistory,
          userInput: 'hi',
          capTokens: 1200,
          ratio: 0.75,
        }),
      ).toBe(true);

      expect(
        shouldProactivelyCompact({
          systemPrompt: 'sys',
          history: [makeMsg('user', 'short')],
          userInput: 'hi',
          capTokens: 1200,
          ratio: 0.75,
        }),
      ).toBe(false);
    });
  });

  describe('Step 1 · pruneOldToolResults', () => {
    it('prunes >200-char tool bodies older than newest 2 atomic groups while preserving spillover pointers and parallel tool pairs', () => {
      const oldBodyWithSpill =
        'HEAD_DATA_' +
        'X'.repeat(500) +
        '\n[... output truncated (500 chars omitted; full output saved to .crowdos/tool-outputs/run_1/call_1.log) ...]\n';
      const oldBodyPlain = 'Y'.repeat(450);
      const recentBody = 'Z'.repeat(500);

      const history: HistoryMessage[] = [
        // Group 0 (old parallel tool call + 2 results)
        makeMsg('assistant', 'Calling two tools', {
          isSelf: true,
          toolCalls: [
            { id: 'c1', name: 'read_file', input: { path: 'a.ts' } },
            { id: 'c2', name: 'read_file', input: { path: 'b.ts' } },
          ],
        }),
        makeMsg('tool', oldBodyWithSpill, { toolCallId: 'c1', toolName: 'read_file' }),
        makeMsg('tool', oldBodyPlain, { toolCallId: 'c2', toolName: 'read_file' }),
        // Group 1 (recent 1)
        makeMsg('user', 'Next question'),
        // Group 2 (recent 2, parallel tool pair)
        makeMsg('assistant', 'Reading c.ts', {
          isSelf: true,
          toolCalls: [{ id: 'c3', name: 'read_file', input: { path: 'c.ts' } }],
        }),
        makeMsg('tool', recentBody, { toolCallId: 'c3', toolName: 'read_file' }),
      ];

      const res = pruneOldToolResults(history, 2);
      expect(res.prunedCount).toBe(2);
      expect(res.history[1].content).toContain('[tool output pruned');
      expect(res.history[1].content).toContain('.crowdos/tool-outputs/run_1/call_1.log');
      expect(res.history[2].content).toContain('[tool output pruned');
      // Recent atomic group is untouched
      expect(res.history[5].content).toBe(recentBody);
      // Atomic groups remain intact
      const groups = groupAtomicTurns(res.history);
      expect(groups).toHaveLength(3);
      expect(groups[0].indices).toEqual([0, 1, 2]);
      expect(groups[2].indices).toEqual([4, 5]);
    });
  });

  describe('Step 2 · structured summary, local-first JSONL store & HistoryCompressionMiddleware', () => {
    it('persists local JSONL strictly inside <testStore>/<ws>/vfs/.crowdos/summaries/, isolates workspaces, neutralizes traversal/CON, and works offline', async () => {
      delete process.env.DATABASE_URL;
      const storeBase = await makeTempRoot('store-');
      setLocalStoreDirForTests(storeBase);

      const provider = `compactor-sum-${++providerCounter}`;
      let seenThinkingLevel: string | undefined;
      const adapter: IProviderAdapter = {
        provider,
        supportsStreaming: false,
        supportsTools: false,
        async call(cfg): Promise<LLMResponse> {
          seenThinkingLevel = cfg.thinkingLevel;
          return {
            content: '## Goal\nFix bug\n## Completed\nRead files\n## Files Touched\n- a.ts\n## Key Decisions\nUse JSONL\n## Open Items\nNone',
            usage: { promptTokens: 42, completionTokens: 18, totalTokens: 60 },
            finishReason: 'stop',
          };
        },
      };
      ProviderRegistry.register(adapter);

      const history: HistoryMessage[] = [
        makeMsg('user', 'First request ' + 'A'.repeat(600)),
        makeMsg('assistant', 'Working ' + 'B'.repeat(600), { isSelf: true }),
        makeMsg('user', 'Second request'),
        makeMsg('assistant', 'Recent tool call', {
          isSelf: true,
          toolCalls: [{ id: 'c_recent', name: 'read_file', input: { path: 'x.ts' } }],
        }),
        makeMsg('tool', 'recent result', { toolCallId: 'c_recent', toolName: 'read_file' }),
      ];

      const modelConfig: ModelModuleConfig = {
        provider,
        modelName: 'test-model',
        thinkingLevel: 'high',
        maxOutputTokens: 4096,
      };

      const evilChannel = '../../evil/CON';
      const result = await compactContext({
        history,
        systemPrompt: 'sys',
        userInput: 'continue',
        capTokens: 1000,
        force: true,
        workspaceId: 'ws-alpha',
        channelId: evilChannel,
        coversUpToSeq: 12,
        modelConfig,
      });

      expect(result.compacted).toBe(true);
      expect(result.strategy).toBe('summarize');
      expect(result.summaryPersisted).toBe(true);
      expect(result.usage).toEqual({ promptTokens: 42, completionTokens: 18, totalTokens: 60 });
      expect(seenThinkingLevel).toBe('none');
      expect(result.history[0].role).toBe('user');
      expect(result.history[0].content).toContain('[CONVERSATION COMPACTED SUMMARY]');
      // Kept recent atomic pair intact
      expect(result.history.some((m) => m.toolCallId === 'c_recent')).toBe(true);

      // Verify disk path containment & workspace isolation
      const alphaDirs = localStoreDirsForTests('ws-alpha');
      const alphaSummariesDir = path.join(alphaDirs.crowdos, 'summaries');
      const files = await fs.readdir(alphaSummariesDir);
      expect(files).toHaveLength(1);
      expect(files[0]).not.toContain('..');
      expect(files[0].toUpperCase()).not.toBe('CON.JSONL');

      expect(await readLatestLocalSummary('ws-alpha', evilChannel)).toMatchObject({
        channelId: evilChannel,
        workspaceId: 'ws-alpha',
        coversUpToSeq: 12,
      });
      expect(await readLatestLocalSummary('ws-beta', evilChannel)).toBeNull();

      // Verify HistoryCompressionMiddleware reads local JSONL offline (DATABASE_URL unset)
      const middleware = new HistoryCompressionMiddleware();
      const packet: MutableContextPacket = {
        userPrompt: 'continue',
        systemPromptBlocks: [],
        history: [],
        tools: [],
        policies: {
          maxTokenBudget: 8000,
          maxIterations: 5,
          allowToolCalls: true,
          allowSpawn: false,
          allowDelegation: false,
          loopDetection: true,
          streamOutput: false,
        },
        metadata: {
          runtimeType: 'agentic',
          provider,
          modelName: 'test-model',
          modelModuleId: 'm1',
          startedAt: new Date(),
        },
      };
      await middleware.process(packet, {
        channelId: evilChannel,
        workspaceId: 'ws-alpha',
        userInput: 'continue',
      } as ContextBuildContext);

      const injected = packet.systemPromptBlocks.find((b) => b.id === 'compressed_history_summary');
      expect(injected).toBeDefined();
      expect(injected?.priority).toBe(76);
      expect(injected?.content).toContain('Covers seq <= 12');
      expect(injected?.content).toContain('## Goal');
    });

    it('reconciles PG replica when PG has a higher coversUpToSeq than local JSONL', async () => {
      const storeBase = await makeTempRoot('reconcile-');
      setLocalStoreDirForTests(storeBase);

      await persistCompactionSummary({
        workspaceId: 'ws-rec',
        channelId: 'ch-rec',
        summary: 'Local older summary',
        coversUpToSeq: 5,
      });

      vi.spyOn(databaseMod, 'getDb').mockReturnValue({
        query: {
          compressedSummaries: {
            findFirst: async () => ({
              summary: 'PG newer summary',
              coversUpToSeq: 9,
            }),
          },
        },
      } as never);

      const middleware = new HistoryCompressionMiddleware();
      const packet: MutableContextPacket = {
        userPrompt: 'hi',
        systemPromptBlocks: [],
        history: [],
        tools: [],
        policies: {
          maxTokenBudget: 8000,
          maxIterations: 5,
          allowToolCalls: true,
          allowSpawn: false,
          allowDelegation: false,
          loopDetection: true,
          streamOutput: false,
        },
        metadata: {
          runtimeType: 'agentic',
          provider: 'p',
          modelName: 'm',
          modelModuleId: 'm1',
          startedAt: new Date(),
        },
      };

      await middleware.process(packet, {
        channelId: 'ch-rec',
        workspaceId: 'ws-rec',
        userInput: 'hi',
      } as ContextBuildContext);

      const injected = packet.systemPromptBlocks.find((b) => b.id === 'compressed_history_summary');
      expect(injected?.content).toContain('PG newer summary');
      expect(injected?.content).toContain('Covers seq <= 9');
    });

    it('rejects symlink escapes in the summaries directory', async () => {
      const storeBase = await makeTempRoot('symlink-store-');
      const outsideDir = await makeTempRoot('outside-');
      setLocalStoreDirForTests(storeBase);

      const dirs = localStoreDirsForTests('ws-sym');
      await fs.mkdir(dirs.crowdos, { recursive: true });
      const summariesDir = path.join(dirs.crowdos, 'summaries');
      await fs.symlink(outsideDir, summariesDir, 'junction');

      await expect(
        persistCompactionSummary({
          workspaceId: 'ws-sym',
          channelId: 'ch-sym',
          summary: 'should fail',
          coversUpToSeq: 1,
        }),
      ).rejects.toThrow(/symlink/i);
    });

    it('falls back honestly to [truncated N earlier turns...] on summarizer error while keeping atomic tool pairs intact', async () => {
      const provider = `compactor-err-${++providerCounter}`;
      const adapter: IProviderAdapter = {
        provider,
        supportsStreaming: false,
        supportsTools: false,
        async call(): Promise<LLMResponse> {
          throw new Error('Summarizer provider offline');
        },
      };
      ProviderRegistry.register(adapter);

      const history: HistoryMessage[] = [
        makeMsg('user', 'Old turn 1'),
        makeMsg('assistant', 'Old reply 1', { isSelf: true }),
        makeMsg('user', 'Recent turn 2'),
        makeMsg('assistant', 'Recent call', {
          isSelf: true,
          toolCalls: [{ id: 'c_keep', name: 'read_file', input: { path: 'k.ts' } }],
        }),
        makeMsg('tool', 'kept tool result', { toolCallId: 'c_keep', toolName: 'read_file' }),
      ];

      const result = await compactContext({
        history,
        systemPrompt: 'sys',
        userInput: 'go',
        force: true,
        workspaceId: 'ws-fallback',
        channelId: 'ch-fallback',
        modelConfig: { provider, modelName: 'test-model' },
      });

      expect(result.compacted).toBe(true);
      expect(result.strategy).toBe('truncate_fallback');
      expect(result.summaryPersisted).toBe(false);
      expect(result.history[0].role).toBe('user');
      expect(result.history[0].content).toMatch(/^\[truncated \d+ earlier turns due to context limit\]$/);

      const groups = groupAtomicTurns(result.history);
      const lastGroup = groups[groups.length - 1];
      expect(lastGroup.indices).toHaveLength(2);
      expect(result.history[lastGroup.indices[0]].toolCalls?.[0]?.id).toBe('c_keep');
      expect(result.history[lastGroup.indices[1]].toolCallId).toBe('c_keep');
    });
  });
});
