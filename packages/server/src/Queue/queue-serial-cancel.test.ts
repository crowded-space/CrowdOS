import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

vi.hoisted(() => {
  process.env.__SOCKET_FAKE_DB__ = "1";
});

class FakeRedisPubSubBus {
  private readonly ee = new EventEmitter();
  readonly subscribedChannels = new Set<string>();
  unsubscribeCalls = 0;

  createPublisher() {
    return {
      publish: async (channel: string, message: string) => {
        if (this.subscribedChannels.has(channel)) {
          this.ee.emit("message", channel, message);
        }
        return 1;
      },
    };
  }

  createSubscriber() {
    return {
      subscribe: async (channel: string) => {
        this.subscribedChannels.add(channel);
        return 1;
      },
      unsubscribe: async (channel: string) => {
        this.unsubscribeCalls += 1;
        this.subscribedChannels.delete(channel);
        return 1;
      },
      on: (event: string, listener: (...args: any[]) => void) => {
        this.ee.on(event, listener);
      },
      off: (event: string, listener: (...args: any[]) => void) => {
        this.ee.off(event, listener);
      },
      removeListener: (event: string, listener: (...args: any[]) => void) => {
        this.ee.removeListener(event, listener);
      },
    };
  }
}

function makeFakeJob(data: Record<string, unknown>) {
  return {
    data,
    token: "lock-token",
    updateProgress: vi.fn(async () => ({})),
    extendLock: vi.fn(async () => {}),
  };
}

