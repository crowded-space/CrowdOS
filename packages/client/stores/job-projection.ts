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
  prev: jobRow | undefined = undefined,
  payload: {
    runId?: unknown;
    channelId?: unknown;
    agentId?: unknown;
    workspaceId?: unknown;
    agentName?: unknown;
    channelName?: unknown;
    runtimeType?: unknown;
    rolledBackFrom?: unknown;
    status?: unknown;
    tokens?: unknown;
    promptTokens?: unknown;
    cost?: unknown;
    contextPct?: unknown;
    usage?: {
      totalTokens?: unknown;
      promptTokens?: unknown;
      completionTokens?: unknown;
      costUsd?: unknown;
      cost?: unknown;
    } | null;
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
  const nextWorkspaceId =
    typeof payload.workspaceId === 'string' && payload.workspaceId.trim() !== ''
      ? payload.workspaceId.trim()
      : (prev?.workspaceId ?? undefined);
  const agentName =
    typeof payload.agentName === 'string' && payload.agentName.trim() !== ''
      ? payload.agentName.trim()
      : undefined;
  const nextAgentNames = prev?.agentNames ? { ...prev.agentNames } : undefined;
  let resolvedAgentNames = nextAgentNames;
  if (agentId && agentName) {
    resolvedAgentNames = { ...(resolvedAgentNames ?? {}), [agentId]: agentName };
  }
  const nextChannelName =
    typeof payload.channelName === 'string' && payload.channelName.trim() !== ''
      ? payload.channelName.trim()
      : (prev?.channelName ?? undefined);
  const rawTokens =
    typeof payload.tokens === 'number' && Number.isFinite(payload.tokens)
      ? payload.tokens
      : typeof payload.usage?.totalTokens === 'number' && Number.isFinite(payload.usage.totalTokens)
        ? payload.usage.totalTokens
        : prev?.tokens ?? null;
  const rawPromptTokens =
    typeof payload.promptTokens === 'number' && Number.isFinite(payload.promptTokens)
      ? payload.promptTokens
      : typeof payload.usage?.promptTokens === 'number' && Number.isFinite(payload.usage.promptTokens)
        ? payload.usage.promptTokens
        : prev?.promptTokens ?? null;
  const rawCost =
    typeof payload.cost === 'number' && Number.isFinite(payload.cost)
      ? payload.cost
      : typeof payload.usage?.costUsd === 'number' && Number.isFinite(payload.usage.costUsd)
        ? payload.usage.costUsd
        : typeof payload.usage?.cost === 'number' && Number.isFinite(payload.usage.cost)
          ? payload.usage.cost
          : prev?.cost ?? null;
  const rawContextPct =
    typeof payload.contextPct === 'number' && Number.isFinite(payload.contextPct)
      ? Math.max(0, Math.min(100, Math.round(payload.contextPct)))
      : prev?.contextPct ?? null;
  const rolledBackFrom =
    typeof payload.rolledBackFrom === 'string' && payload.rolledBackFrom.trim() !== ''
      ? payload.rolledBackFrom.trim()
      : (prev?.rolledBackFrom ?? null);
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
    tokens: rawTokens,
    cost: rawCost,
    ...(rawPromptTokens !== null ? { promptTokens: rawPromptTokens } : {}),
    ...(rawContextPct !== null ? { contextPct: rawContextPct } : {}),
    ...(rolledBackFrom ? { rolledBackFrom } : {}),
    firstSeenAt,
    updatedAt: nowIso,
    ...(nextWorkspaceId ? { workspaceId: nextWorkspaceId } : {}),
    ...(resolvedAgentNames && Object.keys(resolvedAgentNames).length > 0 ? { agentNames: resolvedAgentNames } : {}),
    ...(nextChannelName ? { channelName: nextChannelName } : {}),
  };
}

export function projectServerRunRow(
  run: {
    id: string;
    agentId: string;
    channelId: string;
    workspaceId?: string | null;
    runtimeType: string;
    status: string;
    createdAt: string;
    updatedAt: string;
  },
  prev: jobRow | undefined = undefined,
  hints: {
    workspaceId?: string | null;
    agentName?: string | null;
    channelName?: string | null;
    nowIso?: string;
  } = {},
): jobRow {
  const nowIso = hints.nowIso ?? new Date().toISOString();
  const createdMs = Date.parse(run.createdAt);
  const firstSeenAt = Number.isFinite(createdMs) ? run.createdAt : (prev?.firstSeenAt ?? nowIso);
  const updatedMs = Date.parse(run.updatedAt);
  const updatedAt = Number.isFinite(updatedMs) ? run.updatedAt : nowIso;
  const seenMs = Date.parse(firstSeenAt);
  const endMs = Date.parse(updatedAt);
  const diff = Number.isFinite(seenMs) && Number.isFinite(endMs) ? endMs - seenMs : NaN;
  const elapsedMs = Number.isFinite(diff) && diff > 0 ? diff : null;

  const agentIds = [...(prev?.agentIds ?? [])];
  if (run.agentId && !agentIds.includes(run.agentId)) agentIds.push(run.agentId);

  const wsId =
    (typeof run.workspaceId === 'string' && run.workspaceId.trim() !== '' ? run.workspaceId.trim() : undefined)
    ?? (typeof hints.workspaceId === 'string' && hints.workspaceId.trim() !== '' ? hints.workspaceId.trim() : undefined)
    ?? (prev?.workspaceId ?? undefined);

  const agentNames = prev?.agentNames ? { ...prev.agentNames } : {};
  if (run.agentId && typeof hints.agentName === 'string' && hints.agentName.trim() !== '') {
    agentNames[run.agentId] = hints.agentName.trim();
  }

  const channelName =
    (typeof hints.channelName === 'string' && hints.channelName.trim() !== '' ? hints.channelName.trim() : undefined)
    ?? (prev?.channelName ?? undefined);

  const runtime =
    (typeof run.runtimeType === 'string' && run.runtimeType.trim() !== '' ? run.runtimeType : null)
    ?? prev?.runtime
    ?? null;

  return {
    runId: run.id,
    channelId: run.channelId,
    agentIds,
    runtime,
    status: String(run.status),
    step: prev?.step ?? null,
    elapsedMs,
    tokens: prev?.tokens ?? null,
    cost: prev?.cost ?? null,
    firstSeenAt,
    updatedAt,
    ...(wsId ? { workspaceId: wsId } : {}),
    ...(Object.keys(agentNames).length > 0 ? { agentNames } : {}),
    ...(channelName ? { channelName } : {}),
  };
}
