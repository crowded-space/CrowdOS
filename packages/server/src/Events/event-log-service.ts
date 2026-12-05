// Event Log service (§29 local event log + /api/events/recent).
// Best-effort per-workspace append hook and ascending-seq tail reader.

import type { BrokerEvent } from "../EventBroker/event-broker-gate.js";
import { appendNextEvent, listEventTail } from "./event-local-store.js";
import {
  resolveEventAgentId,
  resolveEventChannelId,
  resolveEventWorkspaceId,
  shouldLogEvent,
} from "./event-classification.js";
import { findWorkspaceIdForChannelLog, resolveWorkspaceIdForChannel } from "../shared/core/local-file.js";
import type { EventLogRecord, ListRecentEventsOptions, RecentEventsResult } from "./event-log-types.js";

/** Process-lifetime counters so dropped/failed appends are observable, not silent. */
export const eventLogStats = {
  appended: 0,
  skipped: 0,
  failed: 0,
};

/** Test-only: zero the counters. */
export function resetEventLogStatsForTests(): void {
  eventLogStats.appended = 0;
  eventLogStats.skipped = 0;
  eventLogStats.failed = 0;
}

// Owning-workspace memo for channels whose events never carry a workspaceId.
// §30: workspaceId is immutable after channel create, so a bounded memo is safe.
const channelWorkspaceMemo = new Map<string, string | null>();

/**
 * EVT-04: drop a channel's memoized workspace (rename/restore/migration
 * changed its owner). Exported for channel-mutation paths.
 */
export function invalidateChannelWorkspace(channelId: string): void {
  channelWorkspaceMemo.delete(channelId);
}

async function workspaceOfChannel(channelId: string): Promise<string | null> {
  const hit = channelWorkspaceMemo.get(channelId);
  // ponytail: never pin null — first-event race would split the log across scopes
  if (hit !== undefined && hit !== null) return hit;
  // Row first (authoritative while the channel exists), then the log file
  // itself (still resolves for an orphaned log or a row-less channel).
  const ws =
    (await resolveWorkspaceIdForChannel(channelId).catch(() => null)) ??
    (await findWorkspaceIdForChannelLog("events", channelId).catch(() => null));
  if (channelWorkspaceMemo.size > 5000) channelWorkspaceMemo.clear();
  if (ws !== null) channelWorkspaceMemo.set(channelId, ws);
  return ws;
}

/** Append one broker event to its channel log (returns record or null; never throws). */
export async function recordBrokerEvent(
  event: Pick<BrokerEvent, "eventId" | "type" | "channelId" | "payload" | "timestamp">,
): Promise<EventLogRecord | null> {
  if (!shouldLogEvent(event)) {
    eventLogStats.skipped += 1;
    return null;
  }
  const channelId = resolveEventChannelId(event)!;
  const timestamp = event.timestamp instanceof Date ? event.timestamp : new Date();
  try {
    // XD-013: channel row is authoritative for write scope. The payload
    // workspaceId is demoted to fallback — trusting it first misrouted
    // cross-workspace events into the wrong log.
    const workspaceId = (await workspaceOfChannel(channelId)) ?? resolveEventWorkspaceId(event.payload);
    const record = await appendNextEvent(
      channelId,
      (seq) => ({
        seq,
        eventId: event.eventId,
        type: event.type,
        payload: event.payload,
        createdAt: timestamp.toISOString(),
        ts: timestamp.getTime(),
        channelId,
        workspaceId,
        agentId: resolveEventAgentId(event.payload),
      }),
      workspaceId,
    );
    eventLogStats.appended += 1;
    return record;
  } catch (err) {
    eventLogStats.failed += 1;
    // Never throws on the emit path: local log lag is a warning, not a failure.
    console.warn(
      "[event-log] failed to append " + event.type + " for channel " + channelId + ": " +
        (err instanceof Error ? err.message : String(err)),
    );
    return null;
  }
}

/** Fire-and-forget wrapper for the synchronous broker onAny hook. */
export function recordBrokerEventDetached(
  event: Pick<BrokerEvent, "eventId" | "type" | "channelId" | "payload" | "timestamp">,
): void {
  void recordBrokerEvent(event);
}

/** Read ascending event tail for a channel (empty log returns events: [], lastSeq: 0). */
export async function listRecentEvents(
  channelId: string,
  opts: ListRecentEventsOptions = {},
  workspaceId?: string | null,
): Promise<RecentEventsResult> {
  const scope = workspaceId ?? (await workspaceOfChannel(channelId));
  return listEventTail(channelId, opts, scope);
}
