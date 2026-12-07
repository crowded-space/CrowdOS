import { socket, emitChannelJoin } from '../../src/config/socket';
import { stripToolCalls } from '@crowdspace/shared';
import { resolveApiUrl } from '../../src/api/client';
import { applyDeepLink } from '../../src/config/deep-link';
import { capMessagesMirror } from '../message-pagination';
import { projectJobStatusEvent } from '../job-projection';
import { resolveChannelLabel } from '../channel-label';
import type { Agent, AgentLevel, AgentStatus, Message, RuntimeOverride } from '../../types/crowd-os';
import {
  buildStoreAuthHeaders,
  isForeignWorkspacePayload,
  mapBackendMessages,
  persistJobsByRun,
  schedulePersistSeqCursors,
  unwrapEnvelope,
  writeMessagesMirror,
  type StoreGet,
  type StoreSet,
  type jobRow,
} from './store-types';
import { createApprovalSocketHandlers } from './approvals-slice';

const MAX_LIVE_TOOL_OUTPUT_CHARS = 32 * 1024;
const TRUNCATED_OUTPUT_PREFIX = '[...earlier output truncated]\n';

export interface StreamParserState {
  channelId: string;
  agentId: string;
  runId?: string | null;
  streamTurnId: string;
  thoughtsBuffer: string;
  contentBuffer: string;
  inToolCall: boolean;
  toolName: string;
  toolInputBuffer: string;
  nativeToolsActive: boolean;
  startedAt: string;
}

export interface StreamRuntimeController {
  seqCursors: Record<string, number>;
  persistSeq: (channelId: string, seq: number) => void;
  emitChannelJoinDebounced: (channelId: string) => void;
  fetchGapAndDigest: (channelId: string, afterSeq: number, jobsOnly?: boolean) => Promise<void>;
  stashChannelStreams: (channelId: string, messages: Message[]) => void;
  materializeChannelStreams: (channelId: string, baseMessages: Message[], agents: Agent[]) => Message[];
  resetWorkspaceStreams: () => void;
  dispose: () => void;
}

function streamKeyFor(channelId: string, agentId: string, runId?: string | null): string {
  const scope = typeof runId === 'string' && runId.trim() !== '' ? runId.trim() : agentId;
  return `${channelId}:${scope}`;
}

function channelAgentKey(channelId: string, agentId: string): string {
  return `${channelId}:${agentId}`;
}

function appendRollingOutput(prev: string, chunk: string): string {
  const combined = prev + chunk;
  if (combined.length <= MAX_LIVE_TOOL_OUTPUT_CHARS) return combined;
  const tailBudget = Math.max(256, MAX_LIVE_TOOL_OUTPUT_CHARS - TRUNCATED_OUTPUT_PREFIX.length);
  return TRUNCATED_OUTPUT_PREFIX + combined.slice(combined.length - tailBudget);
}

/**
 * Encapsulates realtime socket ingestion, per-(channel,run/agent) stream buffers,
 * background channel retention, live `tool:output_delta` tail coalescing, and
 * full HMR disposal.
 */