describe("Stage 6A · Queue cross-process cancel, worker event bridge & §10 serial multi-mention", () => {
  beforeEach(() => {
    process.env.__SOCKET_FAKE_DB__ = "1";
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("aborts in-flight worker run via Redis pub/sub cancel channel and skips chaining remainingTargets", { timeout: 20_000 }, async () => {
    vi.resetModules();
    const databaseModule = await import("../shared/config/database.js");
    const brokerModule = await import("../EventBroker/event-broker-gate.js");
    const runtimeModule = await import("../Runtime/runtime-gate.js");
    const stateModule = await import("../State/state-gate.js");
    const workerModule = await import("./run-worker.js");
    const { queueGate } = await import("./queue-gate.js");

    const socketTestDb = (databaseModule as any).__socketTestDb;
    socketTestDb.reset();
    socketTestDb.store.agents.push(
      { id: "agent-a", name: "Alice", title: "A", authorityLevel: 1, status: "idle", isTemplate: false, workspaceId: "ws-1" },
      { id: "agent-b", name: "Bob", title: "B", authorityLevel: 1, status: "idle", isTemplate: false, workspaceId: "ws-1" },
    );

    const broker = new brokerModule.EventBroker();
    brokerModule.setSharedBroker(broker);

    const bus = new FakeRedisPubSubBus();
    const enqueuedNext: unknown[] = [];
    const cancelledTransitions: Array<{ runId: string; to: string }> = [];
    vi.spyOn(stateModule.stateGate, "applyRunTransition").mockImplementation(async (input: any) => {
      cancelledTransitions.push({ runId: input.runId, to: input.to });
      return { ok: true, row: null } as any;
    });

    let capturedSignal: AbortSignal | undefined;
    let releaseRun!: () => void;
    const runStarted = new Promise<void>((resolve) => {
      vi.spyOn(runtimeModule.runtimeGate, "execute").mockImplementation(async (req: any) => {
        capturedSignal = req.abortSignal;
        resolve();
        await new Promise<void>((done) => {
          releaseRun = done;
          req.abortSignal?.addEventListener("abort", () => done(), { once: true });
        });
        return { status: "cancelled" } as any;
      });
    });

    const job = makeFakeJob({
      runId: "run-a",
      channelId: "ch-1",
      agentId: "agent-a",
      messageId: "msg-1",
      userInput: "@Alice @Bob hello",
      workspaceId: "ws-1",
      remainingTargets: [{ agentId: "agent-b", runId: "run-b" }],
    });

    const jobPromise = workerModule.processRunJob(job as any, {
      cancelSubscriberFactory: () => bus.createSubscriber(),
      enqueueNext: async (next) => {
        enqueuedNext.push(next);
        return null;
      },
    });

    await runStarted;
    expect(capturedSignal?.aborted).toBe(false);

    const published = await queueGate.publishRunCancel("run-a", "operator stop", bus.createPublisher());
    expect(published).toBe(true);

    const result: any = await jobPromise;
    releaseRun?.();

    expect(capturedSignal?.aborted).toBe(true);
    expect(result.status).toBe("cancelled");
    expect(enqueuedNext).toHaveLength(0);
    expect(cancelledTransitions).toEqual([
      { runId: "run-b", to: "cancelling" },
      { runId: "run-b", to: "cancelled" },
    ]);
    expect(bus.unsubscribeCalls).toBe(1);
  });

  it("chains remainingTargets strictly after prior target finishes in queue worker (§10)", async () => {
    vi.resetModules();
    const databaseModule = await import("../shared/config/database.js");
    const brokerModule = await import("../EventBroker/event-broker-gate.js");
    const runtimeModule = await import("../Runtime/runtime-gate.js");
    const workerModule = await import("./run-worker.js");

    const socketTestDb = (databaseModule as any).__socketTestDb;
    socketTestDb.reset();
    socketTestDb.store.agents.push(
      { id: "agent-a", name: "Alice", title: "A", authorityLevel: 1, status: "idle", isTemplate: false, workspaceId: "ws-1" },
    );

    brokerModule.setSharedBroker(new brokerModule.EventBroker());

    const order: string[] = [];
    vi.spyOn(runtimeModule.runtimeGate, "execute").mockImplementation(async () => {
      order.push("execute:agent-a");
      return { status: "completed" } as any;
    });

    const enqueuedNext: Array<Record<string, unknown>> = [];
    const job = makeFakeJob({
      runId: "run-a",
      channelId: "ch-1",
      agentId: "agent-a",
      messageId: "msg-1",
      userInput: "@Alice @Bob @Carol check this",
      workspaceId: "ws-1",
      explicitRuntime: "agentic",
      preferredRuntime: "conversational",
      remainingTargets: [
        { agentId: "agent-b", runId: "run-b" },
        { agentId: "agent-c", runId: "run-c" },
      ],
    });

    await workerModule.processRunJob(job as any, {
      enqueueNext: async (next) => {
        order.push(`enqueue:${next.agentId}`);
        enqueuedNext.push(next as unknown as Record<string, unknown>);
        return null;
      },
    });

    expect(order).toEqual(["execute:agent-a", "enqueue:agent-b"]);
    expect(enqueuedNext).toEqual([
      {
        runId: "run-b",
        channelId: "ch-1",
        agentId: "agent-b",
        messageId: "msg-1",
        userInput: "@Alice @Bob @Carol check this",
        workspaceId: "ws-1",
        explicitRuntime: "agentic",
        preferredRuntime: "conversational",
        operatorContext: null,
        remainingTargets: [{ agentId: "agent-c", runId: "run-c" }],
      },
    ]);
  });

  it("dispatchChannelMessage in queue mode persists all runs and enqueues only the first with remainingTargets", async () => {
    vi.resetModules();
    const databaseModule = await import("../shared/config/database.js");
    const brokerModule = await import("../EventBroker/event-broker-gate.js");
    const runsModule = await import("../Runs/runs-gate.js");
    const queueModule = await import("./queue-gate.js");
    const dispatchModule = await import("../shared/core/message-dispatch.js");

    const socketTestDb = (databaseModule as any).__socketTestDb;
    socketTestDb.reset();
    socketTestDb.store.channels.push({ id: "ch-q", name: "general", workspaceId: "ws-q" });
    socketTestDb.store.agents.push(
      { id: "agent-1", name: "Alice", title: "A", authorityLevel: 1, status: "idle", isTemplate: false, workspaceId: "ws-q" },
      { id: "agent-2", name: "Bob", title: "B", authorityLevel: 1, status: "idle", isTemplate: false, workspaceId: "ws-q" },
    );

    const broker = new brokerModule.EventBroker();
    const queuedEvents: unknown[] = [];
    broker.on("run.queued", "ch-q", (evt) => queuedEvents.push(evt.payload));

    let runCounter = 0;
    vi.spyOn(runsModule.runsGate, "create").mockImplementation(async (input: any) => ({
      id: `run-seq-${++runCounter}`,
      agentId: input.agentId,
      channelId: input.channelId,
      workspaceId: input.workspaceId,
      status: "created",
    }) as any);

    const enqueueCalls: unknown[] = [];
    vi.spyOn(queueModule.queueGate, "enqueueRun").mockImplementation(async (input: any) => {
      enqueueCalls.push(input);
      return { id: "job-1", jobId: "job-1" };
    });

    const res = await dispatchModule.dispatchChannelMessage({
      channelId: "ch-q",
      workspaceId: "ws-q",
      author: { id: "user-1", name: "Operator", type: "user", level: "0" },
      content: "@Alice @Bob please review",
      mentions: [
        { type: "agent", targetId: "agent-1" },
        { type: "agent", targetId: "agent-2" },
      ],
      mode: "queue",
      broker,
    });

    expect(res.dispatched).toEqual(["agent-1", "agent-2"]);
    expect(queuedEvents).toEqual([
      { runId: "run-seq-1", channelId: "ch-q", agentId: "agent-1" },
      { runId: "run-seq-2", channelId: "ch-q", agentId: "agent-2" },
    ]);
    expect(enqueueCalls).toHaveLength(1);
    expect(enqueueCalls[0]).toMatchObject({
      runId: "run-seq-1",
      channelId: "ch-q",
      agentId: "agent-1",
      workspaceId: "ws-q",
      remainingTargets: [{ agentId: "agent-2", runId: "run-seq-2" }],
    });
  });

  it("forwards worker broker events over Redis pub/sub and drops oversized payloads safely", async () => {
    vi.resetModules();
    const { queueGate } = await import("./queue-gate.js");
    const { EventBroker, isValidMode } = await import("../EventBroker/event-broker-gate.js");

    // Reconciled server Mode contract includes 'swarm' via @crowdspace/shared re-export
    expect(isValidMode("swarm")).toBe(true);

    const bus = new FakeRedisPubSubBus();
    const apiBroker = new EventBroker();
    const received: Array<{ type: string; channelId?: string; payload: unknown }> = [];
    apiBroker.onAny((evt) => {
      received.push({ type: evt.type, channelId: evt.channelId, payload: evt.payload });
    });

    const unsub = await queueGate.subscribeWorkerBrokerEvents(
      (evt) => {
        apiBroker.emit(evt.type as never, evt.payload as never, evt.channelId ? ({ channelId: evt.channelId } as never) : undefined);
      },
      () => bus.createSubscriber(),
    );

    const ok = await queueGate.publishWorkerBrokerEvent(
      {
        type: "tool:output_delta",
        channelId: "ch-fwd",
        payload: { callId: "c1", agentId: "a1", channelId: "ch-fwd", chunk: "ok\n", stream: "stdout" },
      },
      bus.createPublisher(),
    );
    expect(ok).toBe(true);
    expect(received).toEqual([
      {
        type: "tool:output_delta",
        channelId: "ch-fwd",
        payload: { callId: "c1", agentId: "a1", channelId: "ch-fwd", chunk: "ok\n", stream: "stdout" },
      },
    ]);

    // Oversized (>256KB) payload drops safely without throwing
    const huge = await queueGate.publishWorkerBrokerEvent(
      { type: "message:new", channelId: "ch-fwd", payload: { content: "x".repeat(300 * 1024) } },
      bus.createPublisher(),
    );
    expect(huge).toBe(false);
    expect(received).toHaveLength(1);

    await unsub();
    expect(bus.unsubscribeCalls).toBe(1);
    await queueGate.publishWorkerBrokerEvent(
      { type: "agent:status", channelId: "ch-fwd", payload: { agentId: "a1", status: "idle" } },
      bus.createPublisher(),
    );
    expect(received).toHaveLength(1);
  });
});
