import { socket } from '../../src/config/socket';
import { apiClient, apiErrorStatus } from '../../src/api/client';
import { projectServerRunRow } from '../job-projection';
import { resolveChannelLabel } from '../channel-label';
import type { Agent } from '../../types/crowd-os';
import {
  persistJobsByRun,
  type ArtifactRow,
  type CrowdOSState,
  type StoreGet,
  type StoreSet,
  type jobRow,
} from './store-types';

export type RunsSlice = Pick<
  CrowdOSState,
  | 'cancellingByAgent'
  | 'artifactsByRun'
  | 'artifactsFetching'
  | 'artifactsFetchError'
  | 'diffBusy'
  | 'diffError'
  | 'restoreAuditByRun'
  | 'runRuntimeByRun'
  | 'lastResolvedRuntimeByChannel'
  | 'jobsByRun'
  | 'cancelRun'
  | 'stopRun'
  | 'hydrateRuns'
  | 'retryRun'
  | 'fetchArtifacts'
  | 'applyDiff'
  | 'revertDiff'
  | 'setDiffBusy'
  | 'setDiffError'
  | 'clearDiffError'
  | 'applyAllDiffs'
  | 'restoreRun'
>;

export function createRunsSlice(
  set: StoreSet,
  get: StoreGet,
  initialJobsByRun: Record<string, jobRow>,
): RunsSlice {
  return {
    cancellingByAgent: {},
    artifactsByRun: {} as Record<string, ArtifactRow[]>,
    artifactsFetching: {} as Record<string, boolean>,
    artifactsFetchError: {} as Record<string, string | null>,
    diffBusy: null,
    diffError: null,
    restoreAuditByRun: {},
    runRuntimeByRun: {},
    lastResolvedRuntimeByChannel: {},
    jobsByRun: initialJobsByRun,

    cancelRun: (channelId: string, agentId?: string, runId?: string) => {
      const targetChannel = channelId || get().activeChannelId;
      if (!targetChannel) return;
      if (agentId) {
        set((s) => ({ cancellingByAgent: { ...s.cancellingByAgent, [`${targetChannel}:${agentId}`]: true } }));
      } else {
        const streamingAgents = new Set<string>();
        const msgs = get().messages;
        for (const m of msgs) {
          if (m.id.startsWith('stream-') && m.channelId === targetChannel) streamingAgents.add(m.authorId);
        }
        if (streamingAgents.size === 0) {
          for (const ag of get().agents) {
            if (ag.status === 'executing' || (ag.status as string) === 'thinking' || ag.status === 'working') {
              streamingAgents.add(ag.id);
            }
          }
        }
        const updates: Record<string, boolean> = {};
        if (streamingAgents.size > 0) {
          for (const aid of streamingAgents) updates[`${targetChannel}:${aid}`] = true;
        } else {
          updates[`${targetChannel}:*`] = true;
        }
        set((s) => ({ cancellingByAgent: { ...s.cancellingByAgent, ...updates } }));
      }
      try { socket.emit('user:cancel' as any, { channelId: targetChannel, agentId, runId }); } catch {}
      setTimeout(() => {
        set((s) => {
          const next = { ...s.cancellingByAgent };
          if (agentId) delete next[`${targetChannel}:${agentId}`];
          else Object.keys(next).forEach((k) => { if (k.startsWith(`${targetChannel}:`)) delete next[k]; });
          return { cancellingByAgent: next };
        });
      }, 5000);
    },

    stopRun: (runId) => {
      const job = get().jobsByRun[runId] as jobRow | undefined;
      const channelId = job?.channelId || get().activeChannelId;
      if (!channelId) return;
      const agentId = job && job.agentIds.length === 1 ? job.agentIds[0] : undefined;
      get().cancelRun(channelId, agentId, runId);
    },

    fetchArtifacts: async (runId) => {
      set((state) => ({
        artifactsFetching: { ...state.artifactsFetching, [runId]: true },
        artifactsFetchError: { ...state.artifactsFetchError, [runId]: null },
      }));
      try {
        const data = await apiClient.getArtifacts(runId);
        const rows: ArtifactRow[] = ((data as any).artifacts || data || []) as ArtifactRow[];
        const mapped = rows.map((r: any) => ({
          ...r,
          createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : new Date().toISOString(),
        }));
        set((state) => ({
          artifactsByRun: { ...state.artifactsByRun, [runId]: mapped },
          artifactsFetching: { ...state.artifactsFetching, [runId]: false },
          artifactsFetchError: { ...state.artifactsFetchError, [runId]: null },
        }));
      } catch (err: any) {
        set((state) => ({
          artifactsFetching: { ...state.artifactsFetching, [runId]: false },
          artifactsFetchError: { ...state.artifactsFetchError, [runId]: err?.message || 'Failed to load diffs.' },
        }));
      }
    },

    applyDiff: async (artifactId) => {
      const all = Object.values(get().artifactsByRun as Record<string, ArtifactRow[]>).flat() as ArtifactRow[];
      const art = all.find((a) => a.id === artifactId);
      if (!art || !art.path) return;
      const workspaceId = get().activeWorkspaceId || art.workspaceId || 'default';
      const channelId = get().activeChannelId;
      let content = art.contentRef ?? '';
      try {
        const full = await apiClient.getArtifact(artifactId) as any;
        const row = (full as any)?.artifact ?? full;
        if (typeof (row as any)?.contentRef === 'string') content = (row as any).contentRef;
      } catch {}
      await apiClient.applyFileContent(art.path, content, workspaceId, channelId);
      get().incrementFilesystemRevision();
    },

    revertDiff: async (artifactId) => {
      const all = Object.values(get().artifactsByRun as Record<string, ArtifactRow[]>).flat() as ArtifactRow[];
      const art = all.find((a) => a.id === artifactId);
      if (!art || !art.path) return;
      const workspaceId = get().activeWorkspaceId || art.workspaceId || 'default';
      const channelId = get().activeChannelId;
      if (!art.beforeHash) {
        await apiClient.deleteFile(art.path, workspaceId, channelId);
      } else {
        let before = '';
        if (art.patch) {
          const lines = art.patch.split('\n');
          const beforeLines: string[] = [];
          for (const line of lines) {
            if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('@@')) continue;
            if (line.startsWith('-') || line.startsWith(' ')) beforeLines.push(line.slice(1));
          }
          before = beforeLines.join('\n');
        }
        if (before) {
          await apiClient.applyFileContent(art.path, before, workspaceId, channelId);
        } else {
          await apiClient.deleteFile(art.path, workspaceId, channelId);
        }
      }
      get().incrementFilesystemRevision();
    },

    setDiffBusy: (busy) => {
      set({ diffBusy: busy });
    },

    clearDiffError: () => {
      set({ diffError: null });
    },

    setDiffError: (message) => {
      set({ diffError: message });
    },

    applyAllDiffs: async (runId) => {
      const token = 'apply-all:' + runId;
      set({ diffBusy: token, diffError: null });
      try {
        const rows = (get().artifactsByRun[runId] || []) as ArtifactRow[];
        const diffs = rows.filter((a) => a.artifactType === 'diff' || a.patch);
        for (const art of diffs) {
          if (!art.path) continue;
          await get().applyDiff(art.id);
        }
      } catch (err: any) {
        set({ diffError: err?.message || 'Failed to apply all diffs' });
      } finally {
        set({ diffBusy: null });
      }
    },

    restoreRun: async (runId) => {
      const token = 'restore:' + runId;
      set({ diffBusy: token, diffError: null });
      try {
        const rows = (get().artifactsByRun[runId] || []) as ArtifactRow[];
        const diffs = rows.filter((a) => a.artifactType === 'diff' || a.patch || a.path);
        const files: string[] = [];
        for (const art of diffs) {
          if (!art.path) continue;
          await get().revertDiff(art.id);
          if (!files.includes(art.path)) files.push(art.path);
        }
        set((state) => ({
          restoreAuditByRun: {
            ...state.restoreAuditByRun,
            [runId]: { restoredAt: new Date().toISOString(), files },
          },
        }));
      } catch (err: any) {
        set({ diffError: err?.message || 'Failed to restore run' });
      } finally {
        set({ diffBusy: null });
      }
    },

    hydrateRuns: async (workspaceId) => {
      const targetWsId = workspaceId ?? get().activeWorkspaceId;
      if (!targetWsId) return;
      const startedAtIso = new Date().toISOString();
      let res: Awaited<ReturnType<typeof apiClient.listRuns>> | null = null;
      try {
        res = await apiClient.listRuns(100);
      } catch {
        return;
      }
      if (!res || !Array.isArray(res.runs)) return;
      if (get().activeWorkspaceId !== targetWsId) return;

      const state = get();
      const prevJobs = state.jobsByRun as Record<string, jobRow>;
      const prevRuntimes = state.runRuntimeByRun as Record<string, string>;
      const agentNameMap: Record<string, string> = {};
      for (const ag of state.agents) agentNameMap[ag.id] = ag.name;

      if (!res.durable) {
        const nextJobs: Record<string, jobRow> = {};
        let changed = false;
        for (const [id, row] of Object.entries(prevJobs)) {
          if (row.workspaceId && row.workspaceId !== targetWsId) {
            changed = true;
            continue;
          }
          const st = String(row.status || '').toLowerCase();
          if (st === 'resumable' || st === 'orphaned' || st === 'queued') {
            changed = true;
            continue;
          }
          nextJobs[id] = row;
        }
        if (changed) {
          set({ jobsByRun: nextJobs });
          persistJobsByRun(nextJobs, targetWsId);
        }
        return;
      }

      const nextJobs: Record<string, jobRow> = {};
      const nextRuntimes: Record<string, string> = { ...prevRuntimes };
      for (const run of res.runs) {
        const prev = prevJobs[run.id];
        const chLabel = resolveChannelLabel(run.channelId, state.workspaces, state.archivedChannels, prev?.channelName ?? null, '');
        const projected = projectServerRunRow(run, prev, {
          workspaceId: targetWsId,
          agentName: agentNameMap[run.agentId] ?? null,
          channelName: chLabel || null,
          nowIso: startedAtIso,
        });
        nextJobs[run.id] = projected;
        if (projected.runtime) nextRuntimes[run.id] = projected.runtime;
      }
      for (const [id, row] of Object.entries(prevJobs)) {
        if (nextJobs[id]) continue;
        if (row.workspaceId && row.workspaceId !== targetWsId) continue;
        if (row.updatedAt > startedAtIso) nextJobs[id] = row;
      }
      set({ jobsByRun: nextJobs, runRuntimeByRun: nextRuntimes });
      persistJobsByRun(nextJobs, targetWsId);
    },

    retryRun: async (runId) => {
      const activeWsId = get().activeWorkspaceId;
      try {
        const res = await apiClient.retryRun(runId);
        if (res && typeof res.status === 'string') {
          const prev = get().jobsByRun[runId] as jobRow | undefined;
          if (prev) {
            const nextJobs = {
              ...get().jobsByRun,
              [runId]: { ...prev, status: res.status, updatedAt: new Date().toISOString() },
            };
            set({ jobsByRun: nextJobs });
            persistJobsByRun(nextJobs, activeWsId);
          }
        }
        if (res && res.delivery === 'failed') {
          throw new Error(res.deliveryDetail || 'Failed to deliver resumed run');
        }
      } catch (err) {
        try {
          const { run } = await apiClient.getRun(runId);
          const state = get();
          const prev = state.jobsByRun[runId] as jobRow | undefined;
          const agName = state.agents.find((a: Agent) => a.id === run.agentId)?.name ?? null;
          const chLabel = resolveChannelLabel(run.channelId, state.workspaces, state.archivedChannels, prev?.channelName ?? null, '');
          const reconciled = projectServerRunRow(run, prev, {
            workspaceId: run.workspaceId ?? activeWsId,
            agentName: agName,
            channelName: chLabel || null,
          });
          const nextJobs = { ...state.jobsByRun, [runId]: reconciled };
          set({ jobsByRun: nextJobs });
          persistJobsByRun(nextJobs, activeWsId);
          if (String(run.status).toLowerCase() !== 'resumable') {
            throw new Error(`Run is ${run.status} and cannot be resumed.`);
          }
        } catch (probeErr) {
          const status = apiErrorStatus(probeErr);
          if (status === 404 || status === 403) {
            const prevJobs = get().jobsByRun as Record<string, jobRow>;
            if (prevJobs[runId]) {
              const nextJobs = { ...prevJobs };
              delete nextJobs[runId];
              set({ jobsByRun: nextJobs });
              persistJobsByRun(nextJobs, activeWsId);
            }
            throw new Error('Run no longer exists in this workspace — removed stale entry.');
          }
          if (probeErr !== err && probeErr instanceof Error && probeErr.message.startsWith('Run is ')) {
            throw probeErr;
          }
        }
        throw err;
      }
    },
  };
}
