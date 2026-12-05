// audit MEDIUM-5 regression guard: resumeRun used to emit run.status_changed
// through a bare try/catch + warn-on-null-broker, so a throwing or missing
// broker dropped the transition forever. The event must go through the shared
// buffered emitter, which keeps it for a later flush.
// Hermetic: the runs repository is faked; no DB, no sockets.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  row: {
    id: "run-resume-1",
    agentId: "ag-1",
    channelId: "ch-1",
    workspaceId: "ws-1",
    runtimeType: "agentic",
    status: "queued",
    errorCode: null,
    checkpoint: null,
  },
  delivered: [] as Array<{ type: string; payload: Record<string, unknown>; channelId?: string }>,
  throwOnEmit: true,
}));

vi.mock("../EventBroker/event-broker-gate.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const broker = {
    emit: (type: string, payload: Record<string, unknown>, opts?: { channelId?: string }) => {
      if (h.throwOnEmit) throw new Error("broker down");
      h.delivered.push({ type, payload, channelId: opts?.channelId });
    },
  };
  return { ...actual, getSharedBroker: () => broker };
});

vi.mock("./runs-repository.js", () => {
  const noop = async () => null;
  return {
    createRun: noop,
    completeRun: noop,
    failRun: noop,
    cancelRun: noop,
    touchCheckpoint: noop,
    touchRunHeartbeat: noop,
    applyTransition: async (runId: string, to: string, opts?: { reason?: string | null }) => ({
      row: { ...h.row, id: runId, status: to },
      from: "resumable",
      to,
      changed: true,
      reason: opts?.reason ?? null,
    }),
    getRunById: async (runId: string) => ({ ...h.row, id: runId, status: "resumable" }),
    getRunsMetaByIds: async () => [],
    addCompensation: noop,
    listCompensations: async () => [],
    getCompensation: noop,
    deleteCompensation: noop,
    deleteRunCompensation: noop,
    buildCompensationInverse: noop,
    listRunsByStatus: async () => [],
    listRecentRuns: async () => ({ runs: [], durable: false }),
  };
});

import { resumeRun } from "./runs-service.js";
// Public surface of the repair leg; still a thin delegate after the extraction.
import { flushPendingStatusEvents, resetPendingStatusEventsForTests } from "../State/state-gate.js";

beforeEach(() => {
  h.delivered.length = 0;
  h.throwOnEmit = true;
  resetPendingStatusEventsForTests();
});

describe("MEDIUM-5: resumeRun status emit is buffered, not silently dropped", () => {
  it("buffers the resume transition when the broker throws, then delivers it on a later flush", async () => {
    const res = await resumeRun(h.row.id);
    expect(res?.run.status).toBe("queued");

    // The throwing broker swallowed the event at HEAD; nothing was buffered.
    const goodBroker = {
      emit: (type: string, payload: Record<string, unknown>, opts?: { channelId?: string }) => {
        h.delivered.push({ type, payload, channelId: opts?.channelId });
      },
    } as never;
    expect(await flushPendingStatusEvents(goodBroker)).toBe(1);
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0].type).toBe("run.status_changed");
    expect(h.delivered[0].payload).toEqual({
      runId: h.row.id,
      agentId: h.row.agentId,
      channelId: h.row.channelId,
      workspaceId: h.row.workspaceId,
      runtimeType: h.row.runtimeType,
      status: "queued",
      from: "resumable",
      reason: "resume_requested",
      errorCode: null,
    });
    expect(h.delivered[0].channelId).toBe(h.row.channelId);
    expect(await flushPendingStatusEvents(goodBroker)).toBe(0);
  });
});
