import { socket, emitChannelJoin, emitChannelLeave } from '../../src/config/socket';
import { apiClient, resolveApiUrl } from '../../src/api/client';
import {
  encodeBeforeParam,
  parseMessagesEnvelope,
  prependOlderMessages,
  type PageCursor,
} from '../message-pagination';
import { loadOperatorProfile } from '../../components/workspace/operator-profile-model';
import {
  composerModeToRuntime,
  runtimeToComposerMode,
  type ComposerMode,
  type Message,
} from '../../types/crowd-os';
import {
  buildStoreAuthHeaders,
  isChannelMutedLS,
  mapBackendMessages,
  persistActiveChannel,
  persistOutbox,
  pushChannelHistory,
  schedulePersistDraftByChannel,
  writeMessagesMirror,
  type CrowdOSState,
  type StoreGet,
  type StoreSet,
  type draftRow,
  type outboxEntry,
  type outboxStatus,
} from './store-types';
import type { StreamRuntimeController } from './stream-slice';

export type MessagesSlice = Pick<
  CrowdOSState,
  | 'messages'
  | 'channelCursors'
  | 'isLoadingOlder'
  | 'messageLocateTarget'
  | 'channelSeq'
  | 'reconnectDigest'
  | 'selectedMode'
  | 'isPinned'
  | 'pinnedModeByChannel'
  | 'draftByChannel'
  | 'draftExpandNonce'
  | 'outbox'
  | 'appliesTo'
  | 'setActiveChannel'
  | 'loadOlderMessages'
  | 'openMessageAt'
  | 'clearMessageLocate'
  | 'addMessage'
  | 'clearChannelMessages'
  | 'editResend'
  | 'regenerate'
  | 'clearReconnectDigest'
  | 'emitChannelJoin'
  | 'isChannelMuted'
  | 'setMode'
  | 'togglePin'
  | 'hydrateChannelPin'
  | 'resetOnChannelChange'
  | 'setDraft'
  | 'clearDraft'
  | 'bumpDraftExpandNonce'
  | 'queueSend'
  | 'flushOutbox'
  | 'removeOutboxEntry'
  | 'setAppliesTo'
>;

export interface MessagesSliceInitial {
  messages: Message[];
  selectedMode: ComposerMode;
  pinnedModeByChannel: Record<string, ComposerMode>;
  draftByChannel: Record<string, draftRow>;
  outbox: outboxEntry[];
}

