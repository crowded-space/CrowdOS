// In-flight run cancellation registry (HM2), shared by the socket trigger path
// and the scheduler fire path. Keyed `${channelId}:${agentId}`. Aborting is
// user-initiated only (user:cancel event) — never on socket disconnect, so
// background work survives browser closes.
//
// CAN-1: the value is an ARRAY of runs, not a single controller — a second
// trigger for the same key does not overwrite (and strand) the first
// controller. Entries are removed when their run settles.

export interface ActiveRunEntry {
  controller: AbortController;
  startedAt: number;
  channelId?: string;
  agentId?: string;
  /** Audit HIGH-2: run row id bound by the executor once the row is known; null/undefined = not yet bound. */
  runId?: string | null;
}

export const activeRuns = new Map<string, ActiveRunEntry[]>();

const MAX_RUN_KEY_META = 2000;
const runKeyMeta = new Map<string, { channelId: string; agentId: string }>();

function splitFallbackKey(key: string): { channelId: string; agentId: string } {
  const sep = key.indexOf(":");
  if (sep < 0) return { channelId: key, agentId: "" };
  return { channelId: key.slice(0, sep), agentId: key.slice(sep + 1) };
}

export function runKey(channelId: string, agentId: string): string {
  const key = `${channelId}:${agentId}`;
  // Bounded FIFO lookup so keys containing `:` (e.g. thread:123, ws-a:agent)
  // keep exact channelId/agentId attribution without changing runKey()'s return format.
  if (runKeyMeta.has(key)) runKeyMeta.delete(key);
  else if (runKeyMeta.size >= MAX_RUN_KEY_META) {
    const oldest = runKeyMeta.keys().next().value;
    if (oldest !== undefined) runKeyMeta.delete(oldest);
  }
  runKeyMeta.set(key, { channelId, agentId });
  return key;
}

/** Raised when a trigger arrives for a channel:agent pair that is already running. */
export class DuplicateRunError extends Error {
  readonly code = 'already_running' as const;

  constructor(agentName: string) {
    super(`@${agentName} is already running in this channel — previous request still in progress.`);
    this.name = 'DuplicateRunError';
  }
}

export function beginRun(
  key: string,
  agentName: string,
  meta?: { channelId?: string; agentId?: string },
): ActiveRunEntry {
  const queue = activeRuns.get(key);
  if (queue && queue.length > 0) throw new DuplicateRunError(agentName);
  const recorded = runKeyMeta.get(key);
  const fallback = splitFallbackKey(key);
  const entry: ActiveRunEntry = {
    controller: new AbortController(),
    startedAt: Date.now(),
    channelId: meta?.channelId ?? recorded?.channelId ?? fallback.channelId,
    agentId: meta?.agentId ?? recorded?.agentId ?? fallback.agentId,
  };
  activeRuns.set(key, [...(queue ?? []), entry]);
  return entry;
}

export function endRun(key: string, entry: ActiveRunEntry): void {
  const queue = activeRuns.get(key);
  if (!queue) return;
  const next = queue.filter((e) => e !== entry);
  if (next.length > 0) activeRuns.set(key, next);
  else activeRuns.delete(key);
}

/**
 * Audit HIGH-2 (run-scoped cancel): bind a run row id onto the registry entry
 * that owns `signal`, so `user:cancel` can target ONE run by id instead of
 * every run sharing the channel. The executor calls this once the row is
 * adopted or created; until then the entry is only channel/agent-addressable.
 * Returns false when no registered entry owns the signal.
 */
export function bindRunId(signal: AbortSignal, runId: string): boolean {
  for (const entries of activeRuns.values()) {
    for (const entry of entries) {
      if (entry.controller.signal === signal) {
        entry.runId = runId;
        return true;
      }
    }
  }
  return false;
}

/**
 * Audit HIGH-2: select the registry entries a `user:cancel` payload aborts.
 * With `runId`, ONLY entries bound to that run inside `channelId` — Stop on a
 * jobs card can never kill unrelated runs in the same channel. Without
 * `runId`, the legacy semantics: every entry of the channel, narrowed to one
 * agent when `agentId` is given. File-local to the registry module (Shared is
 * exempt; deliberately not a gate export).
 */
export function cancelTargets(
  payload: { channelId?: string; agentId?: string; runId?: string },
): Array<{ key: string; entry: ActiveRunEntry }> {
  const targets: Array<{ key: string; entry: ActiveRunEntry }> = [];
  for (const [key, entries] of [...activeRuns.entries()]) {
    for (const entry of entries) {
      const fallback = splitFallbackKey(key);
      const runChannel = entry.channelId ?? fallback.channelId;
      const runAgent = entry.agentId ?? fallback.agentId;
      if (payload.channelId && runChannel !== payload.channelId) continue;
      if (!payload.runId && payload.agentId && runAgent !== payload.agentId) continue;
      if (payload.runId && entry.runId !== payload.runId) continue;
      targets.push({ key, entry });
    }
  }
  return targets;
}
