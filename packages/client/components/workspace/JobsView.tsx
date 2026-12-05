import { useEffect, useMemo, useState } from 'react';
import { ArrowRight, ClipboardList, FileCode2, RotateCcw, Square, Terminal, X } from 'lucide-react';
import { useReducedMotion } from 'motion/react';
import { useCrowdOSStore, type jobRow } from '@/stores/crowd-os-store';
import { useShallow } from 'zustand/react/shallow';
import { isStoppableRunStatus } from './run-stoppability';

// Terminal run states from the server state machine (run-state-machine.ts).
// Stop is enabled only for live in-process states (run-stoppability.ts): the
// socket user:cancel transport aborts only runs an executor registered, so
// created/queued queue waits and parked resumable/orphaned rows disable Stop
// (parked rows use Retry). Only resumable rows enable Retry because
// POST /api/runs/:id/resume rejects every other state (routes/runs.ts).
const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled']);

function formatElapsedMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '\u2014';
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return totalSeconds + 's';
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return minutes + 'm ' + (totalSeconds % 60) + 's';
  return Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm';
}

function formatTokens(tokens: number | null | undefined): string {
  return typeof tokens === 'number' ? tokens.toLocaleString() : '\u2014';
}

function formatCost(cost: number | null | undefined): string {
  return typeof cost === 'number' ? '$' + cost.toFixed(4) : '\u2014';
}

function statusTone(status: string): string {
  const st = status.toLowerCase();
  if (st === 'completed') return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/20';
  if (st === 'failed') return 'bg-rose-500/15 text-rose-300 border-rose-500/20';
  if (st === 'cancelled') return 'bg-zinc-800 text-zinc-400 border-zinc-700';
  if (st === 'resumable' || st === 'orphaned') return 'bg-amber-500/15 text-amber-300 border-amber-500/20';
  return 'bg-indigo-500/15 text-indigo-300 border-indigo-500/20';
}

/**
 * Jobs view (Phase D): cross-channel run table projected from the SAME
 * run.status_changed ingestion the header uses (store jobsByRun). No second
 * run model, no new endpoints, no invented rows: step/tokens/cost render a
 * dash until a real source provides them, unknown runtimes render
 * "unknown", and the empty state says so. Stop reuses the existing
 * cancelRun transport (socket user:cancel); Retry reuses the existing POST
 * /api/runs/:id/resume via retryRun. No Pause exists: the server exposes
 * no pause endpoint (routes/runs.ts has only resume/compensations/get).
 * Resumable rows persist across restart via the store jobs mirror.
 */