export function createMessagesSlice(
  set: StoreSet,
  get: StoreGet,
  initial: MessagesSliceInitial,
  stream: StreamRuntimeController,
): MessagesSlice {
  return {
    messages: initial.messages,
    channelCursors: {} as Record<string, PageCursor | null>,
    isLoadingOlder: false,
    messageLocateTarget: null,
    channelSeq: stream.seqCursors,
    reconnectDigest: null,
    selectedMode: initial.selectedMode,
    isPinned: initial.selectedMode !== 'auto',
    pinnedModeByChannel: initial.pinnedModeByChannel,
    draftByChannel: initial.draftByChannel,
    draftExpandNonce: 0,
    outbox: initial.outbox,
    appliesTo: {},

    clearReconnectDigest: () => set({ reconnectDigest: null }),

    emitChannelJoin: (channelId: string, workspaceId?: string | null) => {
      if (workspaceId && workspaceId !== get().activeWorkspaceId) {
        try { emitChannelJoin(channelId, workspaceId); } catch {}
        return;
      }
      stream.emitChannelJoinDebounced(channelId);
    },

    isChannelMuted: (channelId: string) => isChannelMutedLS(channelId),

    setMode: (mode, channelId) => {
      set((s) => {
        const pinChannel = channelId || s.activeChannelId;
        const isPinnedHere = !!pinChannel && s.isPinned;
        if (isPinnedHere && pinChannel) {
          void apiClient
            .updateChannelSettings(pinChannel, { pinnedRuntime: composerModeToRuntime(mode) })
            .catch((err) => console.warn('[Pin] failed to persist channel runtime pin:', err));
        }
        const nextPinned = isPinnedHere && pinChannel
          ? { ...s.pinnedModeByChannel, [pinChannel]: mode }
          : s.pinnedModeByChannel;
        return {
          selectedMode: mode,
          pinnedModeByChannel: nextPinned,
          isPinned: isPinnedHere,
        };
      });
    },

    togglePin: () => {
      set((s) => {
        const channelId = s.activeChannelId;
        if (!channelId) return {};
        const nextIsPinned = !s.isPinned;
        const nextPinnedModes = { ...s.pinnedModeByChannel };
        if (nextIsPinned) nextPinnedModes[channelId] = s.selectedMode;
        else delete nextPinnedModes[channelId];

        if (typeof localStorage !== 'undefined') {
          try {
            localStorage.setItem('crowdos_pinned_modes', JSON.stringify(nextPinnedModes));
          } catch {}
        }

        void apiClient
          .updateChannelSettings(channelId, {
            pinnedRuntime: nextIsPinned ? composerModeToRuntime(s.selectedMode) : null,
          })
          .catch((err) => console.warn('[Pin] failed to persist channel runtime pin:', err));

        return { isPinned: nextIsPinned, pinnedModeByChannel: nextPinnedModes };
      });
    },

    hydrateChannelPin: async (channelId) => {
      if (!channelId) return;
      try {
        const settings = await apiClient.getChannelSettings(channelId);
        const mode = runtimeToComposerMode(settings?.pinnedRuntime);
        set((s) => {
          const nextPinnedModes = { ...s.pinnedModeByChannel };
          if (mode === 'auto') delete nextPinnedModes[channelId];
          else nextPinnedModes[channelId] = mode;
          if (typeof localStorage !== 'undefined') {
            try {
              localStorage.setItem('crowdos_pinned_modes', JSON.stringify(nextPinnedModes));
            } catch {}
          }
          const isActive = s.activeChannelId === channelId;
          if (!isActive) return { pinnedModeByChannel: nextPinnedModes };
          return {
            pinnedModeByChannel: nextPinnedModes,
            isPinned: mode !== 'auto',
            selectedMode: mode,
          };
        });
      } catch (err) {
        console.warn('[Pin] failed to read channel runtime pin:', err);
      }
    },

    resetOnChannelChange: (channelId) => {
      set((s) => {
        const pinnedMode = channelId ? s.pinnedModeByChannel[channelId] : undefined;
        if (pinnedMode) {
          return { selectedMode: pinnedMode, isPinned: true };
        }
        return { selectedMode: 'auto', isPinned: false };
      });
    },

    setActiveChannel: async (id) => {
      const prevActive = get().activeChannelId;
      if (prevActive && prevActive !== id) {
        // Retain any live working tool cards & stream buffers for the channel we are leaving.
        stream.stashChannelStreams(prevActive, get().messages);
        emitChannelLeave(prevActive, get().activeWorkspaceId);
      }

      const updatedWorkspaces = get().workspaces.map((ws) => {
        if (ws.id === get().activeWorkspaceId) {
          return {
            ...ws,
            channels: ws.channels
              ? ws.channels.map((ch) => (ch.id === id ? { ...ch, unreadCount: 0, hasMention: false } : ch))
              : undefined,
            categories: ws.categories.map((cat) => ({
              ...cat,
              channels: cat.channels.map((ch) => (ch.id === id ? { ...ch, unreadCount: 0, hasMention: false } : ch)),
            })),
          };
        }
        return ws;
      });

      if (typeof localStorage !== 'undefined') {
        try { localStorage.setItem('crowdos_workspaces', JSON.stringify(updatedWorkspaces)); } catch {}
      }

      persistActiveChannel(id);
      pushChannelHistory(get().activeWorkspaceId, id, false);

      // Materialize any background live streams for the arriving channel immediately
      const existingArriving = get().messages.filter((m) => m.channelId === id);
      const immediateWithStreams = stream.materializeChannelStreams(id, existingArriving, get().agents);

      set({
        activeChannelId: id,
        workspaces: updatedWorkspaces,
        ...(immediateWithStreams.length > existingArriving.length
          ? {
              messages: [
                ...get().messages.filter((m) => m.channelId !== id),
                ...immediateWithStreams,
              ],
            }
          : {}),
      });

      get().resetOnChannelChange(id);
      void get().hydrateChannelPin(id);
      stream.emitChannelJoinDebounced(id);

      try {
        const msgRes = await fetch(
          resolveApiUrl(`/api/channels/${id}/messages`),
          { headers: buildStoreAuthHeaders(get().activeWorkspaceId) },
        );
        if (get().activeChannelId !== id) return;
        if (msgRes.ok) {
          const payload = await msgRes.json();
          if (get().activeChannelId !== id) return;
          const { chronological, cursor } = parseMessagesEnvelope(payload);
          const hydratedMessages = mapBackendMessages(chronological);
          // Re-attach any active background streams & working tool cards for this channel
          const withLiveStreams = stream.materializeChannelStreams(id, hydratedMessages, get().agents);
          set({
            messages: withLiveStreams,
            channelCursors: { ...get().channelCursors, [id]: cursor },
          });
          const maxSeq = chronological.reduce((m: number, r: any) => Math.max(m, r.sequenceNumber ?? 0), 0);
          if (maxSeq > 0) stream.persistSeq(id, maxSeq);
        }
      } catch {
        console.warn('Failed to fetch live message logs from backend, local store logs active.');
      }

      try {
        const afterSeq = stream.seqCursors[id] ?? 0;
        if (afterSeq > 0) {
          await stream.fetchGapAndDigest(id, afterSeq);
          if (get().activeChannelId !== id) return;
        }
      } catch {}

      const pendingDigest = get().reconnectDigest;
      if (pendingDigest?.visible) {
        setTimeout(() => {
          const cur = get().reconnectDigest;
          if (cur?.message === pendingDigest.message) set({ reconnectDigest: null });
        }, 9000);
      }
    },

    loadOlderMessages: async () => {
      const channelId = get().activeChannelId;
      if (!channelId || get().isLoadingOlder) return;
      const cursor = get().channelCursors[channelId];
      if (!cursor) return;

      set({ isLoadingOlder: true });
      try {
        const msgRes = await fetch(
          resolveApiUrl(`/api/channels/${channelId}/messages?before=${encodeURIComponent(encodeBeforeParam(cursor))}`),
          { headers: buildStoreAuthHeaders(get().activeWorkspaceId) },
        );
        if (!msgRes.ok) {
          set({ isLoadingOlder: false });
          return;
        }
        const payload = await msgRes.json();
        if (get().activeChannelId !== channelId) {
          set({ isLoadingOlder: false });
          return;
        }
        const { chronological, cursor: nextCursor } = parseMessagesEnvelope(payload);
        const olderPage = mapBackendMessages(chronological);

        set((state) => ({
          messages: prependOlderMessages(state.messages, olderPage),
          channelCursors: { ...state.channelCursors, [channelId]: nextCursor },
          isLoadingOlder: false,
        }));
      } catch {
        set({ isLoadingOlder: false });
      }
    },

    openMessageAt: async (target) => {
      set({ messageLocateTarget: { channelId: target.channelId, messageId: target.messageId } });
      await get().setActiveChannel(target.channelId);
      const LOCATE_MAX_PAGES = 12;
      let found = false;
      for (let i = 0; i < LOCATE_MAX_PAGES; i++) {
        if (get().messageLocateTarget?.messageId !== target.messageId) return;
        if (get().messages.some((m) => m.id === target.messageId)) { found = true; break; }
        const before = get().messages.length;
        const beforeCursor = get().channelCursors[target.channelId];
        await get().loadOlderMessages();
        if (get().messages.length === before) break;
        if (JSON.stringify(get().channelCursors[target.channelId]) === JSON.stringify(beforeCursor)) break;
      }
      if (!found && get().messageLocateTarget?.messageId === target.messageId) {
        set({ messageLocateTarget: null });
      }
    },

    clearMessageLocate: () => {
      set({ messageLocateTarget: null });
    },

    addMessage: (msg) => {
      const activeCh = get().activeChannelId;
      if (!activeCh) return;
      let profile: { name: string; tag: string; preference: string | null };
      try {
        profile = loadOperatorProfile();
      } catch {
        profile = { name: 'Local operator', tag: 'Human', preference: null };
      }
      socket.emit('user:message', {
        channelId: activeCh,
        content: msg.content,
        mentions: msg.mentions || [],
        mode: (msg as any).mode || (msg as any).runtimeMode || get().selectedMode,
        runtimeMode: (msg as any).mode || (msg as any).runtimeMode || get().selectedMode,
        authorName: (msg as any).authorName || profile.name,
        authorTag: (msg as any).authorTag || profile.tag,
        userPreference: (msg as any).userPreference ?? profile.preference ?? null,
      });
    },

    clearChannelMessages: (channelId) => {
      const updated = get().messages.filter((msg) => msg.channelId !== channelId);
      writeMessagesMirror(updated);
      set({ messages: updated });
    },

    setDraft: (channelId, patch) => {
      if (!channelId) return;
      const prev = (get().draftByChannel[channelId] || {}) as Partial<draftRow>;
      const next: Record<string, draftRow> = {
        ...get().draftByChannel,
        [channelId]: {
          text: patch.text !== undefined ? patch.text : (prev.text ?? ''),
          mentionIds: patch.mentionIds !== undefined
            ? patch.mentionIds.filter((a): a is string => typeof a === 'string')
            : (prev.mentionIds ?? []),
          runtime: patch.runtime !== undefined ? patch.runtime : (prev.runtime ?? null),
          mountSnapshot: patch.mountSnapshot !== undefined ? patch.mountSnapshot : (prev.mountSnapshot ?? null),
          updatedAt: new Date().toISOString(),
        },
      };
      set({ draftByChannel: next });
      schedulePersistDraftByChannel(next);
    },

    clearDraft: (channelId) => {
      if (!channelId) return;
      if (!get().draftByChannel[channelId]) return;
      const next = { ...get().draftByChannel };
      delete next[channelId];
      set({ draftByChannel: next });
      schedulePersistDraftByChannel(next);
    },

    bumpDraftExpandNonce: () => {
      set((state) => ({ draftExpandNonce: (state.draftExpandNonce || 0) + 1 }));
    },

    queueSend: (entry) => {
      const id = `outbox-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
      const row: outboxEntry = {
        id,
        channelId: entry.channelId,
        content: entry.content,
        mentionIds: Array.isArray(entry.mentionIds)
          ? entry.mentionIds.filter((a): a is string => typeof a === 'string')
          : [],
        runtimeMode: typeof entry.runtimeMode === 'string' ? entry.runtimeMode : (entry.runtimeMode ?? null),
        queuedAt: new Date().toISOString(),
        status: 'queued',
      };
      const next = [...get().outbox, row];
      set({ outbox: next });
      persistOutbox(next);
      return id;
    },

    flushOutbox: () => {
      const pending = get().outbox.filter((e) => e.status === 'queued');
      if (pending.length === 0) return;
      const ordered = [...pending].sort((a, b) => (a.queuedAt < b.queuedAt ? -1 : 1));
      const seen = new Set<string>();
      for (const entry of ordered) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        try {
          let profile: { name: string; tag: string; preference: string | null };
          try {
            profile = loadOperatorProfile();
          } catch {
            profile = { name: 'Local operator', tag: 'Human', preference: null };
          }
          socket.emit('user:message' as any, {
            channelId: entry.channelId,
            content: entry.content,
            mentions: entry.mentionIds,
            mode: entry.runtimeMode,
            runtimeMode: entry.runtimeMode,
            outboxId: entry.id,
            authorName: profile.name,
            authorTag: profile.tag,
            userPreference: profile.preference ?? null,
          } as any);
        } catch {
          const next = get().outbox.map((e) =>
            e.id === entry.id ? { ...e, status: 'failed' as outboxStatus } : e
          );
          set({ outbox: next });
          persistOutbox(next);
        }
      }
    },

    removeOutboxEntry: (id) => {
      if (!id) return;
      const next = get().outbox.filter((e) => e.id !== id);
      if (next.length === get().outbox.length) return;
      set({ outbox: next });
      persistOutbox(next);
    },

    setAppliesTo: (channelId, scope) => {
      if (!channelId) return;
      if (scope !== 'current' && scope !== 'next') return;
      set((state) => ({
        appliesTo: { ...state.appliesTo, [channelId]: scope },
      }));
    },

    editResend: (originalMessageId, newContent) => {
      const state = get();
      const orig = state.messages.find((m: Message) => m.id === originalMessageId);
      const channelId = orig?.channelId || state.activeChannelId;
      if (!channelId || !newContent.trim()) return;
      socket.emit('user:message' as any, {
        channelId,
        content: newContent,
        mentions: orig?.mentions || [],
        mode: state.selectedMode,
        runtimeMode: state.selectedMode,
        originalMessageId,
      } as any);
    },

    regenerate: (messageId) => {
      const state = get();
      const target = state.messages.find((m: Message) => m.id === messageId);
      if (!target) return;
      const idx = state.messages.findIndex((m: Message) => m.id === messageId);
      let human: Message | undefined;
      for (let i = idx; i >= 0; i--) {
        const cand = state.messages[i];
        if (cand.type === 'human' && cand.channelId === target.channelId) {
          human = cand;
          break;
        }
      }
      const content = human?.content || target.content;
      const channelId = target.channelId;
      socket.emit('user:message' as any, {
        channelId,
        content,
        mentions: human?.mentions || [],
        mode: state.selectedMode,
        runtimeMode: state.selectedMode,
        regenerateFrom: messageId,
      } as any);
    },
  };
}