export function registerStreamSlice(
  set: StoreSet,
  get: StoreGet,
  initialSeqCursors: Record<string, number>,
): StreamRuntimeController {
  const seqCursors: Record<string, number> = initialSeqCursors;
  let wasDisconnected = false;

  const pendingMonologueBuffers: Record<string, string> = {};
  const streamParsers: Record<string, StreamParserState> = {};
  const activeStreamKeyByChannelAgent: Record<string, string> = {};
  const lastTurnFinishedAt: Record<string, number> = {};
  const activeToolMessageIds: Record<string, string> = {};
  const activeToolChannelByTrackingKey: Record<string, string> = {};
  const nativeToolsActiveByChannelAgent = new Set<string>();
  const backgroundToolMessagesByChannel: Record<string, Message[]> = {};
  const toolOutputBuffers: Record<string, { channelId: string; callId: string; agentId: string; output: string; stream: 'stdout' | 'stderr' }> = {};

  const dirtyStreamKeys = new Set<string>();
  const dirtyToolOutputKeys = new Set<string>();
  let streamCoalesceTimer: ReturnType<typeof setTimeout> | null = null;
  let streamRaf: number | null = null;
  let fallbackTurnCounter = 0;

  function persistSeq(channelId: string, seq: number) {
    if (!channelId || typeof seq !== 'number' || Number.isNaN(seq)) return;
    const cur = seqCursors[channelId] ?? 0;
    if (seq > cur) {
      seqCursors[channelId] = seq;
      schedulePersistSeqCursors(seqCursors);
      set((s) => ({ channelSeq: { ...s.channelSeq, [channelId]: seq } }));
    }
  }

  function emitChannelJoinDebounced(channelId: string) {
    if (!channelId) return;
    try { emitChannelJoin(channelId, get().activeWorkspaceId); } catch {}
  }

  function activeWorkspaceChannelIds(): string[] {
    const activeWsId = get().activeWorkspaceId;
    const ws = get().workspaces.find((w) => w.id === activeWsId);
    if (!ws) return [];
    const ids = new Set<string>();
    for (const c of ws.channels ?? []) { if (c?.id) ids.add(c.id); }
    for (const category of ws.categories ?? []) {
      for (const c of category?.channels ?? []) { if (c?.id) ids.add(c.id); }
    }
    return [...ids];
  }

  function buildVirtualStreamMessage(p: StreamParserState, agents: Agent[]): Message {
    const cleanThoughts = stripToolCalls(p.thoughtsBuffer || '');
    const cleanContent = stripToolCalls(p.contentBuffer || '');
    const meta: Record<string, any> = { streamTurnId: p.streamTurnId };
    if (cleanThoughts) meta.monologue = cleanThoughts;
    if (p.runId) meta.runId = p.runId;
    return {
      id: `stream-${p.agentId}`,
      streamTurnId: p.streamTurnId,
      type: 'agent',
      content: cleanContent,
      authorId: p.agentId,
      authorName: agents.find((a) => a.id === p.agentId)?.name || 'Agent Swarm',
      authorAvatar: '🤖',
      channelId: p.channelId,
      timestamp: p.startedAt,
      metadata: meta,
    };
  }

  function findActiveParser(channelId: string, agentId: string, runId?: string | null): { key: string; parser: StreamParserState } | null {
    if (runId) {
      const exactKey = streamKeyFor(channelId, agentId, runId);
      if (streamParsers[exactKey]) return { key: exactKey, parser: streamParsers[exactKey] };
    }
    const caKey = channelAgentKey(channelId, agentId);
    const trackedKey = activeStreamKeyByChannelAgent[caKey];
    if (trackedKey && streamParsers[trackedKey]) {
      return { key: trackedKey, parser: streamParsers[trackedKey] };
    }
    const bareKey = streamKeyFor(channelId, agentId);
    if (streamParsers[bareKey]) return { key: bareKey, parser: streamParsers[bareKey] };
    for (const [key, p] of Object.entries(streamParsers)) {
      if (p.channelId === channelId && p.agentId === agentId) return { key, parser: p };
    }
    return null;
  }

  function clearStreamStateFor(channelId: string, agentId: string, runId?: string | null): string | undefined {
    const found = findActiveParser(channelId, agentId, runId);
    const inheritedTurnId = found?.parser.streamTurnId;
    const caKey = channelAgentKey(channelId, agentId);
    if (found) {
      delete streamParsers[found.key];
      dirtyStreamKeys.delete(found.key);
    }
    for (const [k, p] of Object.entries(streamParsers)) {
      if (p.channelId === channelId && p.agentId === agentId && (!runId || !p.runId || p.runId === runId)) {
        delete streamParsers[k];
        dirtyStreamKeys.delete(k);
      }
    }
    delete activeStreamKeyByChannelAgent[caKey];
    nativeToolsActiveByChannelAgent.delete(caKey);
    if (backgroundToolMessagesByChannel[channelId]) {
      const remaining = backgroundToolMessagesByChannel[channelId].filter((m) => m.authorId !== agentId);
      if (remaining.length > 0) backgroundToolMessagesByChannel[channelId] = remaining;
      else delete backgroundToolMessagesByChannel[channelId];
    }
    return inheritedTurnId;
  }

  function flushStreamCoalesced() {
    streamCoalesceTimer = null;
    streamRaf = null;
    if (dirtyStreamKeys.size === 0 && dirtyToolOutputKeys.size === 0) return;

    const activeCh = get().activeChannelId;
    const keysToFlush = Array.from(dirtyStreamKeys);
    const toolKeysToFlush = Array.from(dirtyToolOutputKeys);
    dirtyStreamKeys.clear();
    dirtyToolOutputKeys.clear();

    set((state) => {
      let updated = [...state.messages];
      let didChange = false;

      for (const sKey of keysToFlush) {
        const p = streamParsers[sKey];
        if (!p || p.channelId !== activeCh) continue;

        const cleanThoughts = stripToolCalls(p.thoughtsBuffer || '');
        const cleanContent = stripToolCalls(p.contentBuffer || '');
        const existingIdx = updated.findIndex(
          (m: Message) => m.id === `stream-${p.agentId}` && m.channelId === p.channelId,
        );
        if (existingIdx !== -1) {
          const prev = updated[existingIdx];
          const prevMono = (prev.metadata as any)?.monologue || '';
          if (prev.content !== cleanContent || prevMono !== cleanThoughts || prev.streamTurnId !== p.streamTurnId) {
            const nextMeta: Record<string, any> = {
              ...(prev.metadata || {}),
              streamTurnId: p.streamTurnId,
              ...(p.runId ? { runId: p.runId } : {}),
            };
            if (cleanThoughts) nextMeta.monologue = cleanThoughts;
            else delete nextMeta.monologue;
            updated[existingIdx] = {
              ...prev,
              streamTurnId: p.streamTurnId,
              content: cleanContent,
              metadata: nextMeta,
            };
            didChange = true;
          }
        } else {
          updated.push(buildVirtualStreamMessage(p, state.agents));
          didChange = true;
        }

        // Legacy inline `<call_tool>` preview only when native `tool:start` is NOT active
        if (!p.nativeToolsActive && p.toolName) {
          const toolMsgId = `stream-tool-${p.agentId}`;
          const existingToolIdx = updated.findIndex((m: Message) => m.id === toolMsgId && m.channelId === p.channelId);
          const cleanInput = p.toolInputBuffer.trim().replace(/^```json\s*/i, '').replace(/```$/, '').trim();
          const toolMsg: Message = {
            id: toolMsgId,
            type: 'tool_execution',
            content: '',
            authorId: p.agentId,
            authorName: state.agents.find((a: Agent) => a.id === p.agentId)?.name || 'Agent Swarm',
            authorAvatar: '🤖',
            channelId: p.channelId,
            timestamp: p.startedAt,
            toolExecution: { name: p.toolName, input: cleanInput, status: 'working', durationMs: 0 },
          };
          if (existingToolIdx !== -1) updated[existingToolIdx] = toolMsg;
          else updated.push(toolMsg);
          didChange = true;
        }
      }

      // Apply coalesced live tool:output_delta tails to working tool cards
      for (const tKey of toolKeysToFlush) {
        const buf = toolOutputBuffers[tKey];
        if (!buf) continue;
        const targetId = activeToolMessageIds[tKey] || (buf.callId ? `tool-${buf.callId}` : undefined);

        // Update background store if channel is not active
        if (buf.channelId !== activeCh) {
          const bgList = backgroundToolMessagesByChannel[buf.channelId];
          if (bgList) {
            for (let i = bgList.length - 1; i >= 0; i--) {
              const m = bgList[i];
              if (
                (targetId && m.id === targetId) ||
                (!targetId && m.type === 'tool_execution' && m.authorId === buf.agentId && m.toolExecution?.status === 'working')
              ) {
                bgList[i] = {
                  ...m,
                  toolExecution: {
                    ...m.toolExecution!,
                    output: buf.output,
                    liveStream: buf.stream,
                  },
                };
                break;
              }
            }
          }
          continue;
        }

        let matchedIdx = targetId ? updated.findIndex((m: Message) => m.id === targetId) : -1;
        if (matchedIdx === -1) {
          for (let i = updated.length - 1; i >= 0; i--) {
            const m = updated[i];
            if (
              m.channelId === buf.channelId &&
              m.type === 'tool_execution' &&
              m.authorId === buf.agentId &&
              m.toolExecution?.status === 'working'
            ) {
              matchedIdx = i;
              break;
            }
          }
        }
        if (matchedIdx !== -1 && updated[matchedIdx].toolExecution?.status === 'working') {
          const prev = updated[matchedIdx];
          if (prev.toolExecution!.output !== buf.output || prev.toolExecution!.liveStream !== buf.stream) {
            updated[matchedIdx] = {
              ...prev,
              toolExecution: {
                ...prev.toolExecution!,
                output: buf.output,
                liveStream: buf.stream,
              },
            };
            didChange = true;
          }
        }
      }

      if (!didChange) return state;
      return { messages: updated };
    });
  }

  function scheduleCoalescedFlush() {
    if (streamCoalesceTimer) return;
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      streamCoalesceTimer = setTimeout(() => {
        streamRaf = window.requestAnimationFrame(() => flushStreamCoalesced());
      }, 32) as unknown as ReturnType<typeof setTimeout>;
    } else {
      streamCoalesceTimer = setTimeout(() => flushStreamCoalesced(), 32);
    }
  }

  function stashChannelStreams(channelId: string, messages: Message[]) {
    if (!channelId) return;
    const activeTools = messages.filter(
      (m) => m.channelId === channelId && m.type === 'tool_execution' && m.toolExecution?.status === 'working',
    );
    if (activeTools.length > 0) {
      const existing = backgroundToolMessagesByChannel[channelId] || [];
      const merged = new Map<string, Message>();
      for (const m of existing) merged.set(m.id, m);
      for (const m of activeTools) merged.set(m.id, m);
      backgroundToolMessagesByChannel[channelId] = Array.from(merged.values());
    }
  }

  function materializeChannelStreams(channelId: string, baseMessages: Message[], agents: Agent[]): Message[] {
    const out = [...baseMessages];
    const existingIds = new Set(out.map((m) => m.id));

    // Re-attach any active background tool cards for this channel
    const bgTools = backgroundToolMessagesByChannel[channelId];
    if (bgTools && bgTools.length > 0) {
      for (const tm of bgTools) {
        if (!existingIds.has(tm.id)) {
          out.push(tm);
          existingIds.add(tm.id);
        }
      }
      delete backgroundToolMessagesByChannel[channelId];
    }

    // Re-attach any active live stream buffers for this channel
    for (const p of Object.values(streamParsers)) {
      if (p.channelId !== channelId) continue;
      const vMsg = buildVirtualStreamMessage(p, agents);
      const idx = out.findIndex((m) => m.id === vMsg.id && m.channelId === channelId);
      if (idx !== -1) out[idx] = vMsg;
      else out.push(vMsg);
    }

    return out;
  }

  function resetWorkspaceStreams() {
    for (const k of Object.keys(streamParsers)) delete streamParsers[k];
    for (const k of Object.keys(activeStreamKeyByChannelAgent)) delete activeStreamKeyByChannelAgent[k];
    for (const k of Object.keys(pendingMonologueBuffers)) delete pendingMonologueBuffers[k];
    for (const k of Object.keys(lastTurnFinishedAt)) delete lastTurnFinishedAt[k];
    for (const k of Object.keys(activeToolMessageIds)) delete activeToolMessageIds[k];
    for (const k of Object.keys(activeToolChannelByTrackingKey)) delete activeToolChannelByTrackingKey[k];
    for (const k of Object.keys(backgroundToolMessagesByChannel)) delete backgroundToolMessagesByChannel[k];
    for (const k of Object.keys(toolOutputBuffers)) delete toolOutputBuffers[k];
    nativeToolsActiveByChannelAgent.clear();
    dirtyStreamKeys.clear();
    dirtyToolOutputKeys.clear();
  }

  async function fetchGapAndDigest(channelId: string, afterSeq: number, jobsOnly = false) {
    try {
      const headers = buildStoreAuthHeaders(get().activeWorkspaceId);
      const res = await fetch(
        resolveApiUrl(`/api/events/recent?channelId=${encodeURIComponent(channelId)}&afterSeq=${afterSeq}&limit=100`),
        { headers },
      );
      if (!res.ok) return;
      const data = await res.json() as {
        events: Array<{ seq: number; type: string; agentId?: string; payload: any; createdAt: string }>;
        lastSeq: number;
        channelId: string;
      };
      const events = data.events || [];
      if (events.length === 0) return;

      let runsFinished = 0;
      let runsFailed = 0;
      let newMessages = 0;
      const msgsToAdd: Message[] = [];
      const batchJobs: Record<string, jobRow> = {};
      const batchRuntimes: Record<string, string> = {};
      const nowIso = new Date().toISOString();

      for (const ev of events) {
        if (typeof ev.seq === 'number') persistSeq(channelId, ev.seq);
        const type = ev.type;
        const payload = ev.payload;
        if (type === 'run.status_changed') {
          const p = (payload ?? {}) as any;
          const evRunId = typeof p.runId === 'string' ? p.runId : undefined;
          if (evRunId && typeof p.runtimeType === 'string' && p.runtimeType !== '') {
            batchRuntimes[evRunId] = p.runtimeType;
          }
          const evAgentId = typeof p.agentId === 'string' ? p.agentId : undefined;
          const evChannelId = typeof p.channelId === 'string' ? p.channelId : undefined;
          const evAgentName = typeof p.agentName === 'string' && p.agentName.trim() !== ''
            ? p.agentName
            : (evAgentId ? get().agents.find((a) => a.id === evAgentId)?.name : undefined);
          const evChannelName = typeof p.channelName === 'string' && p.channelName.trim() !== ''
            ? p.channelName
            : (evChannelId ? resolveChannelLabel(evChannelId, get().workspaces, get().archivedChannels, null, '') || undefined : undefined);
          const evIso = typeof ev.createdAt === 'string' && ev.createdAt ? ev.createdAt : nowIso;
          const prevJob = (evRunId ? batchJobs[evRunId] : undefined)
            ?? (evRunId ? get().jobsByRun[evRunId] as jobRow | undefined : undefined);
          const projected = projectJobStatusEvent(
            prevJob,
            {
              runId: evRunId,
              channelId: evChannelId,
              agentId: evAgentId,
              workspaceId: typeof p.workspaceId === 'string' && p.workspaceId.trim() !== '' ? p.workspaceId : (get().activeWorkspaceId ?? undefined),
              agentName: evAgentName,
              channelName: evChannelName,
              runtimeType: p.runtimeType,
              rolledBackFrom: p.rolledBackFrom,
              status: p.status ?? p.to,
              tokens: p.tokens,
              promptTokens: p.promptTokens,
              cost: p.cost,
              contextPct: p.contextPct,
              usage: p.usage,
            },
            prevJob?.runtime ?? (evRunId ? batchRuntimes[evRunId] ?? get().runRuntimeByRun[evRunId] ?? null : null),
            evIso,
          );
          if (projected && evRunId) batchJobs[evRunId] = projected;
          if (!jobsOnly) {
            const st = payload?.status ?? payload?.to;
            if (st === 'completed') runsFinished++;
            else if (st === 'failed') runsFailed++;
          }
        }
        if (!jobsOnly && type === 'message:new' && payload) {
          const p = payload as any;
          if (!p.isInternalMonologue) {
            newMessages++;
            try {
              const hydrated = mapBackendMessages([{
                ...p,
                timestamp: p.timestamp || ev.createdAt || new Date().toISOString(),
              }]);
              msgsToAdd.push(...hydrated);
            } catch {}
          }
        }
      }

      if (Object.keys(batchJobs).length > 0 || Object.keys(batchRuntimes).length > 0) {
        set((state) => ({
          jobsByRun: Object.keys(batchJobs).length > 0 ? { ...state.jobsByRun, ...batchJobs } : state.jobsByRun,
          runRuntimeByRun: Object.keys(batchRuntimes).length > 0 ? { ...state.runRuntimeByRun, ...batchRuntimes } : state.runRuntimeByRun,
        }));
        persistJobsByRun(get().jobsByRun as Record<string, jobRow>, get().activeWorkspaceId);
      }
      if (jobsOnly) return;
      if (get().activeChannelId !== channelId) return;
      if (msgsToAdd.length > 0) {
        set((state) => {
          const existingIds = new Set(state.messages.map((m: Message) => m.id));
          const fresh = msgsToAdd.filter((m) => !existingIds.has(m.id));
          if (fresh.length === 0) return state;
          const updated = capMessagesMirror([...state.messages, ...fresh]);
          writeMessagesMirror(updated);
          return { messages: updated };
        });
      }
      if (runsFinished > 0 || runsFailed > 0 || newMessages > 0) {
        const parts: string[] = [];
        if (runsFinished > 0) parts.push(`${runsFinished} run${runsFinished === 1 ? '' : 's'} finished`);
        if (runsFailed > 0) parts.push(`${runsFailed} failed`);
        if (newMessages > 0) parts.push(`${newMessages} new message${newMessages === 1 ? '' : 's'}`);
        const digest = `While you were away: ${parts.join(', ')}`;
        set({ reconnectDigest: { message: digest, visible: true } });
        setTimeout(() => {
          const cur = get().reconnectDigest;
          if (cur && cur.message === digest) set({ reconnectDigest: null });
        }, 9000);
      }
    } catch {}
  }

  // ─── Socket Listeners ──────────────────────────────────────────────────────

  const onConnect = async () => {
    const activeCh = get().activeChannelId;
    if (!activeCh) {
      wasDisconnected = false;
      return;
    }
    if (wasDisconnected) {
      wasDisconnected = false;
      emitChannelJoinDebounced(activeCh);
      const otherChannels = activeWorkspaceChannelIds().filter((ch) => ch !== activeCh);
      await Promise.allSettled([
        fetchGapAndDigest(activeCh, seqCursors[activeCh] ?? 0),
        ...otherChannels.map((ch) => fetchGapAndDigest(ch, seqCursors[ch] ?? 0, true)),
      ]);
    } else {
      emitChannelJoinDebounced(activeCh);
      wasDisconnected = false;
    }
    const activeWs = get().activeWorkspaceId;
    if (activeWs) {
      void get().hydrateRuns(activeWs);
      void get().hydratePendingApprovals(activeWs);
    }
    try { get().flushOutbox(); } catch {}
  };

  const onDisconnect = () => {
    wasDisconnected = true;
    set({ reconnectDigest: { message: 'Offline. Reconnecting…', visible: true } });
  };

  const onConnectError = () => {
    set({ reconnectDigest: { message: 'Connection error. Retrying…', visible: true } });
  };

  const onMessageNew = (raw: any) => {
    const { payload: msg, seq } = unwrapEnvelope(raw);
    if (!msg || isForeignWorkspacePayload(msg, get().activeWorkspaceId)) return;
    if (typeof seq === 'number' && msg.channelId) persistSeq(msg.channelId, seq);

    const monoKey = msg.channelId ? channelAgentKey(msg.channelId, msg.authorId) : msg.authorId;

    if (msg.isInternalMonologue) {
      const isToolResultRow =
        (Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) ||
        (typeof msg.content === 'string' && msg.content.startsWith('🛠️ [Tool Result:'));
      if (isToolResultRow) {
        return;
      }
      if (typeof msg.content === 'string' && msg.content.trim().length > 0) {
        const prev = pendingMonologueBuffers[monoKey];
        pendingMonologueBuffers[monoKey] = prev ? `${prev}\n\n${msg.content}` : msg.content;
      }
      return;
    }

    let inheritedStreamTurnId: string | undefined;
    if (msg.authorType === 'agent' && msg.channelId) {
      const msgRunId = msg.metadata?.runId || msg.metadata?.run_id || null;
      inheritedStreamTurnId = clearStreamStateFor(msg.channelId, msg.authorId, msgRunId);
      lastTurnFinishedAt[channelAgentKey(msg.channelId, msg.authorId)] = Date.now();
    }

    const activeCh = get().activeChannelId;
    const monologue = msg.authorType === 'agent' && pendingMonologueBuffers[monoKey]
      ? stripToolCalls(pendingMonologueBuffers[monoKey])
      : undefined;
    const baseMetadata: Record<string, any> = msg.metadata ? { ...msg.metadata } : {};
    const mergedMonologue =
      monologue ??
      (baseMetadata.monologue ? stripToolCalls(baseMetadata.monologue) : undefined);
    if (mergedMonologue) {
      baseMetadata.monologue = mergedMonologue;
    } else {
      delete baseMetadata.monologue;
    }
    const resolvedTurnId =
      (typeof msg.streamTurnId === 'string' && msg.streamTurnId) ||
      (typeof baseMetadata.streamTurnId === 'string' && baseMetadata.streamTurnId) ||
      inheritedStreamTurnId ||
      undefined;
    const mergedMetadata = Object.keys(baseMetadata).length > 0 ? baseMetadata : undefined;

    const mapped: Message = {
      id: msg.id,
      ...(resolvedTurnId ? { streamTurnId: resolvedTurnId } : {}),
      type: msg.authorType === 'user' ? 'human' : msg.authorType === 'system' ? 'system' : 'agent',
      content: stripToolCalls(msg.content),
      authorId: msg.authorId,
      authorName: msg.authorName,
      authorAvatar: msg.authorType === 'user' ? undefined : '🤖',
      channelId: msg.channelId,
      timestamp: msg.timestamp ? new Date(msg.timestamp).toISOString() : new Date().toISOString(),
      mentions: msg.mentions?.map((m: any) => m.targetName) || [],
      ...(mergedMetadata ? { metadata: mergedMetadata } : {}),
      ...((msg as any).turnStatus || (msg as any).metadata?.turnStatus
        ? { turnStatus: (msg as any).turnStatus || (msg as any).metadata?.turnStatus }
        : {}),
    };

    if (msg.authorType === 'agent') {
      delete pendingMonologueBuffers[monoKey];
    }

    // Track honest runtime / rollback metadata from agent final responses too (Invariant #9)
    const msgRuntime = typeof mergedMetadata?.runtimeType === 'string' && mergedMetadata.runtimeType.trim() !== ''
      ? mergedMetadata.runtimeType.trim()
      : null;
    const msgRolledBackFrom = typeof mergedMetadata?.rolledBackFrom === 'string' && mergedMetadata.rolledBackFrom.trim() !== ''
      ? mergedMetadata.rolledBackFrom.trim()
      : null;
    const msgRunId = typeof mergedMetadata?.runId === 'string' ? mergedMetadata.runId : null;

    set((state) => {
      if (state.messages.some((m) => m.id === mapped.id)) {
        return state;
      }
      const updatedMessages = state.messages
        .filter((m) =>
          m.channelId !== mapped.channelId ||
          (m.id !== `stream-${mapped.authorId}` && m.id !== `stream-tool-${mapped.authorId}`),
        )
        .concat(mapped);
      writeMessagesMirror(updatedMessages);

      let updatedWorkspaces = state.workspaces;
      if (mapped.channelId !== activeCh) {
        updatedWorkspaces = state.workspaces.map((ws) => ({
          ...ws,
          categories: ws.categories.map((cat) => ({
            ...cat,
            channels: cat.channels.map((ch) => {
              if (ch.id === mapped.channelId) {
                return {
                  ...ch,
                  unreadCount: ch.unreadCount + 1,
                  hasMention: ch.hasMention || mapped.mentions?.some((m) => m.toLowerCase().includes('operator') || m.toLowerCase().includes('user')) || false,
                };
              }
              return ch;
            }),
          })),
        }));
      }

      const nextResolved = (msgRuntime || msgRolledBackFrom) && mapped.channelId
        ? {
            ...state.lastResolvedRuntimeByChannel,
            [mapped.channelId]: {
              runtime: msgRuntime || state.lastResolvedRuntimeByChannel[mapped.channelId]?.runtime || 'agentic',
              rolledBackFrom: msgRolledBackFrom ?? null,
              runId: msgRunId,
              updatedAt: mapped.timestamp,
            },
          }
        : state.lastResolvedRuntimeByChannel;

      return {
        messages: updatedMessages,
        workspaces: updatedWorkspaces,
        ...(nextResolved !== state.lastResolvedRuntimeByChannel ? { lastResolvedRuntimeByChannel: nextResolved } : {}),
      };
    });
  };

  const onMessageStream = (raw: any) => {
    const { payload, seq } = unwrapEnvelope(raw);
    if (!payload || isForeignWorkspacePayload(payload, get().activeWorkspaceId)) return;
    const channelId = payload.channelId as string | undefined;
    const agentId = payload.agentId as string | undefined;
    if (!channelId || !agentId) return;
    if (typeof seq === 'number') persistSeq(channelId, seq);

    const runId = typeof payload.runId === 'string' && payload.runId.trim() !== '' ? payload.runId.trim() : null;
    const caKey = channelAgentKey(channelId, agentId);
    const sKey = streamKeyFor(channelId, agentId, runId);

    // Guard against trailing chunks arriving immediately after turn completion
    if (!streamParsers[sKey] && lastTurnFinishedAt[caKey] && (Date.now() - lastTurnFinishedAt[caKey] < 2000)) {
      return;
    }

    if (!streamParsers[sKey]) {
      delete lastTurnFinishedAt[caKey];
      const existingTurnId = typeof payload.streamTurnId === 'string' && payload.streamTurnId.trim() !== ''
        ? payload.streamTurnId.trim()
        : `turn-${channelId}-${agentId}-${++fallbackTurnCounter}`;
      streamParsers[sKey] = {
        channelId,
        agentId,
        runId,
        streamTurnId: existingTurnId,
        thoughtsBuffer: '',
        contentBuffer: '',
        inToolCall: false,
        toolName: '',
        toolInputBuffer: '',
        nativeToolsActive: nativeToolsActiveByChannelAgent.has(caKey),
        startedAt: new Date().toISOString(),
      };
      activeStreamKeyByChannelAgent[caKey] = sKey;
    }

    const p = streamParsers[sKey];
    if (typeof payload.streamTurnId === 'string' && payload.streamTurnId.trim() !== '') {
      p.streamTurnId = payload.streamTurnId.trim();
    }
    if (nativeToolsActiveByChannelAgent.has(caKey)) {
      p.nativeToolsActive = true;
    }

    const chunk = typeof payload.chunk === 'string' ? payload.chunk : '';
    if (payload.isThoughts) {
      p.thoughtsBuffer += chunk;
    } else {
      p.contentBuffer += chunk;
    }

    // O(1) fast path: skip legacy `<call_tool>` XML scanning whenever native
    // `tool:start` is active (or when neither chunk nor active block mentions `<call_tool`).
    if (!p.nativeToolsActive && (p.inToolCall || p.toolName || chunk.includes('<call_tool') || chunk.includes('</call_tool>'))) {
      const combinedBuffer = (p.thoughtsBuffer || '') + '\n' + (p.contentBuffer || '');
      const openTagIdx = combinedBuffer.indexOf('<call_tool');
      if (openTagIdx !== -1) {
        const closeTagIdx = combinedBuffer.indexOf('>', openTagIdx);
        if (closeTagIdx !== -1) {
          const tagText = combinedBuffer.substring(openTagIdx, closeTagIdx + 1);
          const nameMatch = tagText.match(/name=["']([^"']+)["']/);
          if (nameMatch) p.toolName = nameMatch[1];

          const closingTagIdx = combinedBuffer.indexOf('</call_tool>', closeTagIdx);
          if (closingTagIdx !== -1) {
            p.toolInputBuffer = combinedBuffer.substring(closeTagIdx + 1, closingTagIdx);
            p.inToolCall = false;
          } else {
            p.toolInputBuffer = combinedBuffer.substring(closeTagIdx + 1);
            p.inToolCall = true;
          }
        } else {
          p.inToolCall = false;
        }
      } else {
        p.inToolCall = false;
      }
    }

    // Always retain the buffer across background channels; only schedule DOM flush
    // when this stream belongs to the currently visible channel.
    if (channelId === get().activeChannelId) {
      dirtyStreamKeys.add(sKey);
      scheduleCoalescedFlush();
    }
  };

  const onToolStart = (raw: any) => {
    const { payload, seq } = unwrapEnvelope(raw);
    if (!payload || isForeignWorkspacePayload(payload, get().activeWorkspaceId)) return;
    const channelId = payload.channelId as string | undefined;
    const agentId = payload.agentId as string | undefined;
    if (!channelId || !agentId) return;
    if (typeof seq === 'number') persistSeq(channelId, seq);

    const caKey = channelAgentKey(channelId, agentId);
    nativeToolsActiveByChannelAgent.add(caKey);
    const activeParser = findActiveParser(channelId, agentId, payload.runId);
    if (activeParser) {
      activeParser.parser.nativeToolsActive = true;
      activeParser.parser.toolName = '';
      activeParser.parser.inToolCall = false;
    }

    const trackingKey = payload.callId || `${channelId}:${agentId}:${payload.toolName}`;
    const toolMsgId = payload.callId ? `tool-${payload.callId}` : `tool-${agentId}-${payload.toolName}-${Date.now()}`;
    activeToolMessageIds[trackingKey] = toolMsgId;
    activeToolChannelByTrackingKey[trackingKey] = channelId;

    const cleanInput = typeof payload.input === 'string' ? payload.input : JSON.stringify(payload.input, null, 2);
    const toolMsg: Message = {
      id: toolMsgId,
      type: 'tool_execution',
      content: '',
      authorId: agentId,
      authorName: get().agents.find((a) => a.id === agentId)?.name || 'Agent Swarm',
      authorAvatar: '🤖',
      channelId,
      timestamp: new Date().toISOString(),
      toolExecution: {
        ...(payload.callId ? { callId: String(payload.callId) } : {}),
        name: payload.toolName,
        input: cleanInput,
        status: 'working',
        durationMs: 0,
      },
    };

    if (channelId !== get().activeChannelId) {
      const list = backgroundToolMessagesByChannel[channelId] || [];
      backgroundToolMessagesByChannel[channelId] = [...list.filter((m) => m.id !== toolMsgId), toolMsg];
      return;
    }

    set((state) => {
      const updated = state.messages.filter((m) => m.id !== `stream-tool-${agentId}` && m.id !== toolMsgId);
      updated.push(toolMsg);
      return { messages: updated };
    });
  };

  const onToolOutputDelta = (raw: any) => {
    const { payload } = unwrapEnvelope(raw);
    if (!payload || isForeignWorkspacePayload(payload, get().activeWorkspaceId)) return;
    const channelId = payload.channelId as string | undefined;
    const agentId = payload.agentId as string | undefined;
    const chunk = typeof payload.chunk === 'string' ? payload.chunk : '';
    if (!channelId || !agentId || !chunk) return;

    const callId = typeof payload.callId === 'string' ? payload.callId : '';
    const stream: 'stdout' | 'stderr' = payload.stream === 'stderr' ? 'stderr' : 'stdout';
    const trackingKey = callId || `${channelId}:${agentId}:live`;

    const prev = toolOutputBuffers[trackingKey];
    const nextOutput = appendRollingOutput(prev?.output ?? '', chunk);
    toolOutputBuffers[trackingKey] = {
      channelId,
      callId,
      agentId,
      output: nextOutput,
      stream,
    };
    dirtyToolOutputKeys.add(trackingKey);
    scheduleCoalescedFlush();
  };

  const onToolComplete = (raw: any) => {
    const { payload, seq } = unwrapEnvelope(raw);
    if (!payload || isForeignWorkspacePayload(payload, get().activeWorkspaceId)) return;
    const channelId = payload.channelId as string | undefined;
    const agentId = payload.agentId as string | undefined;
    if (!channelId || !agentId) return;
    if (typeof seq === 'number') persistSeq(channelId, seq);

    const trackingKey = payload.callId || `${channelId}:${agentId}:${payload.toolName}`;
    const toolMsgId = activeToolMessageIds[trackingKey] || (payload.callId ? `tool-${payload.callId}` : undefined);
    const liveTail = toolOutputBuffers[trackingKey]?.output || toolOutputBuffers[`${channelId}:${agentId}:live`]?.output || '';
    delete toolOutputBuffers[trackingKey];
    delete toolOutputBuffers[`${channelId}:${agentId}:live`];
    dirtyToolOutputKeys.delete(trackingKey);
    dirtyToolOutputKeys.delete(`${channelId}:${agentId}:live`);
    delete activeToolMessageIds[trackingKey];
    delete activeToolChannelByTrackingKey[trackingKey];

    if (!toolMsgId) return;

    let cleanOutput = '';
    if (payload.output) {
      cleanOutput = typeof payload.output === 'string' ? payload.output : JSON.stringify(payload.output, null, 2);
    } else if (payload.error) {
      cleanOutput = typeof payload.error === 'string' ? payload.error : JSON.stringify(payload.error, null, 2);
    } else if (liveTail) {
      cleanOutput = liveTail;
    }

    const applyComplete = (msg: Message): Message => {
      if (msg.id !== toolMsgId || !msg.toolExecution) return msg;
      return {
        ...msg,
        toolExecution: {
          ...msg.toolExecution,
          output: cleanOutput,
          liveStream: undefined,
          status: (payload.success ? 'success' : 'error') as 'success' | 'error',
          durationMs: payload.durationMs || 0,
        },
      };
    };

    if (channelId !== get().activeChannelId) {
      const bgList = backgroundToolMessagesByChannel[channelId];
      if (bgList) {
        backgroundToolMessagesByChannel[channelId] = bgList.map(applyComplete);
      }
      return;
    }

    set((state) => ({
      messages: state.messages.map(applyComplete),
    }));
  };

  const onAgentStatus = (raw: any) => {
    const { payload, seq } = unwrapEnvelope(raw);
    if (!payload || isForeignWorkspacePayload(payload, get().activeWorkspaceId)) return;
    if (typeof seq === 'number' && payload.channelId) persistSeq(payload.channelId, seq);
    else if (typeof seq === 'number' && (payload as any).channelId == null) {
      const ch = get().activeChannelId;
      if (ch) persistSeq(ch, seq);
    }
    set((state) => ({
      agents: state.agents.map((ag) => {
        if (ag.id === payload.agentId || ag.name.toLowerCase() === payload.agentId.toLowerCase()) {
          return { ...ag, status: payload.status as AgentStatus, lastActive: new Date().toISOString() };
        }
        return ag;
      }),
    }));
  };

  const onAgentThinking = (raw: any) => {
    const { payload, seq } = unwrapEnvelope(raw);
    if (!payload || isForeignWorkspacePayload(payload, get().activeWorkspaceId)) return;
    if (typeof seq === 'number' && payload.channelId) persistSeq(payload.channelId, seq);
    const channelId = payload.channelId || get().activeChannelId;
    if (payload.agentId && channelId) {
      const caKey = channelAgentKey(channelId, payload.agentId);
      const sKey = streamKeyFor(channelId, payload.agentId, payload.runId);
      delete lastTurnFinishedAt[caKey];
      if (!streamParsers[sKey]) {
        streamParsers[sKey] = {
          channelId,
          agentId: payload.agentId,
          runId: payload.runId ?? null,
          streamTurnId: `turn-${channelId}-${payload.agentId}-${++fallbackTurnCounter}`,
          thoughtsBuffer: '',
          contentBuffer: '',
          inToolCall: false,
          toolName: '',
          toolInputBuffer: '',
          nativeToolsActive: nativeToolsActiveByChannelAgent.has(caKey),
          startedAt: new Date().toISOString(),
        };
        activeStreamKeyByChannelAgent[caKey] = sKey;
      }
    }
    set((state) => ({
      agents: state.agents.map((ag) => {
        if (ag.id === payload.agentId || ag.name.toLowerCase() === payload.agentId.toLowerCase()) {
          return { ...ag, status: 'thinking', lastActive: new Date().toISOString() };
        }
        return ag;
      }),
    }));
  };

  const onWorkspaceSync = (raw: any) => {
    const { seq } = unwrapEnvelope(raw);
    if (typeof seq === 'number') {
      const ch = get().activeChannelId;
      if (ch) persistSeq(ch, seq);
    }
    void get().fetchWorkspaces();
  };

  const onBudgetExceeded = (raw: any) => {
    const { payload, seq } = unwrapEnvelope(raw);
    if (typeof seq === 'number' && payload?.channelId) persistSeq(payload.channelId, seq);
    console.warn('[Socket] Swarm safety budget exceeded!', payload ?? raw);
    void get().fetchBudget();
  };

  const onBudgetWarning = (raw: any) => {
    const { payload, seq } = unwrapEnvelope(raw);
    if (typeof seq === 'number' && payload?.channelId) persistSeq(payload.channelId, seq);
    console.warn('[Socket] Swarm safety budget warning!', payload ?? raw);
    void get().fetchBudget();
  };

  const onDelegationStart = (raw: any) => {
    const { payload, seq } = unwrapEnvelope(raw);
    if (!payload) return;
    const channelId = (payload as any).channelId || get().activeChannelId;
    if (typeof seq === 'number' && channelId) persistSeq(channelId, seq);
    if (!channelId) return;
    const msg: Message = {
      id: `delegation-${(payload as any).childRunId || Date.now()}`,
      type: 'delegation',
      content: '',
      authorId: (payload as any).parentRunId || 'system',
      authorName: 'Delegation',
      channelId,
      timestamp: new Date().toISOString(),
      delegationInfo: {
        id: (payload as any).childRunId || `del-${Date.now()}`,
        fromAgentId: (payload as any).parentRunId || 'parent',
        fromAgentName: 'Parent',
        toAgentId: (payload as any).childRunId || 'child',
        toAgentName: (payload as any).taskId ? `Task ${(payload as any).taskId}` : 'Child',
        task: (payload as any).taskId ? `Delegating task ${(payload as any).taskId} (depth ${(payload as any).depth ?? '?'})` : `Delegation depth ${(payload as any).depth ?? '?'}`,
        status: 'executing',
        tokens: 0,
        cost: 0,
      },
    };
    set((state) => {
      const updated = [...state.messages, msg];
      writeMessagesMirror(capMessagesMirror(updated));
      return { messages: updated };
    });
  };

  const onDelegationCompleted = (raw: any) => {
    const { payload, seq } = unwrapEnvelope(raw);
    if (!payload) return;
    const channelId = (payload as any).channelId || get().activeChannelId;
    if (typeof seq === 'number' && channelId) persistSeq(channelId, seq);
    const childRunId = (payload as any).childRunId;
    if (!childRunId) return;
    set((state) => {
      let found = false;
      const updated = state.messages.map((m) => {
        if (m.delegationInfo && m.delegationInfo.id === childRunId) {
          found = true;
          return {
            ...m,
            delegationInfo: {
              ...m.delegationInfo,
              status: 'completed' as const,
              task: (payload as any).summary ? `${m.delegationInfo.task}: ${(payload as any).summary.slice(0, 120)}` : m.delegationInfo.task,
            },
            content: (payload as any).summary || m.content,
          };
        }
        return m;
      });
      if (!found && channelId) {
        const msg: Message = {
          id: `delegation-${childRunId}`,
          type: 'delegation',
          content: (payload as any).summary || '',
          authorId: (payload as any).parentRunId || 'system',
          authorName: 'Delegation',
          channelId,
          timestamp: new Date().toISOString(),
          delegationInfo: {
            id: childRunId,
            fromAgentId: (payload as any).parentRunId || 'parent',
            fromAgentName: 'Parent',
            toAgentId: childRunId,
            toAgentName: 'Child',
            task: (payload as any).summary ? (payload as any).summary.slice(0, 200) : 'Delegation completed',
            status: 'completed',
            tokens: 0,
            cost: 0,
          },
        };
        const withNew = [...updated, msg];
        writeMessagesMirror(capMessagesMirror(withNew));
        return { messages: withNew };
      }
      writeMessagesMirror(capMessagesMirror(updated));
      return { messages: updated };
    });
  };

  const onAgentPaused = (raw: any) => {
    const { payload, seq } = unwrapEnvelope(raw);
    if (!payload) return;
    if (typeof seq === 'number' && payload.channelId) persistSeq(payload.channelId, seq);
    set((state) => ({
      agents: state.agents.map((ag) => ag.id === payload.agentId ? { ...ag, status: 'paused', lastActive: new Date().toISOString() } : ag),
    }));
  };

  const onAgentResumed = (raw: any) => {
    const { payload, seq } = unwrapEnvelope(raw);
    if (!payload) return;
    if (typeof seq === 'number' && payload.channelId) persistSeq(payload.channelId, seq);
    set((state) => ({
      agents: state.agents.map((ag) => ag.id === payload.agentId ? { ...ag, status: 'idle', lastActive: new Date().toISOString() } : ag),
    }));
  };

  const onRuntimeSnapshot = (raw: any) => {
    const { payload, seq } = unwrapEnvelope(raw);
    const snap = payload ?? raw;
    if (typeof seq === 'number') {
      const ch = get().activeChannelId;
      if (ch) persistSeq(ch, seq);
    }
    console.debug('[Socket] Authoritative runtime snapshot received:', snap);
    const snapWorkspaceId = (snap as any)?.workspaceId;
    const rosterInScope =
      typeof snapWorkspaceId === 'string' &&
      snapWorkspaceId.length > 0 &&
      snapWorkspaceId === get().activeWorkspaceId;
    set(() => {
      const mappedOverrides: RuntimeOverride[] = (snap.overrides || []).map((ov: any) => ({
        id: ov.id,
        agentId: ov.agentId,
        type: ov.type as any,
        patch: ov.patch || {},
        reason: ov.reason || '',
        active: ov.active ?? true,
        createdAt: ov.createdAt || new Date().toISOString(),
      }));
      if (!rosterInScope) {
        return { runtimeOverrides: mappedOverrides };
      }
      const mappedAgents: Agent[] = (snap.agents || []).map((ag: any) => ({
        id: ag.id,
        name: ag.name,
        species: ag.species || 'AI Assistant',
        level: ag.authorityLevel as AgentLevel,
        status: ag.status || 'idle',
        avatar: ag.avatar || '🤖',
        instructionModuleId: ag.instructionModuleId,
        modelModuleId: ag.modelModuleId,
        toolkitModuleId: ag.toolkitModuleId,
        description: ag.title || ag.description || '',
        isOmniscient: ag.isOmniscient || false,
        createdAt: ag.createdAt || new Date().toISOString(),
        lastActive: ag.updatedAt || new Date().toISOString(),
      }));
      if (typeof localStorage !== 'undefined') {
        try { localStorage.setItem('crowdos_agents', JSON.stringify(mappedAgents)); } catch {}
      }
      return { agents: mappedAgents, runtimeOverrides: mappedOverrides };
    });
  };

  const onEscalationCreated = (raw: any) => {
    const { payload, seq } = unwrapEnvelope(raw);
    const data = payload ?? raw;
    if (typeof seq === 'number' && data.channelId) persistSeq(data.channelId, seq);
    console.warn('[Socket] Swarm escalation received:', data);
    const activeCh = get().activeChannelId;
    if (!activeCh) return;
    const escMsg: Message = {
      id: `esc-${Date.now()}-${Math.random()}`,
      type: 'governance',
      content: `⚠️ [Escalation: ${data.type}] Agent @${data.agentId} triggered: ${data.message}`,
      authorId: 'system',
      authorName: 'Governance Escalator',
      authorAvatar: '⚖️',
      channelId: activeCh,
      timestamp: data.timestamp || new Date().toISOString(),
      metadata: data.details || {},
    };
    set((state) => {
      const updated = [...state.messages, escMsg];
      writeMessagesMirror(updated);
      return { messages: updated };
    });
  };

  const onStrikeInitiated = (raw: any) => {
    const { payload, seq } = unwrapEnvelope(raw);
    const data = payload ?? raw;
    if (typeof seq === 'number' && data.channelId) persistSeq(data.channelId, seq);
    console.warn('[Socket] Strike initiated received:', data);
    const activeCh = get().activeChannelId;
    if (!activeCh) return;
    const strikeMsg: Message = {
      id: `strike-${Date.now()}-${Math.random()}`,
      type: 'governance',
      content: data.reason,
      authorId: 'system',
      authorName: 'Safety Arbiter',
      authorAvatar: '⚖️',
      channelId: activeCh,
      timestamp: data.timestamp || new Date().toISOString(),
      metadata: {
        subtype: 'strike',
        agentId: data.agentId,
        strikeCount: data.strikeCount,
        maxStrikes: data.maxStrikes || 3,
      },
    };
    set((state) => ({ messages: [...state.messages, strikeMsg] }));
  };

  const onSandboxUpdated = (raw: any) => {
    const { payload, seq } = unwrapEnvelope(raw);
    const data = payload ?? raw;
    if (typeof seq === 'number' && data.workspaceId) {
      const ch = get().activeChannelId;
      if (ch) persistSeq(ch, seq);
    }
    console.log('[Socket] Sandbox updated event:', data);
    get().incrementFilesystemRevision();
  };

  const { handleApprovalRequested, handleApprovalDecided, handleArtifactCreated } =
    createApprovalSocketHandlers(set, get, persistSeq);

  const onBrowserFrame = (raw: any) => {
    const workspaceId = raw?.workspaceId;
    if (typeof workspaceId !== 'string' || !workspaceId) return;
    if (typeof raw.mimeType !== 'string' || typeof raw.data !== 'string') return;
    const ts = typeof raw.ts === 'number' ? raw.ts : Date.now();
    set((state) => ({
      browserFrameByWorkspace: {
        ...state.browserFrameByWorkspace,
        [workspaceId]: { dataUrl: 'data:' + raw.mimeType + ';base64,' + raw.data, ts },
      },
    }));
  };

  const onBrowserState = (raw: any) => {
    const workspaceId = raw?.workspaceId;
    if (typeof workspaceId !== 'string' || !workspaceId) return;
    set((state) => ({
      browserStateByWorkspace: {
        ...state.browserStateByWorkspace,
        [workspaceId]: {
          open: raw.open === true,
          url: typeof raw.url === 'string' ? raw.url : null,
          title: typeof raw.title === 'string' ? raw.title : null,
        },
      },
    }));
  };

  const onRunStatusChanged = (raw: any) => {
    const { payload, seq } = unwrapEnvelope(raw);
    if (!payload || isForeignWorkspacePayload(payload, get().activeWorkspaceId)) return;

    const statusRunId = (payload as any).runId as string | undefined;
    const statusRuntime = (payload as any).runtimeType as unknown;
    const rolledBackFrom = typeof (payload as any).rolledBackFrom === 'string' && (payload as any).rolledBackFrom.trim() !== ''
      ? (payload as any).rolledBackFrom.trim()
      : null;

    if (statusRunId && typeof statusRuntime === 'string' && statusRuntime !== '') {
      const rt = statusRuntime;
      set((state) => ({
        runRuntimeByRun: state.runRuntimeByRun[statusRunId] === rt
          ? state.runRuntimeByRun
          : { ...state.runRuntimeByRun, [statusRunId]: rt },
      }));
    }

    const channelId = payload.channelId as string | undefined;
    const agentId = payload.agentId as string | undefined;
    const status = (payload.status ?? payload.to) as string | undefined;
    if (typeof seq === 'number' && channelId) persistSeq(channelId, seq);
    if (!channelId || !status) return;
    const st = String(status).toLowerCase();
    const nowIso = new Date().toISOString();

    // Track honest resolved runtime & rollback pill for ModeSelector / StatusStrip (Invariant #9)
    if ((typeof statusRuntime === 'string' && statusRuntime !== '') || rolledBackFrom) {
      set((state) => {
        const prev = state.lastResolvedRuntimeByChannel[channelId];
        const nextRuntime = typeof statusRuntime === 'string' && statusRuntime !== ''
          ? statusRuntime
          : (prev?.runtime || 'agentic');
        const nextRollback = rolledBackFrom ?? (prev?.runId === statusRunId ? prev?.rolledBackFrom ?? null : null);
        return {
          lastResolvedRuntimeByChannel: {
            ...state.lastResolvedRuntimeByChannel,
            [channelId]: {
              runtime: nextRuntime,
              rolledBackFrom: nextRollback,
              runId: statusRunId ?? prev?.runId ?? null,
              updatedAt: nowIso,
            },
          },
        };
      });
    }

    if (statusRunId) {
      const prevJob = get().jobsByRun[statusRunId] as jobRow | undefined;
      const payloadWs = typeof (payload as any).workspaceId === 'string' && (payload as any).workspaceId.trim() !== ''
        ? (payload as any).workspaceId.trim()
        : (get().activeWorkspaceId ?? undefined);
      const liveAgentName = typeof (payload as any).agentName === 'string' && (payload as any).agentName.trim() !== ''
        ? (payload as any).agentName
        : (agentId ? get().agents.find((a: Agent) => a.id === agentId)?.name : undefined);
      const liveChannelName = typeof (payload as any).channelName === 'string' && (payload as any).channelName.trim() !== ''
        ? (payload as any).channelName
        : (resolveChannelLabel(channelId, get().workspaces, get().archivedChannels, null, '') || undefined);
      const nextJob = projectJobStatusEvent(
        prevJob,
        {
          runId: statusRunId,
          channelId,
          agentId,
          workspaceId: payloadWs,
          agentName: liveAgentName,
          channelName: liveChannelName,
          runtimeType: statusRuntime,
          rolledBackFrom,
          status,
          tokens: (payload as any).tokens,
          promptTokens: (payload as any).promptTokens,
          cost: (payload as any).cost,
          contextPct: (payload as any).contextPct,
          usage: (payload as any).usage,
        },
        prevJob?.runtime ?? get().runRuntimeByRun[statusRunId] ?? null,
        nowIso,
      );
      if (nextJob) {
        const nextJobs = { ...get().jobsByRun, [statusRunId]: nextJob };
        set({ jobsByRun: nextJobs });
        persistJobsByRun(nextJobs, get().activeWorkspaceId);
      }
    }

    if (st === 'cancelled') {
      let inheritedTurnId: string | undefined;
      if (agentId) {
        inheritedTurnId = clearStreamStateFor(channelId, agentId, statusRunId);
        lastTurnFinishedAt[channelAgentKey(channelId, agentId)] = Date.now();
      }
      set((state) => {
        const nextCancelling = { ...state.cancellingByAgent };
        if (agentId) delete nextCancelling[`${channelId}:${agentId}`];
        delete nextCancelling[`${channelId}:*`];
        let updated = [...state.messages] as Message[];
        let bufferedContent = '';
        let bufferedMonologue: string | undefined;
        const streamIdx = agentId ? updated.findIndex((m) => m.id === `stream-${agentId}` && m.channelId === channelId) : -1;
        if (streamIdx !== -1) {
          bufferedContent = updated[streamIdx].content || '';
          bufferedMonologue = (updated[streamIdx].metadata as any)?.monologue;
          if (!inheritedTurnId) inheritedTurnId = updated[streamIdx].streamTurnId;
        }
        updated = updated.filter((m) => {
          if (m.channelId !== channelId) return true;
          if (agentId && (m.id === `stream-${agentId}` || m.id === `stream-tool-${agentId}`)) return false;
          if (!agentId && (m.id.startsWith('stream-') || m.id.startsWith('stream-tool-'))) return false;
          return true;
        });
        const targetAgentId = agentId || 'system';
        const agentName = state.agents.find((a: Agent) => a.id === targetAgentId)?.name || (agentId ? 'Agent' : 'Run');
        const cancelledMsg: Message = {
          id: `cancelled-${targetAgentId}-${Date.now()}`,
          ...(inheritedTurnId ? { streamTurnId: inheritedTurnId } : {}),
          type: 'agent',
          content: bufferedContent || 'Run cancelled by user.',
          authorId: targetAgentId,
          authorName: agentName,
          authorAvatar: '🤖',
          channelId,
          timestamp: nowIso,
          turnStatus: 'cancelled',
          metadata: bufferedMonologue ? { monologue: bufferedMonologue, cancelled: true } : { cancelled: true },
        };
        updated.push(cancelledMsg);
        writeMessagesMirror(updated);
        return {
          messages: updated,
          cancellingByAgent: nextCancelling,
          agents: state.agents.map((ag: Agent) => ag.id === agentId ? { ...ag, status: 'idle', lastActive: nowIso } : ag),
        };
      });
    } else if (st === 'completed' || st === 'failed') {
      set((state) => {
        const next = { ...state.cancellingByAgent };
        if (agentId) delete next[`${channelId}:${agentId}`];
        return { cancellingByAgent: next };
      });
      if (agentId) {
        clearStreamStateFor(channelId, agentId, statusRunId);
        lastTurnFinishedAt[channelAgentKey(channelId, agentId)] = Date.now();
      }
      if (st === 'completed' && statusRunId) {
        void get().fetchArtifacts(statusRunId);
      }
      if (typeof document !== 'undefined' && typeof Notification !== 'undefined') {
        try {
          if (!get().isChannelMuted(channelId) && (document.hidden || (typeof document.hasFocus === 'function' && !document.hasFocus()))) {
            if (Notification.permission === 'default') {
              Notification.requestPermission().catch(() => {});
            }
            if (Notification.permission === 'granted') {
              const agentName = get().agents.find((a: Agent) => a.id === agentId)?.name || 'Agent';
              const title = st === 'completed' ? `Run completed: ${agentName}` : `Run failed: ${agentName}`;
              const body = `Channel ${resolveChannelLabel(channelId, get().workspaces)} • ${st}`;
              try {
                const note = new Notification(title, { body });
                note.onclick = () => {
                  try { void applyDeepLink({ channelId, runId: statusRunId }); } catch {}
                };
              } catch {}
            }
          }
        } catch {}
      }
    } else if (st === 'running' || st === 'starting' || st === 'queued') {
      if (get().activeChannelId === channelId && agentId) {
        set((state) => ({
          agents: state.agents.map((ag: Agent) => ag.id === agentId ? { ...ag, status: 'executing', lastActive: nowIso } : ag),
        }));
      }
    }
  };

  socket.on('connect', onConnect);
  socket.on('disconnect', onDisconnect);
  socket.on('connect_error' as any, onConnectError);
  socket.on('message:new', onMessageNew);
  socket.on('message:stream', onMessageStream);
  socket.on('tool:start', onToolStart);
  socket.on('tool:output_delta' as any, onToolOutputDelta);
  socket.on('tool:complete', onToolComplete);
  socket.on('agent:status', onAgentStatus);
  socket.on('agent:thinking', onAgentThinking);
  socket.on('workspace:sync', onWorkspaceSync);
  socket.on('budget:exceeded', onBudgetExceeded);
  socket.on('budget:warning', onBudgetWarning);
  socket.on('delegation:start' as any, onDelegationStart);
  socket.on('delegation:completed' as any, onDelegationCompleted);
  socket.on('agent:paused', onAgentPaused);
  socket.on('agent:resumed', onAgentResumed);
  socket.on('runtime:snapshot', onRuntimeSnapshot);
  socket.on('escalation:created', onEscalationCreated);
  socket.on('strike:initiated', onStrikeInitiated);
  socket.on('sandbox:updated', onSandboxUpdated);
  socket.on('approval.requested' as any, handleApprovalRequested);
  socket.on('approval.decided' as any, handleApprovalDecided);
  socket.on('artifact.created' as any, handleArtifactCreated);
  socket.on('diff.created' as any, handleArtifactCreated);
  socket.on('artifact.updated' as any, handleArtifactCreated);
  socket.on('browser:frame' as any, onBrowserFrame);
  socket.on('browser:state' as any, onBrowserState);
  socket.on('run.status_changed' as any, onRunStatusChanged);

  const pruneTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, ts] of Object.entries(lastTurnFinishedAt)) {
      if (now - ts > 15000) delete lastTurnFinishedAt[key];
    }
  }, 30000);
  (pruneTimer as any).unref?.();

  const dispose = () => {
    try {
      clearInterval(pruneTimer);
      if (streamCoalesceTimer) { clearTimeout(streamCoalesceTimer); streamCoalesceTimer = null; }
      if (streamRaf !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(streamRaf);
        streamRaf = null;
      }
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('connect_error' as any, onConnectError);
      socket.off('message:new', onMessageNew);
      socket.off('message:stream', onMessageStream);
      socket.off('tool:start', onToolStart);
      socket.off('tool:output_delta' as any, onToolOutputDelta);
      socket.off('tool:complete', onToolComplete);
      socket.off('agent:status', onAgentStatus);
      socket.off('agent:thinking', onAgentThinking);
      socket.off('workspace:sync', onWorkspaceSync);
      socket.off('budget:exceeded', onBudgetExceeded);
      socket.off('budget:warning', onBudgetWarning);
      socket.off('delegation:start' as any, onDelegationStart);
      socket.off('delegation:completed' as any, onDelegationCompleted);
      socket.off('agent:paused', onAgentPaused);
      socket.off('agent:resumed', onAgentResumed);
      socket.off('runtime:snapshot', onRuntimeSnapshot);
      socket.off('escalation:created', onEscalationCreated);
      socket.off('strike:initiated', onStrikeInitiated);
      socket.off('sandbox:updated', onSandboxUpdated);
      socket.off('approval.requested' as any, handleApprovalRequested);
      socket.off('approval.decided' as any, handleApprovalDecided);
      socket.off('artifact.created' as any, handleArtifactCreated);
      socket.off('diff.created' as any, handleArtifactCreated);
      socket.off('artifact.updated' as any, handleArtifactCreated);
      socket.off('browser:frame' as any, onBrowserFrame);
      socket.off('browser:state' as any, onBrowserState);
      socket.off('run.status_changed' as any, onRunStatusChanged);
    } catch {}
  };

  return {
    seqCursors,
    persistSeq,
    emitChannelJoinDebounced,
    fetchGapAndDigest,
    stashChannelStreams,
    materializeChannelStreams,
    resetWorkspaceStreams,
    dispose,
  };
}
