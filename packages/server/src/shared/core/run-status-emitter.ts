// audit MEDIUM-5: single buffered emitter for every run.status_changed.
// The STATE-005 repair mechanics used to live inside state-gate.ts, which meant
// resumeRun / orphan-sweep emitted directly (bare try/catch) and a broker hiccup
// silently dropped the transition. Moved here so all emitters share one durable
// buffer: no broker or a throwing emit keeps the latest payload per run, and a
// later flush repairs the gap. Pure mechanics — no DB, no transitions.
// Depends-on: event-broker-gate (type only for EventBroker / payload shape).
import type { BrokerEventMap, EventBroker } from "../../event-broker/event-broker-gate.js";

export type RunStatusChangedPayload = BrokerEventMap["run.status_changed"];

const PENDING_STATUS_EVENT_CAP = 500;
const pendingStatusEvents = new Map<string, { payload: RunStatusChangedPayload; channelId: string }>();

export function bufferPendingRunStatusEvent(
  runId: string,
  payload: RunStatusChangedPayload,
  channelId: string,
): void {
  if (pendingStatusEvents.size >= PENDING_STATUS_EVENT_CAP && !pendingStatusEvents.has(runId)) {
    const oldest = pendingStatusEvents.keys().next();
    if (!oldest.done) {
      console.warn(`[stateGate] pending status buffer full (${PENDING_STATUS_EVENT_CAP}); evicting oldest run ${oldest.value}`);
      pendingStatusEvents.delete(oldest.value);
    }
  }
  pendingStatusEvents.set(runId, { payload, channelId });
}

/** Re-emit buffered status changes; returns how many were delivered. */
export async function flushPendingRunStatusEvents(broker?: EventBroker | null): Promise<number> {
  const target = broker ?? (await import("../../event-broker/event-broker-gate.js")).getSharedBroker();
  if (!target) return 0;
  let flushed = 0;
  for (const [runId, pending] of [...pendingStatusEvents]) {
    try {
      target.emit("run.status_changed", pending.payload, { channelId: pending.channelId });
      pendingStatusEvents.delete(runId);
      flushed += 1;
    } catch (err) {
      // Same log intent as the original gate-side flush (state-gate.test.ts asserts it).
      console.error("[stateGate] Failed to flush buffered run.status_changed:", err);
    }
  }
  return flushed;
}

/**
 * The one emission point for run.status_changed. Ordering is byte-compatible
 * with the old state-gate leg: no broker → buffer + warn; broker → drop this
 * run's stale buffered entry, flush older gaps first, then emit; emit throw →
 * buffer. Never throws into the caller.
 */
export async function emitRunStatus(
  broker: EventBroker | null | undefined,
  payload: RunStatusChangedPayload,
  room: { channelId: string },
): Promise<void> {
  try {
    if (!broker) {
      // STATE-005: no silent drop — the payload is buffered so a later
      // flushPendingStatusEvents() repairs the gap (durable repair across hard
      // kills stays a Runs-domain sweep concern — see State.md Gaps).
      console.warn("[stateGate] run.status_changed deferred: no shared broker registered (buffered for replay)");
      bufferPendingRunStatusEvent(payload.runId, payload, room.channelId);
    } else {
      // A delivered status supersedes any stale buffered one for this run
      // (drop it before flushing so we never emit stale-then-fresh for one hop).
      pendingStatusEvents.delete(payload.runId);
      // STATE-005: repair older gaps while a live broker is in hand, then
      // deliver this change.
      if (pendingStatusEvents.size > 0) await flushPendingRunStatusEvents(broker);
      broker.emit("run.status_changed", payload, room);
    }
  } catch (err) {
    // Keep the original log text: state-gate.test.ts pins "Failed to emit".
    console.error("[stateGate] Failed to emit run.status_changed:", err);
    bufferPendingRunStatusEvent(payload.runId, payload, room.channelId);
  }
}

export function resetPendingStatusEventsForTests(): void {
  pendingStatusEvents.clear();
}
