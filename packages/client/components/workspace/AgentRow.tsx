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
      className="w-full flex flex-col @[195px]:flex-row items-center gap-1.5 @[195px]:gap-2 px-2 @[195px]:px-2.5 py-2.5 min-h-[52px] bg-zinc-900/35 @[195px]:bg-transparent border border-zinc-800/40 @[195px]:border-transparent hover:bg-zinc-900/60 hover:border-zinc-800/60 rounded-xl transition-colors"
    >
      <button
        onClick={handleClick}
        aria-label={`Open profile for ${name}`}
        className="w-full @[195px]:w-auto @[195px]:flex-1 min-w-0 flex flex-col @[195px]:flex-row items-center gap-1.5 @[195px]:gap-2 text-center @[195px]:text-left cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/30 rounded-lg active:scale-[0.99]"
      >
        <div className="relative shrink-0">
          <AgentAvatar avatar={avatar} level={level} size="md" />
          <div className="absolute -bottom-0.5 -right-0.5 bg-[#0c0c0e] rounded-full p-0.5" aria-hidden="true">
            <PresenceIndicator status={status as any} size="sm" />
          </div>
        </div>
        <div className="w-full @[195px]:w-auto min-w-0 leading-snug @[195px]:flex-1">
          <div className="text-[12px] @[195px]:text-[13px] font-semibold text-zinc-100 flex items-center justify-center @[195px]:justify-start gap-1.5 min-w-0 font-sans tracking-[-0.01em]">
            <span className={`${meta.text} truncate min-w-0`} title={name}>{name}</span>
            {isOmniscient && (
              <span className="hidden @[195px]:inline shrink-0 text-[10px] font-mono text-cyan-400">· Omni</span>
            )}
          </div>
          <div className="text-[10.5px] @[195px]:text-[11px] text-zinc-500 font-sans flex items-center justify-center @[195px]:justify-start gap-1.5 min-w-0 mt-0.5 @[195px]:mt-0">
            <span className="hidden @[195px]:inline truncate">{species}</span>
            <span aria-hidden="true" className="hidden @[195px]:inline text-zinc-700">·</span>
            <span className={`tnum font-mono text-[10px] @[195px]:text-[10.5px] shrink-0 px-1.5 py-px rounded border @[195px]:px-0 @[195px]:py-0 @[195px]:border-0 @[195px]:bg-transparent ${meta.bg} ${meta.border} ${meta.text} @[195px]:text-zinc-400`}>
              L{level}
            </span>
          </div>
        </div>
      </button>
      <div className="w-full @[195px]:w-auto flex flex-col items-center @[195px]:items-end gap-1 shrink-0 pt-0.5 @[195px]:pt-0 border-t border-zinc-800/40 @[195px]:border-t-0">
        <span
          className={`tnum text-[10px] font-mono whitespace-nowrap truncate max-w-full ${hasRun ? 'text-zinc-400' : 'text-zinc-600'}`}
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
            className={'w-full @[195px]:w-auto justify-center shrink-0 inline-flex items-center gap-1 px-2 py-1 min-h-[28px] rounded-md border text-[10px] font-mono font-bold transition active:scale-[0.97] ' + stopCls}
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
