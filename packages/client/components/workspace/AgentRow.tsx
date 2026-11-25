import React, { useCallback, useEffect, useState } from 'react';
import { Square } from 'lucide-react';
import { useReducedMotion } from 'motion/react';
import AgentAvatar from '@/components/ui/AgentAvatar';
import PresenceIndicator from './ui/PresenceIndicator';

const levelStyles: Record<number, { text: string; bg: string; border: string }> = {
  0: { text: 'text-cyan-400', bg: 'bg-cyan-500/10', border: 'border-cyan-500/25' },
  1: { text: 'text-rose-400', bg: 'bg-rose-500/10', border: 'border-rose-500/25' },
  2: { text: 'text-indigo-400', bg: 'bg-indigo-500/10', border: 'border-indigo-500/25' },
  3: { text: 'text-emerald-400', bg: 'bg-emerald-500/10', border: 'border-emerald-500/25' },
};

interface Props {
  id: string;
  name: string;
  species: string;
  status: string;
  level: number;
  avatar?: string;
  isOmniscient?: boolean;
  onOpen: (id: string) => void;
  runId?: string | null;
  elapsedMs?: number | null;
  cost?: number | null;
  liveSince?: string | null;
  live?: boolean;
  stopping?: boolean;
  canStop?: boolean;
  onStop?: (runId: string) => void;
}

function formatElapsedMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return totalSeconds + 's';
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return minutes + 'm ' + (totalSeconds % 60) + 's';
  return Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm';
}

function formatCost(cost: number | null | undefined): string {
  return typeof cost === 'number' ? '$' + cost.toFixed(4) : '—';
}

function AgentRowInner({ id, name, species, status, level, avatar, isOmniscient, onOpen, runId, elapsedMs, cost, liveSince, live, stopping, canStop, onStop }: Props) {
  const meta = levelStyles[level] || { text: 'text-zinc-400', bg: 'bg-zinc-800', border: 'border-zinc-700' };
  const reduceMotion = useReducedMotion();
  const handleClick = useCallback(() => onOpen(id), [onOpen, id]);
  const handleStop = useCallback(() => {
    if (runId && onStop) onStop(runId);
  }, [runId, onStop]);
  // Live tick: elapsed counts up from the run's first-seen wall clock while
  // the run is non-terminal, static snapshot otherwise (unknown renders a
  // dash, never a zero). Frozen under prefers-reduced-motion, never a live
  // region so the 1s tick stays screen-reader silent, and never pulsing.
  const startedMs = liveSince ? Date.parse(liveSince) : NaN;
  const hasKnownStart = Number.isFinite(startedMs);
  const ticking = live === true && !reduceMotion && hasKnownStart;
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking, liveSince]);
  // LOW-8 (2026-11-18): with no honest start, a static 0 is not an
  // observation — never render "0s". A positive static snapshot, or a genuine
  // 0 from a known start frozen by a terminal row / reduced motion, stays honest.
  const staticMs = elapsedMs ?? null;
  const honestStaticMs = hasKnownStart || (typeof staticMs === 'number' && Number.isFinite(staticMs) && staticMs > 0)
    ? staticMs
    : null;
  const elapsedLabel = ticking
    ? formatElapsedMs(Math.max(0, nowMs - (startedMs as number)))
    : formatElapsedMs(honestStaticMs);
  const costLabel = formatCost(cost ?? null);
  // Audit §2.11 (minor #13): an agent with no observed run used to render a
  // bare "— · —" whose meaning only existed in a hover tooltip. Now a run
  // shows "elapsed · cost" (dashes there mean "run exists, value unknown"
  // and keep the title explanation), while no run renders explicit text.
  const hasRun = typeof runId === 'string' && runId !== '';
  const runLabel = hasRun ? `${elapsedLabel} · ${costLabel}` : 'no run yet';
  const showStop = canStop === true && typeof onStop === 'function' && typeof runId === 'string' && runId !== '';
  const stopCls = stopping
    ? 'bg-zinc-800 border-zinc-700 text-zinc-500 cursor-wait'
    : 'bg-rose-600 hover:bg-rose-500 border-rose-500/20 text-white cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/30';
  return (
    <div
      id={`agent-row-${id}`}
      className="w-full flex items-center gap-2 px-2.5 py-2.5 min-h-[52px] hover:bg-zinc-900/60 rounded-xl transition-colors border border-transparent hover:border-zinc-800/60"
    >
      <button
        onClick={handleClick}
        aria-label={`Open profile for ${name}`}
        className="flex-1 min-w-0 flex items-center gap-2 text-left cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/30 rounded-lg active:scale-[0.99]"
      >
        <div className="relative shrink-0">
          <AgentAvatar avatar={avatar} level={level} size="md" />
          <div className="absolute -bottom-0.5 -right-0.5 bg-[#0c0c0e] rounded-full p-0.5" aria-hidden="true">
            <PresenceIndicator status={status as any} size="sm" />
          </div>
        </div>
        <div className="min-w-0 leading-snug flex-1">
          <div className="text-[13px] font-semibold text-zinc-100 truncate whitespace-nowrap flex items-center gap-2 font-sans tracking-[-0.01em]">
            <span className={`${meta.text} whitespace-nowrap`}>{name}</span>
            {isOmniscient && (
              <span className="text-[10px] font-mono text-cyan-400">· Omni</span>
            )}
          </div>
          <div className="text-[11px] text-zinc-500 font-sans flex items-center gap-1.5">
            <span className="truncate">{species}</span>
            <span aria-hidden="true" className="text-zinc-700">·</span>
            <span className="tnum font-mono text-[10.5px] text-zinc-400 shrink-0">L{level}</span>
          </div>
        </div>
      </button>
      <div className="flex flex-col items-end gap-1 shrink-0">
        <span
          className={`tnum text-[10px] font-mono whitespace-nowrap ${hasRun ? 'text-zinc-400' : 'text-zinc-600'}`}
          title={hasRun ? `Run ${runId}` : 'No run observed for this agent yet'}
          aria-label={hasRun ? `Run time ${elapsedLabel}, cost ${costLabel}` : 'No run observed for this agent yet'}
        >
          {runLabel}
        </span>
        {showStop && (
          <button
            type="button"
            onClick={handleStop}
            disabled={stopping}
            aria-label={`Stop run for ${name}`}
            className={'shrink-0 inline-flex items-center gap-1 px-2 py-1 min-h-[28px] rounded-md border text-[10px] font-mono font-bold transition active:scale-[0.97] ' + stopCls}
          >
            <Square size={9} className="fill-white" aria-hidden="true" />
            {stopping ? 'Stopping...' : 'Stop'}
          </button>
        )}
      </div>
    </div>
  );
}

export const AgentRow = React.memo(AgentRowInner);
export default AgentRow;