export function JobsView(): React.JSX.Element {
  const store = useCrowdOSStore(useShallow(function (s) { return {
    jobsByRun: s.jobsByRun,
    stopRun: s.stopRun,
    retryRun: s.retryRun,
    fetchArtifacts: s.fetchArtifacts,
    setActiveChannel: s.setActiveChannel,
    cancellingByAgent: s.cancellingByAgent,
    agents: s.agents,
    workspaces: s.workspaces,
    archivedChannels: s.archivedChannels,
    activeWorkspaceId: s.activeWorkspaceId,
    activeChannelId: s.activeChannelId,
  }; }));
  const jobsByRun = store.jobsByRun;
  const stopRun = store.stopRun;
  const retryRun = store.retryRun;
  const fetchArtifacts = store.fetchArtifacts;
  const setActiveChannel = store.setActiveChannel;
  const cancellingByAgent = store.cancellingByAgent;
  const agents = store.agents ?? [];
  const workspaces = store.workspaces ?? [];
  const archivedChannels = store.archivedChannels ?? [];
  const activeWorkspaceId = store.activeWorkspaceId ?? null;
  const activeChannelId = store.activeChannelId;
  const reduceMotion = useReducedMotion();
  const [statusFilter, setStatusFilter] = useState("all");
  const [channelFilter, setChannelFilter] = useState("all");
  const [agentFilter, setAgentFilter] = useState("");
  const [retryBusy, setRetryBusy] = useState<string | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(function () { return Date.now(); });
  useEffect(function () {
    setRetryError(null);
  }, [activeWorkspaceId]);
  const channelNameById = useMemo(function () {
    const map: Record<string, string> = {};
    for (const ws of workspaces) {
      for (const ch of (ws.channels || [])) map[ch.id] = "#" + ch.name;
      for (const cat of (ws.categories || [])) {
        for (const ch of (cat.channels || [])) map[ch.id] = "#" + ch.name;
      }
    }
    for (const ch of archivedChannels) {
      if (ch?.id && ch?.name && !map[ch.id]) map[ch.id] = "#" + ch.name;
    }
    return map;
  }, [workspaces, archivedChannels]);
  const knownChannelIds = useMemo(function () {
    const ids = new Set<string>();
    const targetWorkspaces = activeWorkspaceId
      ? workspaces.filter(function (ws) { return ws.id === activeWorkspaceId; })
      : workspaces;
    for (const ws of targetWorkspaces) {
      for (const ch of (ws.channels || [])) ids.add(ch.id);
      for (const cat of (ws.categories || [])) {
        for (const ch of (cat.channels || [])) ids.add(ch.id);
      }
    }
    for (const ch of archivedChannels) {
      if (ch?.id) ids.add(ch.id);
    }
    return ids;
  }, [workspaces, archivedChannels, activeWorkspaceId]);
  const agentNameById = useMemo(function () {
    const map: Record<string, string> = {};
    for (const ag of agents) map[ag.id] = ag.name;
    return map;
  }, [agents]);
  const jobs = useMemo(function () {
    return Object.values(jobsByRun)
      .filter(function (job) {
        return !activeWorkspaceId || !job.workspaceId || job.workspaceId === activeWorkspaceId;
      })
      .sort(function (a, b) { return a.updatedAt < b.updatedAt ? 1 : -1; });
  }, [jobsByRun, activeWorkspaceId]);
  const hasLiveJob = useMemo(function () {
    return jobs.some(function (job) { return isStoppableRunStatus(job.status); });
  }, [jobs]);
  useEffect(function () {
    if (!hasLiveJob || reduceMotion) return;
    const id = setInterval(function () { setNowMs(Date.now()); }, 1000);
    return function () { clearInterval(id); };
  }, [hasLiveJob, reduceMotion]);
  const snapshotChannelById = useMemo(function () {
    const map: Record<string, string> = {};
    for (const job of jobs) {
      if (job.channelName && !map[job.channelId]) {
        map[job.channelId] = job.channelName.startsWith('#') ? job.channelName : '#' + job.channelName;
      }
    }
    return map;
  }, [jobs]);
  const statuses = useMemo(function () {
    const out: string[] = [];
    for (const job of jobs) { if (!out.includes(job.status)) out.push(job.status); }
    return out.sort();
  }, [jobs]);
  const channelIds = useMemo(function () {
    const out: string[] = [];
    for (const job of jobs) { if (!out.includes(job.channelId)) out.push(job.channelId); }
    return out.sort();
  }, [jobs]);
  const needle = agentFilter.trim().toLowerCase();
  const filtered = jobs.filter(function (job) {
    if (statusFilter !== "all" && job.status !== statusFilter) return false;
    if (channelFilter !== "all" && job.channelId !== channelFilter) return false;
    if (needle) {
      const hay = job.agentIds.map(function (id) { return (agentNameById[id] || job.agentNames?.[id] || 'Unknown agent').toLowerCase(); }).join(" ");
      if (hay.indexOf(needle) === -1) return false;
    }
    return true;
  });
  const handleRetry = function (runId: string) {
    setRetryBusy(runId);
    setRetryError(null);
    retryRun(runId).catch(function (err) {
      setRetryError(err instanceof Error ? err.message : "Failed to retry run");
    }).finally(function () { setRetryBusy(null); });
  };
  const handleOpenDiff = function (job: jobRow) {
    fetchArtifacts(job.runId);
    if (knownChannelIds.has(job.channelId) && job.channelId !== activeChannelId) void setActiveChannel(job.channelId);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('crowdos:bottom-drawer-open', { detail: { view: 'diff', runId: job.runId } }));
    }
  };
  const handleOpenLogs = function (job: jobRow) {
    if (knownChannelIds.has(job.channelId) && job.channelId !== activeChannelId) void setActiveChannel(job.channelId);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('crowdos:bottom-drawer-open', { detail: { view: 'log', runId: job.runId } }));
    }
  };
  const filtersActive = statusFilter !== "all" || channelFilter !== "all" || needle !== "";
  const clearFilters = function () {
    setStatusFilter("all");
    setChannelFilter("all");
    setAgentFilter("");
  };
  return (
    <>
      <div className="px-4 py-3.5 border-b border-zinc-900 flex items-center justify-between shrink-0 select-none">
        <h2 id="jobs-heading" className="text-[13px] font-medium text-zinc-300 flex items-center gap-2">
          <span className="w-7 h-7 rounded-lg bg-zinc-900 border border-zinc-800 flex items-center justify-center" aria-hidden="true">
            <ClipboardList size={12} className="text-zinc-500" aria-hidden="true" />
          </span>
          Jobs
        </h2>
        <span className="tnum text-[11px] font-mono text-zinc-400 bg-zinc-900 border border-zinc-800 px-2 py-1 rounded-md">{filtered.length}</span>
      </div>
      <div className="px-2 @[195px]:px-3 py-2 border-b border-zinc-900 space-y-1.5 shrink-0">
        <label className="block text-[10px] font-mono uppercase tracking-wide text-zinc-500">
          Status
          <select
            value={statusFilter}
            onChange={e => setStatusFilter(e.target.value)}
            aria-label="Filter jobs by status"
            className="mt-1 w-full bg-zinc-900 border border-zinc-800 rounded-lg px-2 py-1.5 text-[11px] font-mono text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/30"
          >
            <option value="all">All statuses</option>
            {statuses.map(st => <option key={st} value={st}>{st}</option>)}
          </select>
        </label>
        <label className="block text-[10px] font-mono uppercase tracking-wide text-zinc-500">
          Channel
          <select
            value={channelFilter}
            onChange={e => setChannelFilter(e.target.value)}
            aria-label="Filter jobs by channel"
            className="mt-1 w-full bg-zinc-900 border border-zinc-800 rounded-lg px-2 py-1.5 text-[11px] font-mono text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/30"
          >
            <option value="all">All channels</option>
            {channelIds.map(id => <option key={id} value={id}>{channelNameById[id] || snapshotChannelById[id] || 'Deleted channel'}</option>)}
          </select>
        </label>
        <label className="block text-[10px] font-mono uppercase tracking-wide text-zinc-500">
          Agent
          <input
            value={agentFilter}
            onChange={e => setAgentFilter(e.target.value)}
            placeholder="Filter by agent name"
            aria-label="Filter jobs by agent"
            className="mt-1 w-full bg-zinc-900 border border-zinc-800 rounded-lg px-2 py-1.5 text-[11px] font-mono text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/30"
          />
        </label>
        {filtersActive && (
          <button
            onClick={clearFilters}
            className="text-[11px] font-mono text-zinc-400 hover:text-zinc-200 underline underline-offset-2 cursor-pointer"
          >
            Clear filters
          </button>
        )}
        {retryError && (
          <div role="alert" className="flex items-start justify-between gap-2 text-[11px] font-mono text-rose-300 bg-rose-500/10 border border-rose-500/20 rounded-lg px-2 py-1.5">
            <span className="min-w-0 break-words">{retryError}</span>
            <button
              type="button"
              onClick={() => setRetryError(null)}
              aria-label="Dismiss retry error"
              className="shrink-0 text-rose-300/80 hover:text-rose-100 cursor-pointer p-0.5 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/50"
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
      <div className="flex-1 overflow-auto px-2 @[195px]:px-3 py-3 scrollbar-thin overscroll-contain">
        {jobs.length === 0 ? (
          <div className="text-center py-12 px-4">
            <div className="w-12 h-12 rounded-lg bg-zinc-900 border border-zinc-800 flex items-center justify-center mx-auto mb-3 text-zinc-500" aria-hidden="true">
              <ClipboardList size={18} aria-hidden="true" />
            </div>
            <p className="text-sm font-medium text-zinc-300">No jobs yet</p>
            <p className="text-xs text-zinc-500 mt-1">Queued runs will appear here once run status events arrive.</p>
          </div>
        ) : filtered.length === 0 ? (
          <div className="text-center py-12 px-4">
            <p className="text-sm font-medium text-zinc-300">No jobs match these filters</p>
            <button
              onClick={clearFilters}
              className="mt-2 text-xs font-mono text-zinc-400 hover:text-zinc-200 underline underline-offset-2 cursor-pointer"
            >
              Clear filters
            </button>
          </div>
        ) : (
          // UI audit §2.11 (major #10): the 9-column table (min-w 560px) was
          // unreadable by default inside the 260px panel — the stacked job
          // card keeps every field and action but fits the column, in BOTH
          // hosts (desktop right panel + OperationsSheet share JobsView).
          <ul aria-label="Cross-channel runs with status and actions" className="space-y-2">
            {filtered.map(job => {
              const terminal = TERMINAL_RUN_STATUSES.has(job.status.toLowerCase());
              const stoppable = isStoppableRunStatus(job.status);
              const resumable = job.status.toLowerCase() === String("resumable");
              const orphaned = job.status.toLowerCase() === String("orphaned");
              const cancelling = job.status.toLowerCase() === String("cancelling");
              const waitingForWorker = job.status.toLowerCase() === String("created") || job.status.toLowerCase() === String("queued");
              // Audit LOW-11: cancellingByAgent is keyed `${channelId}:${agentId}`.
              // A single-agent row only claims "Stopping..." for its OWN agent, so
              // a sibling agent's cancel never freezes this card. Multi/unknown-
              // agent rows keep the channel-wide fallback (the key cannot say
              // which of the row's agents is cancelling).
              const stopping = job.agentIds.length === 1
                ? Boolean(cancellingByAgent[job.channelId + String(":") + job.agentIds[0]])
                : Object.keys(cancellingByAgent).some(k => k.startsWith(job.channelId + String(":")));
              // LOW-12: a run can outlive its agent. Never render the raw id
              // in a user-facing label; fall back to friendly copy (the same
              // source the agent filter haystack above uses).
              const agentsLabel = job.agentIds.length > 0
                ? job.agentIds.map(id => agentNameById[id] || job.agentNames?.[id] || 'Unknown agent').join(String(", "))
                : String("\u2014");
              const channelExists = knownChannelIds.has(job.channelId);
              const channelLabel = channelNameById[job.channelId]
                || (job.channelName ? (job.channelName.startsWith('#') ? job.channelName : '#' + job.channelName) : 'Deleted channel');
              const startedMs = Date.parse(job.firstSeenAt);
              const honestElapsedMs = stoppable && Number.isFinite(startedMs) && !reduceMotion
                ? Math.max(0, nowMs - startedMs)
                : (typeof job.elapsedMs === 'number' && Number.isFinite(job.elapsedMs) && job.elapsedMs > 0
                    ? job.elapsedMs
                    : null);
              const actionButtonClass = "w-7 h-7 rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800 disabled:opacity-40 flex items-center justify-center transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/30";
              return (
                <li key={job.runId} className="rounded-lg border border-zinc-900 bg-zinc-900/40 p-2.5">
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <span className="min-w-0 flex-1 text-[11px] font-medium text-zinc-200 truncate" title={agentsLabel}>{agentsLabel}</span>
                    {/* Status alone: the old badge rendered "resumable · resumable" by appending a redundant suffix to a status already named resumable. */}
                    <span className={'shrink-0 inline-block px-1.5 py-0.5 rounded border text-[10px] font-mono font-medium leading-tight ' + statusTone(job.status)}>{job.status}</span>
                  </div>
                  <div className="mt-1 text-[10px] text-zinc-400 truncate" title={channelLabel}>
                    {channelLabel} · {job.runtime || String("unknown")}
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-zinc-400 tnum">
                    <span>Step {job.step || String("\u2014")}</span>
                    <span>{formatElapsedMs(honestElapsedMs)}</span>
                    <span>{formatTokens(job.tokens)} tok</span>
                    <span>{formatCost(job.cost)}</span>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-1">
                    <span className="inline-flex flex-wrap items-center gap-1">
                      <button
                        onClick={() => stopRun(job.runId)}
                        disabled={!stoppable || stopping}
                        title={terminal ? String("Run already ") + job.status : resumable ? String("Parked run — use Retry to resume") : orphaned ? String("Parked run — Stop unavailable") : cancelling ? String("Run is already stopping") : waitingForWorker ? String("Waiting for a worker — Stop becomes available once the run starts.") : String("Stop this run")}
                        aria-label={String("Stop run ") + job.runId}
                        className={actionButtonClass}
                      >
                        <Square size={12} aria-hidden="true" />
                      </button>
                      <button
                        onClick={() => handleRetry(job.runId)}
                        disabled={!resumable || retryBusy !== null}
                        title={resumable ? String("Retry this run (resume from checkpoint)") : String("Only resumable runs can be retried")}
                        aria-label={String("Retry run ") + job.runId}
                        className={actionButtonClass}
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                      </button>
                      <button
                        onClick={() => { if (channelExists && job.channelId !== activeChannelId) void setActiveChannel(job.channelId); }}
                        disabled={!channelExists}
                        title={channelExists ? String("Jump to ") + channelLabel : String("Channel no longer exists")}
                        aria-label={String("Jump to channel for run ") + job.runId}
                        className={actionButtonClass}
                      >
                        <ArrowRight size={12} aria-hidden="true" />
                      </button>
                      <button
                        onClick={() => handleOpenDiff(job)}
                        title="Open this run diffs (loads artifacts, jumps to its channel)"
                        aria-label={String("Open diffs for run ") + job.runId}
                        className={actionButtonClass}
                      >
                        <FileCode2 size={12} aria-hidden="true" />
                      </button>
                      <button
                        onClick={() => handleOpenLogs(job)}
                        title="Open this run logs (the channel message stream is the log source)"
                        aria-label={String("Open logs for run ") + job.runId}
                        className={actionButtonClass}
                      >
                        <Terminal size={12} aria-hidden="true" />
                      </button>
                    </span>
                    {stopping && !terminal && (
                      <span className="text-[10px] text-zinc-500 ml-1">Stopping...</span>
                    )}
                    {retryBusy === job.runId && (
                      <span className="text-[10px] text-zinc-500 ml-1">Retrying...</span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <p className="px-4 py-2 border-t border-zinc-900 text-[10px] font-mono text-zinc-600 shrink-0 select-none">
        Stop and Retry are the only run actions — pause is not supported.
      </p>
    </>
  );
}

export default JobsView;
