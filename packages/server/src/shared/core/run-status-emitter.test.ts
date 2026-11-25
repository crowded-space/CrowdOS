// audit MEDIUM-5: the shared buffered emitter is the single run.status_changed
// emission point. Pins the STATE-005 semantics extracted out of state-gate.ts
// (no broker → buffer, live broker → flush older gaps then emit, throw → buffer).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventBroker } from "../../event-broker/event-broker-gate.js";
import {
  bufferPendingRunStatusEvent,
  emitRunStatus,
  flushPendingRunStatusEvents,
  resetPendingStatusEventsForTests,
  type RunStatusChangedPayload,
} from "./run-status-emitter.js";

function payload(runId: string, status: RunStatusChangedPayload["status"]): RunStatusChangedPayload {
  return {
    runId,
    agentId: "ag-1",
    channelId: "ch-1",
    workspaceId: "ws-1",
    runtimeType: "agentic",
    status,
    from: "running",
    reason: null,
    errorCode: null,
  };
}

function capture(broker: EventBroker): Array<{ type: string; payload: unknown; channelId?: string }> {
  const seen: Array<{ type: string; payload: unknown; channelId?: string }> = [];
  broker.onAny((event) => {
    if (event.type !== "run.status_changed") return;
    seen.push({ type: event.type, payload: event.payload, channelId: event.channelId });
  });
  return seen;
}

beforeEach(() => {
  resetPendingStatusEventsForTests();
  vi.restoreAllMocks();
});

describe("MEDIUM-5: shared run.status_changed buffer", () => {
  it("buffers with no broker and lets a later flush deliver and drain", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await emitRunStatus(null, payload("r1", "failed"), { channelId: "ch-1" });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no shared broker registered"));

    const broker = new EventBroker();
    const seen = capture(broker);
    expect(seen).toHaveLength(0); // buffered, not delivered
    expect(await flushPendingRunStatusEvents(broker)).toBe(1);
    expect(seen).toEqual([
      { type: "run.status_changed", payload: payload("r1", "failed"), channelId: "ch-1" },
    ]);
    expect(await flushPendingRunStatusEvents(broker)).toBe(0); // drained
  });

  it("keeps only the latest payload per runId", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await emitRunStatus(undefined, payload("r1", "running"), { channelId: "ch-1" });
    await emitRunStatus(undefined, payload("r1", "failed"), { channelId: "ch-1" });
    const broker = new EventBroker();
    const seen = capture(broker);
    expect(await flushPendingRunStatusEvents(broker)).toBe(1);
    expect(seen.map((e) => (e.payload as RunStatusChangedPayload).status)).toEqual(["failed"]);
  });

  it("buffers when emit throws, then delivers on a later flush", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await emitRunStatus(
      { emit: () => { throw new Error("broker down"); } } as unknown as EventBroker,
      payload("r1", "running"),
      { channelId: "ch-1" },
    );
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Failed to emit"), expect.any(Error));
    const broker = new EventBroker();
    const seen = capture(broker);
    expect(await flushPendingRunStatusEvents(broker)).toBe(1);
    expect(seen).toEqual([
      { type: "run.status_changed", payload: payload("r1", "running"), channelId: "ch-1" },
    ]);
  });

  it("a delivered event supersedes the buffered one — no stale-then-fresh double emit", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await emitRunStatus(null, payload("r1", "running"), { channelId: "ch-1" });
    await emitRunStatus(null, payload("r2", "running"), { channelId: "ch-1" });

    const broker = new EventBroker();
    const seen = capture(broker);
    // r1's stale entry is dropped; r2's older gap is flushed first; fresh r1 last.
    await emitRunStatus(broker, payload("r1", "failed"), { channelId: "ch-1" });
    expect(seen.map((e) => {
      const p = e.payload as RunStatusChangedPayload;
      return `${p.runId}:${p.status}`;
    })).toEqual(["r2:running", "r1:failed"]);
    expect(await flushPendingRunStatusEvents(broker)).toBe(0);
  });

  it("caps the buffer at 500, evicting the oldest run", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 500; i++) bufferPendingRunStatusEvent(`old-${i}`, payload(`old-${i}`, "running"), "ch-1");
    bufferPendingRunStatusEvent("fresh", payload("fresh", "failed"), "ch-1");
    const broker = new EventBroker();
    const seen = capture(broker);
    expect(await flushPendingRunStatusEvents(broker)).toBe(500);
    expect(seen[0].payload).toEqual(payload("old-1", "running")); // old-0 evicted
    expect(seen[499].payload).toEqual(payload("fresh", "failed"));
  });
});
