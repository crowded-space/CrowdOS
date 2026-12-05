// Single projection for the jobs slice (audit HIGH-1): BOTH the live
// `run.status_changed` socket ingestion and the reconnect gap replay in
// fetchGapAndDigest build their jobRow through this function — never a
// second run model. Pure by design (no store, socket, or clock access) so
// replay can batch rows and tests run without jsdom.
// Semantics mirror the original live ingestion: a missing/empty runId,
// channelId, or status yields null (the caller skips the write); status is
// stored raw (String(status), not lowercased — status comparisons
// downstream lowercase); agentIds union prev with the payload agent;
// runtime prefers a non-empty string runtimeType from the payload, else the
// caller's fallbackRuntime (the caller passes
// prev?.runtime ?? runRuntimeByRun[runId] ?? null), else null; firstSeenAt
// is sticky so elapsedMs stays honest wall-clock observation.
import type { jobRow } from './crowd-os-store';

export function projectJobStatusEvent(
  prev: jobRow | undefined,
  payload: {
    runId?: unknown;
    channelId?: unknown;
    agentId?: unknown;
    runtimeType?: unknown;
    status?: unknown;
  },
  fallbackRuntime: string | null,
  nowIso: string,
): jobRow | null {
  const runId = typeof payload.runId === 'string' ? payload.runId : undefined;
  const channelId = typeof payload.channelId === 'string' ? payload.channelId : undefined;
  const status = payload.status;
  if (!runId || !channelId || !status) return null;
  const nowMs = Date.parse(nowIso);
  const firstSeenAt = prev?.firstSeenAt ?? nowIso;
  const seenMs = Date.parse(firstSeenAt);
  const prevAgentIds = prev?.agentIds ?? [];
  const nextAgentIds = [...prevAgentIds];
  const agentId = typeof payload.agentId === 'string' && payload.agentId ? payload.agentId : undefined;
  if (agentId && !nextAgentIds.includes(agentId)) nextAgentIds.push(agentId);
  const runtimeType = payload.runtimeType;
  return {
    runId,
    channelId,
    agentIds: nextAgentIds,
    runtime: (typeof runtimeType === 'string' && runtimeType !== '')
      ? runtimeType
      : (fallbackRuntime ?? null),
    status: String(status),
    step: prev?.step ?? null,
    elapsedMs: Number.isFinite(seenMs) && Number.isFinite(nowMs)
      ? Math.max(0, nowMs - seenMs)
      : null,
    tokens: prev?.tokens ?? null,
    cost: prev?.cost ?? null,
    firstSeenAt,
    updatedAt: nowIso,
  };
}
