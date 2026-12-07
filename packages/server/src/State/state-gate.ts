// ─── State Gate (CrowdOS §28 event→reducer→state) ─────────────────────
// Emission point for run transitions routed through the gate
// (validate via state machine → persist → emit). Approval wait and decide paths
// (ToolExecutor, sweeper, REST, socket) funnel here so run.status_changed
// always emits; research-runtime child hops stay direct until consolidated (STATE-002).
// Depends-on: runs-gate, messages/message-gate, event-broker-gate (gates only)
import { runsGate } from "../Runs/runs-gate.js";
import { messageGate } from "../Messages/message-gate.js";
import type { RunStatus } from "../Runs/runs-gate.js";
import type { AppendMessageInput, AppendMessageOpts } from "../Messages/message-gate.js";
import type { EventBroker } from "../EventBroker/event-broker-gate.js";
import {
  emitRunStatus,
  flushPendingRunStatusEvents,
  resetPendingStatusEventsForTests as resetRunStatusEmitterForTests,
  type RunStatusChangedPayload,
} from "../shared/core/run-status-emitter.js";

type StatusChangedPayload = RunStatusChangedPayload;

export interface RunTransitionInput {
  runId: string;
  to: RunStatus;
  reason?: string | null;
  errorCode?: string | null;
  broker?: EventBroker | null;
  /** XD-002: thread the owning workspace so split-DB runs transition on their own handle. */
  workspaceId?: string | null;
  /** §25/§34: runtime that would have been selected before rollback flag fell back to agentic. */
  rolledBackFrom?: string;
}

export async function applyRunTransition(input: RunTransitionInput) {
  const outcome = await runsGate.transition(
    input.runId,
    input.to,
    input.reason ?? null,
    input.errorCode,
    input.workspaceId ?? null
  );
  if (!outcome || !outcome.changed) return outcome;
  const payload: StatusChangedPayload = {
    runId: outcome.row.id,
    agentId: outcome.row.agentId,
    channelId: outcome.row.channelId,
    workspaceId: outcome.row.workspaceId,
    runtimeType: outcome.row.runtimeType,
    status: outcome.to,
    from: outcome.from,
    reason: outcome.reason,
    errorCode: outcome.row.errorCode,
    ...(input.rolledBackFrom ? { rolledBackFrom: input.rolledBackFrom } : {}),
  };
  const room = { channelId: outcome.row.channelId };
  // Single emission point for executor-driven transitions. The shared emitter
  // (audit MEDIUM-5) owns the STATE-005 buffer, so a broker hiccup can never
  // drop this transition. A broker-resolution failure degrades to "no broker",
  // which the emitter buffers rather than throwing into execution.
  let broker: EventBroker | null | undefined = input.broker;
  if (!broker) {
    try {
      broker = (await import("../EventBroker/event-broker-gate.js")).getSharedBroker();
    } catch {
      broker = null;
    }
  }
  await emitRunStatus(broker, payload, room);
  return outcome;
}

// -- STATE-005 repair leg: thin delegates --------------------------------
// Buffer mechanics live in shared/core/run-status-emitter.ts (audit MEDIUM-5)
// so resumeRun / orphan-sweep and the gate share one repair queue. These
// wrappers keep the public gate surface byte-compatible.
export async function flushPendingStatusEvents(broker?: EventBroker | null): Promise<number> {
  return flushPendingRunStatusEvents(broker);
}

export function resetPendingStatusEventsForTests(): void {
  resetRunStatusEmitterForTests();
}

export async function applyMessage(input: AppendMessageInput, opts: AppendMessageOpts = {}) {
  // messageGate.append already commits + emits atomically; the gate exists so
  // event→state has one entry point per entity type.
  return messageGate.append(input, opts);
}

export const stateGate = {
  applyRunTransition,
  applyMessage,
  flushPendingStatusEvents,
};
