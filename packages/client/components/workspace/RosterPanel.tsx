import React, { useCallback, useMemo } from 'react';
import { useCrowdOSStore } from '@/stores/crowd-os-store';
import { useShallow } from 'zustand/react/shallow';
import { CrowSigil } from '@/components/ui/CrowSigil';
import AgentRow from './AgentRow';
import { isStoppableRunStatus } from './run-stoppability';
import { isAgentStopping } from './roster-stoppability';

// Terminal run states mirror JobsView/RunHeader (server run-state-machine).
// Terminal rows render a static snapshot and hide Stop; non-terminal rows
// tick elapsed, and Stop shows only for live stoppable states (parked
// resumable/orphaned rows have no controller behind the user:cancel
// transport). No pauseRun exists: routes/runs.ts exposes only
// resume/compensations/get.
const TERMINAL_ROSTER_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled']);

// Roster excludes the Owl/librarian heartbeat indexing service: it is not
// conversational (UX_GUIDELINE.md S1/S13) so it never appears as a chat
// target. No owl-species rows exist client-side today; this filter keeps
// that invariant if one ever arrives (exclusion reported in docs).
function isServiceAgentRow(ag: { species?: string; name?: string }): boolean {
  const species = String(ag.species ?? '').toLowerCase();
  const name = String(ag.name ?? '').toLowerCase();
  return species === 'owl' || species === 'librarian' || name === 'owl' || name === 'librarian';
}

/**
 * Operations roster: agent identity rows grouped by authority tier with
 * presence-site run lookup. Reads the SAME store projections as the desktop
 * right panel (agents, jobsByRun, cancellingByAgent) — no second roster or
 * run model; both RightSidebar (xl+) and OperationsSheet (below xl) mount
 * it, so the panel is reachable at every viewport width (UI audit §2.16,
 * 2026-10-22). Returns a fragment: the host owns the panel container
 * (w-[260px] column in the right sidebar, full-width column in the sheet).
 */
export function RosterPanel(): React.JSX.Element {
  const { agents, openAgentProfileModal, jobsByRun, stopRun, cancellingByAgent } = useCrowdOSStore(useShallow(s => ({
    agents: s.agents,
    openAgentProfileModal: s.openAgentProfileModal,
    jobsByRun: s.jobsByRun,
    stopRun: s.stopRun,
    cancellingByAgent: s.cancellingByAgent,
  })));

  // Filter agents into corporate tiers (service rows excluded via helper).
  const visibleAgents = useMemo(() => agents.filter(ag => !isServiceAgentRow(ag)), [agents]);
  const tierL0 = visibleAgents.filter(ag => ag.level === 0);
  const tierL1 = visibleAgents.filter(ag => ag.level === 1);
  const tierL2 = visibleAgents.filter(ag => ag.level === 2);
  const tierL3 = visibleAgents.filter(ag => ag.level === 3);

  // Group level tags — hoisted to AgentRow component (memoized)
  const handleOpenAgent = useCallback((id: string) => openAgentProfileModal(id), [openAgentProfileModal]);
  const handleStopRun = useCallback((runId: string) => stopRun(runId), [stopRun]);

  // Presence-site run lookup: latest non-terminal job naming this agent wins,
  // else the latest job of any status (static snapshot, Stop hidden). Reads
  // the SAME jobsByRun projection JobsView/RunHeader use (run.status_changed),
  // never a second run model; elapsed is honest wall-clock observation and
  // cost renders a dash until a real source provides it (job.cost is null
  // today). Owl/librarian species are roster-filtered, never chat targets.
  const presenceByAgent = useMemo(() => {
    const jobs = Object.values(jobsByRun ?? {}).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    const byAgent = new Map<string, { runId: string; elapsedMs: number | null; cost: number | null; liveSince: string | null; live: boolean; stopping: boolean; canStop: boolean }>();
    for (const job of jobs) {
      const terminal = TERMINAL_ROSTER_RUN_STATUSES.has(String(job.status).toLowerCase());
      for (const agentId of job.agentIds) {
        // Audit LOW-11: scope "Stopping..." to this agent's own key (or the
        // channel wildcard); a sibling's cancel in the same channel must not
        // freeze this row. The channel-wide header Stop is intentionally different.
        const stopping = isAgentStopping(cancellingByAgent ?? {}, job.channelId, agentId);
        const prev = byAgent.get(agentId);
        // Jobs sorted newest-first: first live job wins; a terminal job only
        // fills the slot when no live job named this agent.
        if (!prev) {
          byAgent.set(agentId, {
            runId: job.runId,
            elapsedMs: job.elapsedMs ?? null,
            cost: job.cost ?? null,
            liveSince: job.firstSeenAt ?? null,
            live: !terminal,
            stopping,
            canStop: isStoppableRunStatus(job.status),
          });
        } else if (!prev.live && !terminal) {
          byAgent.set(agentId, {
            runId: job.runId,
            elapsedMs: job.elapsedMs ?? null,
            cost: job.cost ?? null,
            liveSince: job.firstSeenAt ?? null,
            live: true,
            stopping,
            canStop: isStoppableRunStatus(job.status),
          });
        }
      }
    }
    return byAgent;
  }, [jobsByRun, cancellingByAgent]);

  const renderTier = (
    tierAgents: typeof tierL0,
    label: string,
    shortLabel: string,
    dotClass: string,
    countClass: string,
    id?: string,
  ) => (
    <div className="space-y-2" id={id}>
      <h3 className="text-[12px] font-medium text-zinc-400 px-1 flex items-center gap-1.5 @[195px]:gap-2 min-w-0">
        <span className={`${dotClass} shrink-0`} aria-hidden="true" />
        <span className="truncate @[195px]:hidden" title={label}>{shortLabel}</span>
        <span className="truncate hidden @[195px]:inline">{label}</span>
        <span className={`tnum ml-auto shrink-0 text-[11px] font-mono ${countClass}`}>{tierAgents.length}</span>
      </h3>
      <div className="space-y-1">
        {tierAgents.map(ag => {
          const presence = presenceByAgent.get(ag.id);
          return (
            <AgentRow
              key={ag.id}
              {...ag}
              onOpen={handleOpenAgent}
              runId={presence?.runId ?? null}
              elapsedMs={presence?.elapsedMs ?? null}
              cost={presence?.cost ?? null}
              liveSince={presence?.liveSince ?? null}
              live={presence?.live ?? false}
              stopping={presence?.stopping ?? false}
              canStop={presence?.canStop ?? false}
              onStop={handleStopRun}
            />
          );
        })}
      </div>
    </div>
  );

  return (
    <>
      <div className="px-2.5 @[195px]:px-4 py-3 @[195px]:py-3.5 border-b border-zinc-900 flex items-center justify-between gap-2 shrink-0 select-none">
        <h2 id="roster-heading" className="min-w-0 text-[13px] font-medium text-zinc-200 flex items-center gap-2 @[195px]:gap-2.5">
          <span className="w-7 h-7 rounded-lg bg-zinc-950 border border-zinc-800 flex items-center justify-center shrink-0" aria-hidden="true">
            <CrowSigil size={18} tone="auto" detail="compact" />
          </span>
          <span className="truncate @[195px]:hidden">Roster</span>
          <span className="truncate hidden @[195px]:inline">Operations roster</span>
        </h2>
        <span className="tnum shrink-0 text-[11px] font-mono text-zinc-400">{visibleAgents.length}</span>
      </div>

      <div className="flex-1 overflow-y-auto px-2 @[195px]:px-3 py-3 @[195px]:py-4 space-y-4 @[195px]:space-y-6 scrollbar-thin overscroll-contain">
        {tierL0.length > 0 && renderTier(tierL0, 'L0 · Surveillance', 'L0', 'w-1.5 h-1.5 rounded-sm bg-cyan-400', 'text-cyan-400')}
        {tierL1.length > 0 && renderTier(tierL1, 'L1 · Executive', 'L1', 'w-1.5 h-1.5 rounded-sm bg-rose-400', 'text-rose-400', 'roster-tier-l1')}
        {tierL2.length > 0 && renderTier(tierL2, 'L2 · Coordinators', 'L2', 'w-1.5 h-1.5 rounded-sm bg-indigo-400', 'text-indigo-400')}
        {tierL3.length > 0 && renderTier(tierL3, 'L3 · Workers', 'L3', 'w-1.5 h-1.5 rounded-sm bg-emerald-400', 'text-emerald-400')}

        {visibleAgents.length === 0 && (
          <div className="text-center py-12 px-4">
            <div className="w-12 h-12 rounded-xl bg-zinc-950 border border-zinc-800 flex items-center justify-center mx-auto mb-3" aria-hidden="true">
              <CrowSigil size={28} tone="auto" detail="full" />
            </div>
            <p className="text-sm font-medium text-zinc-300">No agents yet</p>
            <p className="text-xs text-zinc-500 mt-1">Spawn your first agent in Settings → Agents Board.</p>
          </div>
        )}
      </div>
    </>
  );
}

export default RosterPanel;
