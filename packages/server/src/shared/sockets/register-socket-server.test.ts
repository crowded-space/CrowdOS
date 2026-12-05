import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { io } from "socket.io-client";
import type { Socket as ClientSocket } from "socket.io-client";

vi.hoisted(() => {
  process.env.__SOCKET_FAKE_DB__ = "1";
});

type DbStore = {
  apiKeys: Record<string, unknown>[];
  messages: Record<string, unknown>[];
  channels: Record<string, unknown>[];
  workspaces: Record<string, unknown>[];
  agents: Record<string, unknown>[];
};

interface Harness {
  port: number;
  io: any;
  localDir: string;
  broker: import("../../EventBroker/event-broker-gate.js").EventBroker;
  apiKeyService: typeof import("../auth/auth-gate.js").authGate;
  socketsInternals: {
    limiter: { size: number; consume(id: string): boolean; release(id: string): void } | null;
    activeRuns(): Array<{ key: string; controller: AbortController; startedAt: number }>;
  };
  store: DbStore;
  setChannelOverride(fn: ((id: string) => Promise<unknown>) | null): void;
  cleanup: () => Promise<void>;
}

const ENV_KEYS = [
  "SOCKET_MSG_RATE_CAPACITY",
  "SOCKET_MSG_RATE_REFILL",
  "DURABLE_EVENTS",
  "MAX_PARALLEL_AGENTS",
  "CROWDOS_WORKSPACE_REGISTRY_FILE",
  "LOCAL_PIN",
  "DESKTOP_MODE",
] as const;

let savedEnv: Record<string, string | undefined> = {};
let activeHarness: Harness | null = null;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(async () => {
  if (activeHarness) {
    await activeHarness.cleanup();
    activeHarness = null;
  }
  for (const key of ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value !== undefined) process.env[key] = value;
  }
});

async function setup(
  env: Partial<Record<(typeof ENV_KEYS)[number], string>> = {},
  deps: { executeRun?: (req: any) => Promise<any> } = {},
): Promise<Harness> {
  process.env.DURABLE_EVENTS = env.DURABLE_EVENTS ?? "false";
  if (env.SOCKET_MSG_RATE_CAPACITY !== undefined) process.env.SOCKET_MSG_RATE_CAPACITY = env.SOCKET_MSG_RATE_CAPACITY;
  if (env.SOCKET_MSG_RATE_REFILL !== undefined) process.env.SOCKET_MSG_RATE_REFILL = env.SOCKET_MSG_RATE_REFILL;
  if (env.MAX_PARALLEL_AGENTS !== undefined) process.env.MAX_PARALLEL_AGENTS = env.MAX_PARALLEL_AGENTS;

  vi.resetModules();

  // The database/channelGate fakes are registered globally in src/test-setup.ts
  // (test-file-level vi.mock does not reach transitive importers under vitest
  // v4). Reset their state for this scenario.
  const [databaseModule, gateModule, brokerModule, authModule, socketModule, localFileModule] = await Promise.all([
    import("../config/database.js"),
    import("../../Channels/channel-gate.js"),
    import("../../EventBroker/event-broker-gate.js"),
    // Facade rule: cross-domain callers go through the auth gate.
    import("../auth/auth-gate.js"),
    import("./register-socket-server.js"),
    import("../core/local-file.js"),
  ]);
  // Dual-write mirrors file rows even in fake-DB tests — isolate per setup.
  const localDir = mkdtempSync(join(tmpdir(), "crowdos-sock-"));
  process.env.CROWDOS_WORKSPACE_REGISTRY_FILE = join(localDir, "workspaces.json");
  (localFileModule as typeof import("../core/local-file.js")).setLocalStoreDirForTests(localDir);
  const { registerSocketServer, _socketsInternals } = socketModule as typeof import("./register-socket-server.js");
  const { pinGate } = await import("../auth/pin-gate.js");
  pinGate.setWorkspacePinResolver(null);
  pinGate.invalidatePinCache();

  const socketTestDb = (databaseModule as any).__socketTestDb as {
    store: DbStore;
    reset(): void;
  };
  const socketTestGate = (gateModule as any).__socketTestChannelGate as {
    setOverride(fn: ((id: string) => Promise<unknown>) | null): void;
  };

  socketTestDb.reset();
  socketTestGate.setOverride(null);

  const broker = new brokerModule.EventBroker();
  const httpServer = createServer();
  const serverIo = registerSocketServer(httpServer, broker, deps as any);

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as AddressInfo).port;

  const clients: ClientSocket[] = [];

  const harness: Harness = {
    port,
    io: serverIo,
    localDir,
    broker,
    apiKeyService: (authModule as typeof import("../auth/auth-gate.js")).authGate,
    socketsInternals: _socketsInternals as Harness["socketsInternals"],
    store: socketTestDb.store,
    setChannelOverride: (fn) => socketTestGate.setOverride(fn),
    cleanup: async () => {
      for (const client of clients.splice(0)) client.disconnect();
      await new Promise<void>((resolve, reject) => {
        serverIo.close((err) => (err ? reject(err) : resolve()));
      });
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      socketTestGate.setOverride(null);
      pinGate.setWorkspacePinResolver(null);
      pinGate.invalidatePinCache();
      (localFileModule as typeof import("../core/local-file.js")).setLocalStoreDirForTests(null);
      rmSync(localDir, { recursive: true, force: true });
    },
  };

  const connect = (
    opts: { auth?: Record<string, unknown>; extraHeaders?: Record<string, string> } = {},
  ): Promise<{ client: ClientSocket; error?: Error }> => {
    return new Promise((resolve) => {
      const client = io(`http://127.0.0.1:${port}`, {
        auth: opts.auth,
        extraHeaders: opts.extraHeaders,
        transports: ["websocket"],
        reconnection: false,
        timeout: 5000,
      });
      clients.push(client);
      client.on("connect", () => resolve({ client }));
      client.on("connect_error", (err: Error) => resolve({ client, error: err }));
    });
  };
  (harness as any).connect = connect;

  activeHarness = harness;
  return harness;
}

function connectOf(
  harness: Harness,
): (opts?: { auth?: Record<string, unknown>; extraHeaders?: Record<string, string> }) => Promise<{ client: ClientSocket; error?: Error }> {
  return (harness as any).connect;
}

async function waitFor<T>(probe: () => T | undefined | false | null, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * §30 room-key helper. Rooms are workspace-namespaced:
 *   workspace room -> ws:<workspaceId>
 *   channel room   -> ws:<workspaceId>:channel:<channelId>
 * Mirrored here (not imported) so the test asserts the wire format itself
 * rather than agreeing with the implementation by construction.
 */
const roomOf = (workspaceId: string, channelId: string) => `ws:${workspaceId}:channel:${channelId}`;
const workspaceRoomOf = (workspaceId: string) => `ws:${workspaceId}`;

async function seedKey(harness: Harness, label = "sec2-test") {
  const { key, record } = await harness.apiKeyService.createApiKey({ label, role: "operator" });
  return { key, record };
}

/**
 * Seed a workspace row so the §30 `workspace:join` admission check passes.
 * The fake DB's workspaces.findFirst ignores the where clause and returns the
 * first row, so a single seeded row admits every declared workspace id.
 */
function seedWorkspace(harness: Harness, id: string): void {
  if (!harness.store.workspaces.some((w) => w.id === id)) {
    harness.store.workspaces.push({ id, name: id, ownerId: "system", rootPath: "/tmp/" + id });
  }
}

describe("SEC-2 · socket trust & room isolation", () => {
  // Generous timeout: the first test in this file pays the one-time cost of
  // importing the full runtime module graph (runtimeGate → kernels/runtimes).
  it("accepts keyless handshake from loopback peers with server-minted identity", { timeout: 20_000 }, async () => {
    const harness = await setup();
    const connect = connectOf(harness);
    harness.setChannelOverride(async (id: string) => (id === "chA" ? { id: "chA", name: "general" } : null));
    // No auth at all (browser/vite flow) from 127.0.0.1 — accepted via loopback trust.
    const { client, error } = await connect();
    expect(error).toBeUndefined();

    client.emit("user:message", {
      channelId: "chA",
      content: "hello from loopback",
      authorId: "victim-admin",
      authorName: "Spoofed Name",
    });

    const stored = await waitFor(() => harness.store.messages.find((m) => m.channelId === "chA"));
    // Server-minted identity wins over spoofed claims at the id level.
    expect(stored.authorId).toBe("local-user");
    expect(stored.authorId).not.toBe("victim-admin");
  });

  it("resolveSocketIdentity stays credential-strict as a pure function", async () => {
    const { isLoopbackPeer, resolveSocketIdentity } = await import("./socket-auth.js");
    await expect(resolveSocketIdentity({ auth: {}, headers: {} })).resolves.toBeNull();
    await expect(resolveSocketIdentity({ auth: { key: "  " }, headers: {} })).resolves.toBeNull();
    expect(isLoopbackPeer("127.0.0.1")).toBe(true);
    expect(isLoopbackPeer("::1")).toBe(true);
    expect(isLoopbackPeer("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackPeer("192.168.1.5")).toBe(false);
    expect(isLoopbackPeer(undefined)).toBe(false);
    expect(isLoopbackPeer("")).toBe(false);
  });

  it("accepts handshake carrying a valid seeded API key", async () => {
    const harness = await setup();
    const connect = connectOf(harness);
    const { key } = await seedKey(harness);
    const { error } = await connect({ auth: { key } });
    expect(error).toBeUndefined();
  });

  it("ignores impersonated identity claims — author identity is server-derived", async () => {
    const harness = await setup();
    const connect = connectOf(harness);
    harness.setChannelOverride(async (id: string) => (id === "chA" ? { id: "chA", name: "general" } : null));

    const { key, record } = await seedKey(harness);
    const { client, error } = await connect({
      auth: { key, userId: "victim-admin", workspaceId: "someone-elses-ws" },
    });
    expect(error).toBeUndefined();

    client.emit("user:message", {
      channelId: "chA",
      content: "hello world",
      authorId: "victim-admin",
      authorName: "Spoofed Name",
    });

    const stored = await waitFor(() => harness.store.messages.find((m) => m.channelId === "chA"));
    expect(stored.authorId).toBe(`apikey:${record.id}`);
    expect(stored.authorId).not.toBe("victim-admin");
    expect(stored.authorName).toBe("sec2-test");
  });

  it("room isolation: a socket without a membership grant receives no channel A events", async () => {
    const harness = await setup();
    const connect = connectOf(harness);
    harness.setChannelOverride(async (id: string) => (id === "chA" ? { id: "chA", name: "general" } : null));

    const { key: keyA } = await seedKey(harness, "member-key");
    const { key: keyB } = await seedKey(harness, "outsider-key");

    const member = await connect({ auth: { key: keyA } });
    const outsider = await connect({ auth: { key: keyB } });
    expect(member.error).toBeUndefined();
    expect(outsider.error).toBeUndefined();

    const receivedByMember: any[] = [];
    const receivedByOutsider: any[] = [];
    member.client.onAny((type, envelope) => receivedByMember.push({ type, envelope }));
    outsider.client.onAny((type, envelope) => receivedByOutsider.push({ type, envelope }));

    member.client.emit("channel:join", { channelId: "chA" });
    await waitFor(() => harness.io.sockets.adapter.rooms.has(roomOf("default", "chA")));

    const event = harness.broker.emit(
      "message:new",
      { id: "msg-1", channelId: "chA", content: "secret" } as never,
      { channelId: "chA" },
    );

    await waitFor(() => receivedByMember.find((e) => e.type === "message:new" && e.envelope.eventId === event.eventId));
    // runtime:snapshot is a global lifecycle broadcast (also emitted on every
    // connect) — not a channel leak. Isolation applies to channel events.
    const memberChannelEvents = receivedByMember.filter((e) => e.type !== "runtime:snapshot");
    expect(memberChannelEvents[0].envelope.type).toBe("message:new");
    await sleep(300);
    expect(receivedByOutsider.filter((e) => e.type !== "runtime:snapshot")).toHaveLength(0);
  });

  it("denies joining a nonexistent channel and delivers nothing to it", async () => {
    const harness = await setup();
    const connect = connectOf(harness);

    const { key } = await seedKey(harness);
    const session = await connect({ auth: { key } });
    expect(session.error).toBeUndefined();

    const errors: any[] = [];
    session.client.on("error" as any, (payload: any) => errors.push(payload));

    const received: any[] = [];
    session.client.onAny((type, envelope) => received.push({ type, envelope }));

    session.client.emit("channel:join", { channelId: "chGhost" });
    await waitFor(() => errors.find((e) => e.code === "channel_not_found"));
    expect(harness.io.sockets.adapter.rooms.has(roomOf("default", "chGhost"))).toBe(false);

    harness.broker.emit(
      "message:new",
      { id: "msg-ghost", channelId: "chGhost", content: "classified" } as never,
      { channelId: "chGhost" },
    );
    await sleep(300);
    expect(received.find((e) => e.type === "message:new")).toBeUndefined();
  });

  it("§30: channel rooms are namespaced by the channel's workspace", async () => {
    const harness = await setup();
    const connect = connectOf(harness);
    // The channel row carries its owning workspace, so the room key is derived
    // from server truth, not from anything the client sent.
    harness.setChannelOverride(async (id: string) =>
      id === "ch-a" ? { id: "ch-a", name: "a", workspaceId: "ws-a" } : null);

    const { key } = await seedKey(harness, "ws-a-key");
    const session = await connect({ auth: { key } });
    expect(session.error).toBeUndefined();

    session.client.emit("channel:join", { channelId: "ch-a" });
    await waitFor(() => harness.io.sockets.adapter.rooms.has(roomOf("ws-a", "ch-a")));
    // The bare, un-namespaced room the old scheme used must not exist.
    expect(harness.io.sockets.adapter.rooms.has("channel:ch-a")).toBe(false);
  });

  it("§30: a socket receives its own workspace's channel events", async () => {
    const harness = await setup();
    const connect = connectOf(harness);
    harness.setChannelOverride(async (id: string) =>
      id === "ch-own" ? { id: "ch-own", name: "own", workspaceId: "ws-own" } : null);

    const { key } = await seedKey(harness, "own-ws-key");
    const session = await connect({ auth: { key } });
    expect(session.error).toBeUndefined();

    const received: any[] = [];
    session.client.onAny((type, envelope) => received.push({ type, envelope }));

    session.client.emit("channel:join", { channelId: "ch-own" });
    await waitFor(() => harness.io.sockets.adapter.rooms.has(roomOf("ws-own", "ch-own")));

    const event = harness.broker.emit(
      "message:new",
      { id: "msg-own", channelId: "ch-own", workspaceId: "ws-own", content: "mine" } as never,
      { channelId: "ch-own" },
    );

    await waitFor(() => received.find((e) => e.type === "message:new" && e.envelope.eventId === event.eventId));
  });

  it("§30: the same channel id in workspace B does not reach workspace A", async () => {
    const harness = await setup();
    const connect = connectOf(harness);
    // Two workspaces, one shared channel id — the exact collision the bare
    // `channel:<id>` scheme could not distinguish. The gate resolves the id to
    // workspace A, which is where A's socket joins.
    harness.setChannelOverride(async (id: string) =>
      id === "ch-shared" ? { id: "ch-shared", name: "general", workspaceId: "ws-a" } : null);

    const { key: keyA } = await seedKey(harness, "ws-a-key");
    const sessionA = await connect({ auth: { key: keyA } });
    expect(sessionA.error).toBeUndefined();

    const receivedByA: any[] = [];
    sessionA.client.onAny((type, envelope) => receivedByA.push({ type, envelope }));

    sessionA.client.emit("channel:join", { channelId: "ch-shared" });
    await waitFor(() => harness.io.sockets.adapter.rooms.has(roomOf("ws-a", "ch-shared")));

    // An event stamped for workspace B on the same channel id.
    const foreign = harness.broker.emit(
      "message:new",
      { id: "msg-b", channelId: "ch-shared", workspaceId: "ws-b", content: "for B" } as never,
      { channelId: "ch-shared" },
    );
    // Its own workspace's event.
    const own = harness.broker.emit(
      "message:new",
      { id: "msg-a", channelId: "ch-shared", workspaceId: "ws-a", content: "for A" } as never,
      { channelId: "ch-shared" },
    );

    await waitFor(() => receivedByA.find((e) => e.type === "message:new" && e.envelope.eventId === own.eventId));
    await sleep(300);
    expect(receivedByA.find((e) => e.type === "message:new" && e.envelope.eventId === foreign.eventId)).toBeUndefined();
  });

  it("§30: channel:join denies a channel owned by another workspace", async () => {
    const harness = await setup();
    const connect = connectOf(harness);
    harness.setChannelOverride(async (id: string) =>
      id === "ch-b" ? { id: "ch-b", name: "b-only", workspaceId: "ws-b" } : null);

    // Identity starts in the unscoped "default" placeholder, which is not a
    // real workspace; declare a real one so the boundary is enforceable.
    const { key } = await seedKey(harness, "ws-a-key");
    seedWorkspace(harness, "ws-a");
    const session = await connect({ auth: { key } });
    expect(session.error).toBeUndefined();

    const errors: any[] = [];
    session.client.on("error" as any, (payload: any) => errors.push(payload));

    session.client.emit("workspace:join", { workspaceId: "ws-a" });
    await waitFor(() => harness.io.sockets.adapter.rooms.has(workspaceRoomOf("ws-a")));
    session.client.emit("channel:join", { channelId: "ch-b" });

    await waitFor(() => errors.find((e) => e.code === "channel_forbidden"));
    // No room was created for the forbidden join, in either scope.
    expect(harness.io.sockets.adapter.rooms.has(roomOf("ws-b", "ch-b"))).toBe(false);
    expect(harness.io.sockets.adapter.rooms.has(roomOf("ws-a", "ch-b"))).toBe(false);
  });


  it("throttles bursts beyond the token bucket with rate_limited envelopes", async () => {
    const harness = await setup({
      SOCKET_MSG_RATE_CAPACITY: "2",
      SOCKET_MSG_RATE_REFILL: "1",
    });
    const connect = connectOf(harness);

    const { key } = await seedKey(harness);
    const session = await connect({ auth: { key } });
    expect(session.error).toBeUndefined();

    const errors: any[] = [];
    session.client.on("error" as any, (payload: any) => errors.push(payload));

    for (let i = 0; i < 6; i++) {
      session.client.emit("user:message", { channelId: "chThrottle", content: `burst ${i}` });
    }

    await sleep(700);
    const limited = errors.filter((e) => e.code === "rate_limited");
    expect(limited.length).toBe(4);
    expect(errors.length).toBe(limited.length);
  });

  it("disconnect releases rooms and per-socket state without cancelling runs", async () => {
    const harness = await setup();
    const connect = connectOf(harness);
    harness.setChannelOverride(async (id: string) => (id === "chA" ? { id: "chA", name: "general" } : null));

    const { key } = await seedKey(harness);
    const session = await connect({ auth: { key } });
    expect(session.error).toBeUndefined();

    session.client.emit("user:message", { channelId: "chA", content: "populate limiter" });
    await waitFor(() => harness.socketsInternals.limiter && harness.socketsInternals.limiter.size === 1);

    session.client.disconnect();
    await waitFor(() => harness.io.sockets.sockets.size === 0);
    await waitFor(() => !harness.io.sockets.adapter.rooms.has(roomOf("default", "chA")));
    await waitFor(() => harness.socketsInternals.limiter!.size === 0);
  });
});

describe("B3 · live-view room refcount", () => {
  it("browser subscribe refcounts streams and unsubscribe leaves the room", { timeout: 20_000 }, async () => {
    const harness = await setup();
    // Spy after setup(): it resets modules, so the gate must come from the
    // same fresh graph the socket server imported.
    const browserModule = await import("../../Browser/browser-gate.js");
    const subscribeSpy = vi
      .spyOn(browserModule.browserGate, "subscribeStream")
      .mockImplementation(() => {});
    const unsubscribeSpy = vi
      .spyOn(browserModule.browserGate, "unsubscribeStream")
      .mockImplementation(() => {});
    try {
      const connect = connectOf(harness);
      seedWorkspace(harness, "ws-b3");
      const room = "browser:ws-b3";
      const roomSize = () => harness.io.sockets.adapter.rooms.get(room)?.size ?? 0;

      const a = await connect();
      const b = await connect();
      expect(a.error).toBeUndefined();
      expect(b.error).toBeUndefined();

      const eventsA: string[] = [];
      const eventsB: string[] = [];
      a.client.onAny((type) => eventsA.push(type));
      b.client.onAny((type) => eventsB.push(type));

      a.client.emit("browser:subscribe", { workspaceId: "ws-b3" });
      await waitFor(() => roomSize() === 1 && subscribeSpy.mock.calls.length === 1);

      b.client.emit("browser:subscribe", { workspaceId: "ws-b3" });
      await waitFor(() => roomSize() === 2);
      // Second viewer reuses the loop: still one subscribeStream call.
      expect(subscribeSpy).toHaveBeenCalledTimes(1);

      const beforeA = eventsA.length;
      a.client.emit("browser:unsubscribe", { workspaceId: "ws-b3" });
      await waitFor(() => roomSize() === 1);
      // A non-last unsubscribe stops nothing.
      expect(unsubscribeSpy).not.toHaveBeenCalled();

      // A left the room: a room broadcast no longer reaches it, B still gets it.
      harness.io.to(room).emit("browser:state", {
        workspaceId: "ws-b3",
        open: true,
        url: "https://example.com/",
        title: "Example",
      });
      await waitFor(() => eventsB.includes("browser:state"));
      await sleep(150);
      expect(eventsA.slice(beforeA).filter((t) => t === "browser:frame" || t === "browser:state")).toHaveLength(0);

      b.client.emit("browser:unsubscribe", { workspaceId: "ws-b3" });
      await waitFor(() => roomSize() === 0);
      expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
    } finally {
      subscribeSpy.mockRestore();
      unsubscribeSpy.mockRestore();
    }
  });
});

describe("SEC-5 fold-in · socket message rate limiter", () => {
  it("defaults to capacity 15 / refill 5 per second", async () => {
    delete process.env.SOCKET_MSG_RATE_CAPACITY;
    delete process.env.SOCKET_MSG_RATE_REFILL;
    const mod = await import("./rate-limiter.js");
    expect(mod.getRateLimitConfig()).toEqual({ capacity: 15, refillPerSecond: 5 });
  });

  it("reads overrides from SOCKET_MSG_RATE_* env", async () => {
    process.env.SOCKET_MSG_RATE_CAPACITY = "30";
    process.env.SOCKET_MSG_RATE_REFILL = "10";
    const mod = await import("./rate-limiter.js");
    expect(mod.getRateLimitConfig()).toEqual({ capacity: 30, refillPerSecond: 10 });
    process.env.SOCKET_MSG_RATE_CAPACITY = "bogus";
    expect(mod.getRateLimitConfig()).toEqual({ capacity: 15, refillPerSecond: 10 });
  });

  it("token bucket drops beyond capacity and refills over time", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      const mod = await import("./rate-limiter.js");
      const bucket = new mod.TokenBucket(3, 5);
      expect(bucket.tryTake()).toBe(true);
      expect(bucket.tryTake()).toBe(true);
      expect(bucket.tryTake()).toBe(true);
      expect(bucket.tryTake()).toBe(false);

      vi.setSystemTime(200);
      expect(bucket.tryTake()).toBe(true);
      expect(bucket.tryTake()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("only user-content-producing events are throttled", async () => {
    const mod = await import("./rate-limiter.js");
    expect(mod.isThrottledEvent("user:message")).toBe(true);
    expect(mod.isThrottledEvent("channel:join")).toBe(false);
    expect(mod.isThrottledEvent("workspace:join")).toBe(false);
    expect(mod.isThrottledEvent("typing")).toBe(false);
  });
});

/**
 * CAN-1 fixture: a run executor that mirrors a real runtime — hangs until the
 * run's abort signal fires (then resolves 'cancelled'), or until the test
 * explicitly releases it (then resolves 'completed').
 */
function makeHangingExecutor() {
  const calls: any[] = [];
  const signals: AbortSignal[] = [];
  const releases: Array<() => void> = [];
  const executor = vi.fn(async (req: any) => {
    calls.push(req);
    signals.push(req.abortSignal);
    return new Promise((resolve) => {
      releases.push(() =>
        resolve({
          requestId: req.requestId,
          agentId: req.agent.id,
          channelId: req.channelId,
          finalResponse: "done",
          runtimeEvents: [],
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          status: "completed",
        }),
      );
      req.abortSignal?.addEventListener(
        "abort",
        () =>
          resolve({
            requestId: req.requestId,
            agentId: req.agent.id,
            channelId: req.channelId,
            finalResponse: "Run cancelled by user.",
            runtimeEvents: [],
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            status: "cancelled",
          }),
        { once: true },
      );
    });
  });
  return {
    executor,
    calls,
    signals,
    releaseAll: () => {
      for (const release of releases.splice(0)) release();
    },
    cancelledCount: () => signals.filter((s) => s.aborted).length,
  };
}

function seedAgent(store: DbStore, id: string, name: string): void {
  store.agents.push({
    id,
    name,
    title: "Test Agent",
    authorityLevel: 0,
    status: "idle",
    isTemplate: false,
    workspaceId: "default",
  });
}

describe("CAN-1 · cancellation & duplicate-trigger integrity", () => {
  it("rejects a second trigger for a running channel:agent pair and keeps the first controller alive", { timeout: 20_000 }, async () => {
    const hang = makeHangingExecutor();
    const harness = await setup({}, { executeRun: hang.executor as any });
    try {
      const connect = connectOf(harness);
      harness.setChannelOverride(async (id: string) => (id === "chA" ? { id: "chA", name: "general" } : null));
      seedAgent(harness.store, "agent-canary", "Tester");

      const { key } = await seedKey(harness);
      const session = await connect({ auth: { key } });
      expect(session.error).toBeUndefined();

      session.client.emit("user:message", { channelId: "chA", content: "@Tester first request" });
      await waitFor(() => hang.calls.length === 1);

      // First run is registered and NOT stranded by what comes next.
      const runs = harness.socketsInternals.activeRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0].key).toBe("chA:agent-canary");
      expect(runs[0].controller.signal.aborted).toBe(false);

      session.client.emit("user:message", { channelId: "chA", content: "@Tester second request" });

      // Explicit rejection surfaces via the existing system-warning vocabulary.
      await waitFor(() =>
        harness.store.messages.some(
          (m) => typeof m.content === "string" && m.content.includes("already running"),
        ),
      );

      // The duplicate never reached the executor; original controller untouched.
      expect(hang.calls).toHaveLength(1);
      expect(hang.signals[0].aborted).toBe(false);
      expect(harness.socketsInternals.activeRuns()).toHaveLength(1);
      expect(hang.calls[0].abortSignal).toBe(harness.socketsInternals.activeRuns()[0].controller.signal);
    } finally {
      hang.releaseAll();
      await sleep(50);
      await harness.cleanup();
      activeHarness = null;
    }
  });

  it("user:cancel aborts the active run and the registry entry is cleaned up after settle", { timeout: 20_000 }, async () => {
    const hang = makeHangingExecutor();
    const harness = await setup({}, { executeRun: hang.executor as any });
    try {
      const connect = connectOf(harness);
      harness.setChannelOverride(async (id: string) => (id === "chB" ? { id: "chB", name: "build" } : null));
      seedAgent(harness.store, "agent-busy", "Builder");

      const { key } = await seedKey(harness);
      const session = await connect({ auth: { key } });
      expect(session.error).toBeUndefined();

      session.client.emit("user:message", { channelId: "chB", content: "@Builder start work" });
      await waitFor(() => hang.calls.length === 1);

      session.client.emit("user:cancel", { channelId: "chB" });

      await waitFor(() => hang.signals[0]?.aborted === true);
      await waitFor(() => harness.socketsInternals.activeRuns().length === 0);
    } finally {
      hang.releaseAll();
      await sleep(50);
      await harness.cleanup();
      activeHarness = null;
    }
  });

  it("array-safe registry: concurrent distinct agents cancel independently by agentId scope", { timeout: 20_000 }, async () => {
    const hang = makeHangingExecutor();
    const harness = await setup({}, { executeRun: hang.executor as any });
    try {
      const connect = connectOf(harness);
      harness.setChannelOverride(async (id: string) => (id === "chC" ? { id: "chC", name: "ops" } : null));
      seedAgent(harness.store, "agent-alpha", "Alpha");
      seedAgent(harness.store, "agent-beta", "Beta");

      const { key } = await seedKey(harness);
      const session = await connect({ auth: { key } });
      expect(session.error).toBeUndefined();

      session.client.emit("user:message", { channelId: "chC", content: "@Alpha go" });
      session.client.emit("user:message", { channelId: "chC", content: "@Beta go" });
      await waitFor(() => hang.calls.length === 2);

      const keys = harness.socketsInternals.activeRuns().map((r) => r.key).sort();
      expect(keys).toEqual(["chC:agent-alpha", "chC:agent-beta"]);

      // Scoped cancel hits only the named agent's controller.
      session.client.emit("user:cancel", { channelId: "chC", agentId: "agent-alpha" });
      await waitFor(() => hang.signals[0]?.aborted === true && !hang.signals[1]?.aborted);

      // Unscoped cancel takes the remaining one.
      session.client.emit("user:cancel", { channelId: "chC" });
      await waitFor(() => hang.signals[1]?.aborted === true);
      await waitFor(() => harness.socketsInternals.activeRuns().length === 0);
    } finally {
      hang.releaseAll();
      await sleep(50);
      await harness.cleanup();
      activeHarness = null;
    }
  });

  it("user:cancel with runId aborts only that run (HIGH-2)", { timeout: 20_000 }, async () => {
    const hang = makeHangingExecutor();
    // Mirror the real RuntimeExecutor: bind the run row id onto the entry's
    // signal once the run is known, so the transport can target it by id.
    // bindRunId is resolved AFTER setup() (which runs vi.resetModules() and
    // re-imports the server graph): the static-import copy of active-runs.js
    // is a DIFFERENT module registry than the one the socket server uses.
    let bindFn: ((signal: AbortSignal, runId: string) => boolean) | null = null;
    const bindAndRun = async (req: any) => {
      bindFn?.(req.abortSignal, `run-${hang.calls.length}`);
      return hang.executor(req);
    };
    const harness = await setup({}, { executeRun: bindAndRun as any });
    bindFn = (await import("../core/active-runs.js")).bindRunId;
    try {
      const connect = connectOf(harness);
      harness.setChannelOverride(async (id: string) => (id === "chR" ? { id: "chR", name: "runs" } : null));
      seedAgent(harness.store, "agent-one", "One");
      seedAgent(harness.store, "agent-two", "Two");

      const { key } = await seedKey(harness);
      const session = await connect({ auth: { key } });
      expect(session.error).toBeUndefined();

      session.client.emit("user:message", { channelId: "chR", content: "@One go" });
      session.client.emit("user:message", { channelId: "chR", content: "@Two go" });
      await waitFor(() => hang.calls.length === 2);

      // Run-scoped cancel kills only run-1 (agent-two).
      session.client.emit("user:cancel", { channelId: "chR", runId: "run-1" });
      await waitFor(() => hang.signals[1]?.aborted === true && !hang.signals[0]?.aborted);

      // Channel-only cancel still takes the remaining one.
      session.client.emit("user:cancel", { channelId: "chR" });
      await waitFor(() => hang.signals[0]?.aborted === true);
      await waitFor(() => harness.socketsInternals.activeRuns().length === 0);
    } finally {
      hang.releaseAll();
      await sleep(50);
      await harness.cleanup();
      activeHarness = null;
    }
  });

  it("disconnect still leaves in-flight runs untouched (HM2 preserved)", { timeout: 20_000 }, async () => {
    const hang = makeHangingExecutor();
    const harness = await setup({}, { executeRun: hang.executor as any });
    try {
      const connect = connectOf(harness);
      harness.setChannelOverride(async (id: string) => (id === "chD" ? { id: "chD", name: "bg" } : null));
      seedAgent(harness.store, "agent-bg", "Runner");

      const { key } = await seedKey(harness);
      const session = await connect({ auth: { key } });
      expect(session.error).toBeUndefined();

      session.client.emit("user:message", { channelId: "chD", content: "@Runner long task" });
      await waitFor(() => hang.calls.length === 1);

      session.client.disconnect();
      await waitFor(() => harness.io.sockets.sockets.size === 0);
      await sleep(150);

      expect(hang.signals[0].aborted).toBe(false);
      expect(harness.socketsInternals.activeRuns().length).toBe(1);
    } finally {
      hang.releaseAll();
      await sleep(50);
      await harness.cleanup();
      activeHarness = null;
    }
  });
});

function captureMetrics() {
  const metrics: Array<{ stage: string; durationMs?: number; agents?: number; parallel?: number }> = [];
  const original = console.log.bind(console);
  const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    try {
      const parsed = JSON.parse(String(args[0])) as { stage?: string };
      if (parsed && typeof parsed === "object" && typeof parsed.stage === "string") {
        metrics.push(parsed as (typeof metrics)[number]);
      }
    } catch {
      // not a structured metric line
    }
    original(...args);
  });
  return { metrics, restore: () => spy.mockRestore() };
}

function captureWarns() {
  const entries: Array<{ level?: string; stage?: string; workspaceId?: string; reason?: string }> = [];
  const original = console.warn.bind(console);
  const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    try {
      const parsed = JSON.parse(String(args[0])) as { level?: string };
      if (parsed && typeof parsed === "object" && parsed.level === "warn") {
        entries.push(parsed as (typeof entries)[number]);
      }
    } catch {
      // not a structured warn line
    }
    original(...args);
  });
  return { entries, restore: () => spy.mockRestore() };
}

interface DelayedExecutor {
  executor: (req: any) => Promise<any>;
  calls: string[];
}

function makeDelayedExecutor(opts: { delays?: Record<string, number>; failIds?: Set<string> } = {}): DelayedExecutor {
  const delays = opts.delays ?? {};
  const failIds = opts.failIds ?? new Set<string>();
  const calls: string[] = [];
  const executor = async (req: any) => {
    calls.push(req.agent.id);
    await sleep(delays[req.agent.id] ?? 0);
    if (failIds.has(req.agent.id)) throw new Error(`boom-${req.agent.id}`);
    return {
      requestId: req.requestId,
      agentId: req.agent.id,
      channelId: req.channelId,
      finalResponse: `done-${req.agent.id}`,
      runtimeEvents: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      status: "completed",
    };
  };
  return { executor, calls };
}

describe("CrowdOS §10 · serial multi-mention dispatch", () => {
  it("dispatches 3 mentioned agents serially — batch takes cumulative time, B sees A's output", { timeout: 20_000 }, async () => {
    const delayed = makeDelayedExecutor({ delays: { "agent-alpha": 300, "agent-beta": 100, "agent-gamma": 200 } });
    const harness = await setup({}, { executeRun: delayed.executor as any });
    const metrics = captureMetrics();
    try {
      const connect = connectOf(harness);
      harness.setChannelOverride(async (id: string) => (id === "chP1" ? { id: "chP1", name: "perf" } : null));
      seedAgent(harness.store, "agent-alpha", "Alpha");
      seedAgent(harness.store, "agent-beta", "Beta");
      seedAgent(harness.store, "agent-gamma", "Gamma");

      const { key } = await seedKey(harness);
      const session = await connect({ auth: { key } });
      expect(session.error).toBeUndefined();

      session.client.emit("user:message", { channelId: "chP1", content: "@Alpha @Beta @Gamma go" });

      await waitFor(() => metrics.metrics.find((m) => m.stage === "mention.dispatch"));
      expect(delayed.calls).toEqual(["agent-alpha", "agent-beta", "agent-gamma"]);
      expect(harness.socketsInternals.activeRuns()).toHaveLength(0);

      const metric = metrics.metrics.find((m) => m.stage === "mention.dispatch")!;
      expect(metric.agents).toBe(3);
      expect(metric.parallel).toBe(1);
      // Serial: ~600ms cumulative, not <1.3× slowest (390ms).
      expect(metric.durationMs!).toBeGreaterThanOrEqual(590);
      expect(metric.durationMs!).toBeLessThan(2500);
    } finally {
      metrics.restore();
      await sleep(50);
      await harness.cleanup();
      activeHarness = null;
    }
  });

  it("MAX_PARALLEL_AGENTS is ignored — dispatch stays serial per §10", { timeout: 20_000 }, async () => {
    const delayed = makeDelayedExecutor({ delays: { "agent-alpha": 120, "agent-beta": 120, "agent-gamma": 120 } });
    const harness = await setup({ MAX_PARALLEL_AGENTS: "4" }, { executeRun: delayed.executor as any });
    const metrics = captureMetrics();
    try {
      const connect = connectOf(harness);
      harness.setChannelOverride(async (id: string) => (id === "chS1" ? { id: "chS1", name: "serial" } : null));
      seedAgent(harness.store, "agent-alpha", "Alpha");
      seedAgent(harness.store, "agent-beta", "Beta");
      seedAgent(harness.store, "agent-gamma", "Gamma");

      const { key } = await seedKey(harness);
      const session = await connect({ auth: { key } });
      expect(session.error).toBeUndefined();

      session.client.emit("user:message", { channelId: "chS1", content: "@Alpha @Beta @Gamma go" });

      await waitFor(() => metrics.metrics.find((m) => m.stage === "mention.dispatch"));
      const metric = metrics.metrics.find((m) => m.stage === "mention.dispatch")!;
      expect(metric.parallel).toBe(1);
      expect(metric.durationMs!).toBeGreaterThanOrEqual(350);
      expect(metric.durationMs!).toBeLessThan(2500);
    } finally {
      metrics.restore();
      await sleep(50);
      await harness.cleanup();
      activeHarness = null;
    }
  });

  it("one rejecting agent does not affect siblings' results", { timeout: 20_000 }, async () => {
    const delayed = makeDelayedExecutor({
      delays: { "agent-alpha": 50, "agent-beta": 20, "agent-gamma": 50 },
      failIds: new Set(["agent-beta"]),
    });
    const harness = await setup({}, { executeRun: delayed.executor as any });
    try {
      const connect = connectOf(harness);
      harness.setChannelOverride(async (id: string) => (id === "chX1" ? { id: "chX1", name: "isolation" } : null));
      seedAgent(harness.store, "agent-alpha", "Alpha");
      seedAgent(harness.store, "agent-beta", "Beta");
      seedAgent(harness.store, "agent-gamma", "Gamma");

      const { key } = await seedKey(harness);
      const session = await connect({ auth: { key } });
      expect(session.error).toBeUndefined();

      session.client.emit("user:message", { channelId: "chX1", content: "@Alpha @Beta @Gamma go" });

      await waitFor(() =>
        harness.store.messages.some(
          (m) => typeof m.content === "string" && m.content.includes("System error processing @Beta"),
        ),
      );
      await waitFor(() => harness.socketsInternals.activeRuns().length === 0);
      // Serial dispatch (§10): siblings start only after predecessors settle —
      // wait for all three dispatches, not just an empty run registry.
      await waitFor(() => delayed.calls.length === 3);

      expect(delayed.calls.sort()).toEqual(["agent-alpha", "agent-beta", "agent-gamma"]);

      const warnings = harness.store.messages
        .filter((m) => m.authorId === "system")
        .map((m) => String(m.content));
      expect(warnings.some((c) => c.includes("System error processing @Beta") && c.includes("boom-agent-beta"))).toBe(true);
      expect(warnings.some((c) => c.includes("@Alpha"))).toBe(false);
      expect(warnings.some((c) => c.includes("@Gamma"))).toBe(false);
    } finally {
      await sleep(50);
      await harness.cleanup();
      activeHarness = null;
    }
  });

  it("busy agent is skipped with a warning while the rest of the batch proceeds", { timeout: 20_000 }, async () => {
    const calls: string[] = [];
    let releaseBeta: () => void = () => {};
    const executor = vi.fn(async (req: any) => {
      calls.push(req.agent.id);
      if (req.agent.id === "agent-beta") {
        await new Promise<void>((resolve) => {
          releaseBeta = resolve;
        });
      } else {
        await sleep(40);
      }
      return {
        requestId: req.requestId,
        agentId: req.agent.id,
        channelId: req.channelId,
        finalResponse: `done-${req.agent.id}`,
        runtimeEvents: [],
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        status: "completed",
      };
    });
    const harness = await setup({}, { executeRun: executor as any });
    try {
      const connect = connectOf(harness);
      harness.setChannelOverride(async (id: string) => (id === "chB1" ? { id: "chB1", name: "busy" } : null));
      seedAgent(harness.store, "agent-beta", "Beta");
      seedAgent(harness.store, "agent-gamma", "Gamma");

      const { key } = await seedKey(harness);
      const session = await connect({ auth: { key } });
      expect(session.error).toBeUndefined();

      session.client.emit("user:message", { channelId: "chB1", content: "@Beta hold" });
      await waitFor(() => harness.socketsInternals.activeRuns().some((r) => r.key === "chB1:agent-beta"));

      session.client.emit("user:message", { channelId: "chB1", content: "@Beta @Gamma go" });

      await waitFor(() => calls.filter((id) => id === "agent-gamma").length === 1);
      await waitFor(() =>
        harness.store.messages.some(
          (m) => typeof m.content === "string" && m.content.includes("already running"),
        ),
      );

      expect(calls.filter((id) => id === "agent-beta")).toHaveLength(1);
      const betaSignal = harness.socketsInternals.activeRuns().find((r) => r.key === "chB1:agent-beta");
      expect(betaSignal?.controller.signal.aborted).toBe(false);

      releaseBeta();
      await waitFor(() => harness.socketsInternals.activeRuns().length === 0);
    } finally {
      releaseBeta();
      await sleep(50);
      await harness.cleanup();
      activeHarness = null;
    }
  });
});

/**
 * TG-1 / SH-007: with NO deps.executeRun stub, dispatch must run the executor
 * inside the workspace's ALS handle (executeRunScoped → dbForWorkspace →
 * runWithDb). The fake DB (test-setup.ts) hands out per-workspace handles
 * carrying __workspaceMarker, and the opt-in fake ALS makes a bare getDb()
 * inside the bound scope resolve the bound handle. The executor spy is
 * installed AFTER setup()'s vi.resetModules() so it lands on the same fresh
 * runtime-gate instance the socket server holds (executeRun reads
 * runtimeGate.execute at call time).
 */
describe("TG-1 · tenant scope of socket run execution (XD-016/ART-2)", () => {
  async function setupScopedHarness() {
    process.env.__SOCKET_FAKE_DB__ = "1";
    // NO deps: the real executeRunScoped wrap must run (no stub short-circuit).
    const harness = await setup();
    const databaseModule = await import("../config/database.js");
    const runtimeModule = await import("../../Runtime/runtime-gate.js");
    const socketTestDb = (databaseModule as any).__socketTestDb as {
      setFakeAls(enabled: boolean): void;
      setWorkspaceDbResolver(fn: ((workspaceId: string) => Promise<unknown> | unknown) | null): void;
      lastBoundDb: unknown;
      boundCalls: unknown[];
    };
    // Opt-in fake ALS: a bare getDb() inside runWithDb's scope must resolve
    // the bound handle, not a fresh unmarked fake.
    socketTestDb.setFakeAls(true);

    const markers: Array<string | undefined> = [];
    const seenWorkspaces: Array<string | undefined> = [];
    const executeSpy = vi.spyOn(runtimeModule.runtimeGate, "execute");
    executeSpy.mockImplementation(async (req: any) => {
      seenWorkspaces.push(req.workspaceId);
      markers.push((databaseModule.getDb() as any).__workspaceMarker);
      return {
        requestId: req.requestId ?? "tg1",
        agentId: req.agent.id,
        channelId: req.channelId,
        finalResponse: "done",
        runtimeEvents: [],
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        status: "completed",
      } as any;
    });
    return { harness, socketTestDb, markers, seenWorkspaces, executeSpy };
  }

  it("bound: a ws-a channel runs the executor inside the ws-a handle", { timeout: 20_000 }, async () => {
    const { harness, socketTestDb, markers, seenWorkspaces } = await setupScopedHarness();
    const connect = connectOf(harness);
    harness.setChannelOverride(async (id: string) =>
      id === "ch-a" ? { id: "ch-a", name: "scoped", workspaceId: "ws-a" } : null);
    seedAgent(harness.store, "agent-scope", "Scoped");

    const { key } = await seedKey(harness);
    const session = await connect({ auth: { key } });
    expect(session.error).toBeUndefined();

    session.client.emit("user:message", { channelId: "ch-a", content: "@Scoped go" });

    await waitFor(() => markers.length === 1);
    expect(seenWorkspaces[0]).toBe("ws-a");
    // A bare getDb() read inside the executor resolved the bound ws-a handle.
    expect(markers[0]).toBe("ws-a");
    expect((socketTestDb.lastBoundDb as any)?.__workspaceMarker).toBe("ws-a");
  });

  it("default-bound: a channel without a workspace binds the default handle", { timeout: 20_000 }, async () => {
    const { harness, markers, seenWorkspaces } = await setupScopedHarness();
    const connect = connectOf(harness);
    harness.setChannelOverride(async (id: string) =>
      id === "ch-def" ? { id: "ch-def", name: "general" } : null);
    seedAgent(harness.store, "agent-scope", "Scoped");

    const { key } = await seedKey(harness);
    const session = await connect({ auth: { key } });
    expect(session.error).toBeUndefined();

    session.client.emit("user:message", { channelId: "ch-def", content: "@Scoped go" });

    await waitFor(() => markers.length === 1);
    // Legacy channel (no workspaceId): the socket identity's unscoped
    // "default" placeholder still binds a handle — never a bare execute.
    expect(seenWorkspaces[0]).toBe("default");
    expect(markers[0]).toBe("default");
  });

  it("resolver-null: degrades to the unscoped executor with one structured warn (TG-3/SH-005)", { timeout: 20_000 }, async () => {
    const { harness, socketTestDb, markers, seenWorkspaces } = await setupScopedHarness();
    const warns = captureWarns();
    try {
      // Local-only/unknown workspace: the record resolver yields null, so the
      // wrap is skipped and the executor runs unbound (intended degradation).
      socketTestDb.setWorkspaceDbResolver(() => null);
      const connect = connectOf(harness);
      harness.setChannelOverride(async (id: string) =>
        id === "ch-a" ? { id: "ch-a", name: "scoped", workspaceId: "ws-a" } : null);
      seedAgent(harness.store, "agent-scope", "Scoped");

      const { key } = await seedKey(harness);
      const session = await connect({ auth: { key } });
      expect(session.error).toBeUndefined();

      session.client.emit("user:message", { channelId: "ch-a", content: "@Scoped go" });

      await waitFor(() => markers.length === 1);
      await waitFor(() => warns.entries.length === 1);
      expect(seenWorkspaces[0]).toBe("ws-a");
      expect(markers[0]).toBeUndefined();
      expect(socketTestDb.boundCalls).toHaveLength(0);
      expect(socketTestDb.lastBoundDb).toBeNull();
      // SH-005: the silent degrade now records exactly one structured warn.
      expect(warns.entries).toHaveLength(1);
      expect(warns.entries[0]).toMatchObject({
        stage: "socket.run.scope_degraded",
        workspaceId: "ws-a",
        reason: "resolver_null",
      });
    } finally {
      warns.restore();
    }
  });

  it("resolver-throw (record-only workspace): degrades unscoped with the NO_DATABASE reason in the warn (TG-3/SH-005)", { timeout: 20_000 }, async () => {
    const { harness, socketTestDb, markers } = await setupScopedHarness();
    const warns = captureWarns();
    try {
      // SH-005 repro: dbForWorkspace throws for a record-only workspace.
      socketTestDb.setWorkspaceDbResolver(() => {
        throw Object.assign(new Error("NO_DATABASE: workspace ws-a is local-only"), { code: "NO_DATABASE" });
      });
      const connect = connectOf(harness);
      harness.setChannelOverride(async (id: string) =>
        id === "ch-a" ? { id: "ch-a", name: "scoped", workspaceId: "ws-a" } : null);
      seedAgent(harness.store, "agent-scope", "Scoped");

      const { key } = await seedKey(harness);
      const session = await connect({ auth: { key } });
      expect(session.error).toBeUndefined();

      session.client.emit("user:message", { channelId: "ch-a", content: "@Scoped go" });

      await waitFor(() => markers.length === 1);
      await waitFor(() => warns.entries.length === 1);
      expect(markers[0]).toBeUndefined();
      expect(socketTestDb.boundCalls).toHaveLength(0);
      expect(warns.entries).toHaveLength(1);
      expect(warns.entries[0]).toMatchObject({
        stage: "socket.run.scope_degraded",
        workspaceId: "ws-a",
        reason: "NO_DATABASE: workspace ws-a is local-only",
      });
    } finally {
      warns.restore();
    }
  });
});

/**
 * AP-009 regression (fix-approvals-micro-005-009): approval:decide /
 * approval:list called approvalGate outside any runWithDb scope, so a bare
 * getDb() inside the gate resolved the global pool — in split-DB deployments
 * a socket decide hit the wrong database (not_found / cross-tenant) and list
 * came back empty. The handlers must now run inside the socket's workspace
 * handle (socket.data.workspaceId), mirroring executeRunScoped's discipline.
 *
 * Repro shape: fake ALS + marked per-workspace handles (same seams as TG-1).
 * The gate spies record which handle a bare getDb() resolves during the call:
 * before the fix that is an unmarked global fake; after it must be "ws-a".
 */
describe("AP-009 · socket approval handlers run in the socket's workspace scope", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function setupApprovalHarness() {
    process.env.__SOCKET_FAKE_DB__ = "1";
    const harness = await setup();
    const databaseModule = await import("../config/database.js");
    const approvalModule = await import("../../Approvals/approval-gate.js");
    const socketTestDb = (databaseModule as any).__socketTestDb as {
      setFakeAls(enabled: boolean): void;
      lastBoundDb: unknown;
      boundCalls: unknown[];
    };
    socketTestDb.setFakeAls(true);
    return { harness, databaseModule, approvalModule, socketTestDb };
  }

  it("decide + list resolve the workspace handle when the socket joined a workspace", { timeout: 20_000 }, async () => {
    const { harness, databaseModule, approvalModule, socketTestDb } = await setupApprovalHarness();
    seedWorkspace(harness, "ws-a");

    const getByIdMarkers: Array<string | undefined> = [];
    const decideMarkers: Array<string | undefined> = [];
    const listMarkers: Array<string | undefined> = [];
    vi.spyOn(approvalModule.approvalGate, "getById").mockImplementation(async (id: string) => {
      getByIdMarkers.push((databaseModule.getDb() as any).__workspaceMarker);
      return { id, runId: "run-ap009", toolName: "execute_bash", status: "pending", scope: null, riskClass: "general", requestedBy: "agent", decidedBy: null, expiresAt: null, argsPreview: null, createdAt: new Date(), decidedAt: null } as never;
    });
    vi.spyOn(approvalModule.approvalGate, "decide").mockImplementation(async (id: string) => {
      decideMarkers.push((databaseModule.getDb() as any).__workspaceMarker);
      return { id, runId: "run-ap009", toolName: "execute_bash", status: "approved", scope: null, riskClass: "general", requestedBy: "agent", decidedBy: "apikey:k1", expiresAt: null, argsPreview: null, createdAt: new Date(), decidedAt: new Date() } as never;
    });
    vi.spyOn(approvalModule.approvalGate, "listByRun").mockImplementation(async () => {
      listMarkers.push((databaseModule.getDb() as any).__workspaceMarker);
      return [] as never;
    });

    const connect = connectOf(harness);
    const { key } = await seedKey(harness);
    const session = await connect({ auth: { key } });
    expect(session.error).toBeUndefined();

    session.client.emit("workspace:join", { workspaceId: "ws-a" });
    await waitFor(() => harness.io.sockets.adapter.rooms.has(workspaceRoomOf("ws-a")));

    session.client.emit("approval:decide", { approvalId: "ap-009", decision: "approved" });
    await waitFor(() => decideMarkers.length === 1);
    expect(getByIdMarkers[0]).toBe("ws-a");
    expect(decideMarkers[0]).toBe("ws-a");

    session.client.emit("approval:list", { runId: "run-ap009" });
    await waitFor(() => listMarkers.length === 1);
    expect(listMarkers[0]).toBe("ws-a");

    // The bound handle is the ws-a workspace fake, never the global pool.
    expect((socketTestDb.lastBoundDb as any)?.__workspaceMarker).toBe("ws-a");
  });
});

describe("W2-A · socket hardening (SEC-01/SEC-03/SEC-06/SEC-09/SEC-12/BUG-06/BUG-08)", () => {
  it("SEC-01: denies keyless loopback handshake carrying proxy forwarding headers", { timeout: 20_000 }, async () => {
    const harness = await setup();
    const connect = connectOf(harness);

    const xffDenied = await connect({ extraHeaders: { "x-forwarded-for": "203.0.113.7" } });
    expect(xffDenied.error).toBeDefined();
    expect(xffDenied.error?.message).toBe("Unauthorized");

    const fwdDenied = await connect({ extraHeaders: { forwarded: "for=203.0.113.7" } });
    expect(fwdDenied.error).toBeDefined();
    expect(fwdDenied.error?.message).toBe("Unauthorized");

    // A valid API key still authenticates behind a proxy.
    const { key } = await seedKey(harness, "proxied-key");
    const keyedOk = await connect({
      auth: { key },
      extraHeaders: { "x-forwarded-for": "203.0.113.7" },
    });
    expect(keyedOk.error).toBeUndefined();
  });

  it("BUG-06: rejects null and invalid-type user:message via error/ack without polluting history", { timeout: 20_000 }, async () => {
    const harness = await setup();
    const connect = connectOf(harness);
    harness.setChannelOverride(async (id: string) => (id === "chZod" ? { id: "chZod", name: "zod" } : null));

    const { key } = await seedKey(harness);
    const session = await connect({ auth: { key } });
    expect(session.error).toBeUndefined();

    const errors: Array<{ code?: string; message?: string }> = [];
    session.client.on("error" as any, (payload: any) => errors.push(payload));

    const ackResponse = await new Promise<any>((resolve) => {
      session.client.emit("user:message", null as any, (res: any) => resolve(res));
    });
    expect(ackResponse).toMatchObject({ ok: false, code: "invalid_payload" });

    session.client.emit("user:message", { channelId: "chZod", content: 123 } as any);
    session.client.emit("user:message", { channelId: 42, content: "bad" } as any);
    session.client.emit("channel:join", null as any);
    session.client.emit("user:cancel", null as any);
    session.client.emit("run:resume", null as any);

    await waitFor(() => errors.length >= 6);
    expect(errors.filter((e) => e.code === "invalid_payload").length).toBe(5);
    expect(errors.some((e) => e.code === "invalid_run_id")).toBe(true);
    await sleep(150);
    expect(harness.store.messages).toHaveLength(0);
  });

  it("SEC-03: enforces Screen-Lock PIN on workspace:join, channel:join, and user:message", { timeout: 20_000 }, async () => {
    const harness = await setup();
    const connect = connectOf(harness);
    const { pinGate } = await import("../auth/pin-gate.js");

    const lockedHash = pinGate.hashScreenLockPin("4321");
    pinGate.setWorkspacePinResolver(async (wsId) => (wsId === "ws-locked" ? lockedHash : null));

    seedWorkspace(harness, "ws-locked");
    seedWorkspace(harness, "ws-open");
    harness.setChannelOverride(async (id: string) => {
      if (id === "ch-locked") return { id: "ch-locked", name: "locked", workspaceId: "ws-locked" };
      if (id === "ch-open") return { id: "ch-open", name: "open", workspaceId: "ws-open" };
      return null;
    });

    const { key } = await seedKey(harness);
    const noPin = await connect({ auth: { key } });
    expect(noPin.error).toBeUndefined();

    const noPinErrors: Array<{ code?: string }> = [];
    noPin.client.on("error" as any, (payload: any) => noPinErrors.push(payload));

    noPin.client.emit("workspace:join", { workspaceId: "ws-locked" });
    await waitFor(() => noPinErrors.length >= 1);
    expect(noPinErrors[0].code).toBe("pin_required");
    expect(harness.io.sockets.adapter.rooms.has(workspaceRoomOf("ws-locked"))).toBe(false);

    noPin.client.emit("channel:join", { channelId: "ch-locked" });
    await waitFor(() => noPinErrors.length >= 2);
    expect(noPinErrors[1].code).toBe("pin_required");
    expect(harness.io.sockets.adapter.rooms.has(roomOf("ws-locked", "ch-locked"))).toBe(false);

    noPin.client.emit("user:message", { channelId: "ch-locked", content: "blocked without pin" });
    await waitFor(() => noPinErrors.length >= 3);
    expect(noPinErrors[2].code).toBe("pin_required");
    expect(harness.store.messages).toHaveLength(0);

    // Unlocked workspace continues to allow joins without a PIN.
    noPin.client.emit("channel:join", { channelId: "ch-open" });
    await waitFor(() => harness.io.sockets.adapter.rooms.has(roomOf("ws-open", "ch-open")));

    // Valid PIN via handshake auth.pin unlocks workspace:join, channel:join, and user:message.
    const withAuthPin = await connect({ auth: { key, pin: "4321" } });
    expect(withAuthPin.error).toBeUndefined();
    withAuthPin.client.emit("workspace:join", { workspaceId: "ws-locked" });
    await waitFor(() => harness.io.sockets.adapter.rooms.has(workspaceRoomOf("ws-locked")));
    withAuthPin.client.emit("channel:join", { channelId: "ch-locked" });
    await waitFor(() => harness.io.sockets.adapter.rooms.has(roomOf("ws-locked", "ch-locked")));
    withAuthPin.client.emit("user:message", { channelId: "ch-locked", content: "unlocked message" });
    const stored = await waitFor(() => harness.store.messages.find((m) => m.channelId === "ch-locked"));
    expect(stored.content).toBe("unlocked message");

    // Valid PIN via x-pin header also unlocks.
    const withHeaderPin = await connect({ auth: { key }, extraHeaders: { "x-pin": "4321" } });
    expect(withHeaderPin.error).toBeUndefined();
    withHeaderPin.client.emit("workspace:join", { workspaceId: "ws-locked" });
    await waitFor(() => (harness.io.sockets.adapter.rooms.get(workspaceRoomOf("ws-locked"))?.size ?? 0) === 2);
  });

  it("SEC-06 / BUG-08: denies cross-workspace user:message & user:cancel and uses entry.agentId on cancel", { timeout: 20_000 }, async () => {
    const hang = makeHangingExecutor();
    const harness = await setup({}, { executeRun: hang.executor as any });
    try {
      const connect = connectOf(harness);
      seedWorkspace(harness, "ws-a");
      seedWorkspace(harness, "ws-b");
      harness.setChannelOverride(async (id: string) => {
        if (id === "thread:123") return { id: "thread:123", name: "b-thread", workspaceId: "ws-b" };
        if (id === "ch-a") return { id: "ch-a", name: "a-chan", workspaceId: "ws-a" };
        return null;
      });
      seedAgent(harness.store, "ws-b:default-assistant", "Target");

      const { key } = await seedKey(harness);
      const sessionA = await connect({ auth: { key } });
      const sessionB = await connect({ auth: { key } });
      expect(sessionA.error).toBeUndefined();
      expect(sessionB.error).toBeUndefined();

      sessionA.client.emit("workspace:join", { workspaceId: "ws-a" });
      sessionB.client.emit("workspace:join", { workspaceId: "ws-b" });
      await waitFor(() =>
        harness.io.sockets.adapter.rooms.has(workspaceRoomOf("ws-a")) &&
        harness.io.sockets.adapter.rooms.has(workspaceRoomOf("ws-b")),
      );

      // Start an active run in ws-b on a colon-containing channelId and agentId.
      sessionB.client.emit("user:message", { channelId: "thread:123", content: "@Target run in b" });
      await waitFor(() => hang.calls.length === 1);

      const statusEvents: string[] = [];
      harness.broker.on("agent:status", undefined, (ev) => {
        statusEvents.push(ev.payload.agentId);
      });

      const errorsA: Array<{ code?: string }> = [];
      sessionA.client.on("error" as any, (payload: any) => errorsA.push(payload));

      // Cross-workspace user:message must be denied before joining or persisting.
      sessionA.client.emit("user:message", { channelId: "thread:123", content: "@Target spoof" });
      await waitFor(() => errorsA.length >= 1);
      expect(errorsA[0].code).toBe("channel_forbidden");
      expect(
        harness.store.messages.some((m) => m.content === "@Target spoof"),
      ).toBe(false);

      // Cross-workspace user:cancel must be denied without aborting ws-b's run.
      sessionA.client.emit("user:cancel", { channelId: "thread:123" });
      await waitFor(() => errorsA.length >= 2);
      expect(errorsA[1].code).toBe("channel_forbidden");
      expect(hang.signals[0].aborted).toBe(false);

      // Same-workspace user:cancel aborts and emits full entry.agentId ("ws-b:default-assistant").
      sessionB.client.emit("user:cancel", { channelId: "thread:123" });
      await waitFor(() => hang.signals[0].aborted === true);
      await waitFor(() => statusEvents.includes("ws-b:default-assistant"));
      expect(statusEvents).not.toContain("123");
    } finally {
      hang.releaseAll();
      await sleep(50);
      await harness.cleanup();
      activeHarness = null;
    }
  });

  it("SEC-12: sanitizes workspace rootPath to basename in runtime:snapshot", { timeout: 20_000 }, async () => {
    const harness = await setup();
    const connect = connectOf(harness);
    const registryFile = join(harness.localDir, "workspaces.json");
    writeFileSync(
      registryFile,
      JSON.stringify({
        workspaces: [
          {
            id: "ws-snap",
            name: "Snap Workspace",
            icon: "📁",
            databaseUrl: "",
            rootPath: "/Users/alice/private-host/alpha-workspace",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      }),
      "utf8",
    );

    const { key } = await seedKey(harness);
    const snapshots: any[] = [];
    const client = io(`http://127.0.0.1:${harness.port}`, {
      auth: { key },
      transports: ["websocket"],
      reconnection: false,
      timeout: 5000,
    });
    client.on("runtime:snapshot" as any, (snap: any) => snapshots.push(snap));

    try {
      await waitFor(() => snapshots.length >= 1);
      const ws = snapshots[0].workspaces.find((w: any) => w.id === "ws-snap");
      expect(ws).toBeDefined();
      expect(ws.rootPath).toBe("alpha-workspace");
      expect(ws.rootPath).not.toContain("/Users/alice");
    } finally {
      client.disconnect();
    }
  });

  it("denies viewer API keys on user:message and user:cancel", { timeout: 20_000 }, async () => {
    const harness = await setup();
    const connect = connectOf(harness);
    const { key } = await harness.apiKeyService.createApiKey({ label: "viewer-sock", role: "viewer" });
    const { client, error } = await connect({ auth: { key } });
    expect(error).toBeUndefined();

    const errors: Array<{ code?: string; message?: string }> = [];
    client.on("error" as any, (payload: any) => errors.push(payload));

    client.emit("user:message", { channelId: "ch-1", content: "hello" });
    await waitFor(() => errors.length >= 1);
    expect(errors[0].code).toBe("forbidden");

    client.emit("user:cancel", { channelId: "ch-1" });
    await waitFor(() => errors.length >= 2);
    expect(errors[1].code).toBe("forbidden");
  });

  it("denies cross-workspace approval:list and approval:decide", { timeout: 20_000 }, async () => {
    const harness = await setup();
    const connect = connectOf(harness);
    seedWorkspace(harness, "ws-a");
    const { key } = await seedKey(harness, "ap-ws-op");
    const { client, error } = await connect({ auth: { key } });
    expect(error).toBeUndefined();

    client.emit("workspace:join" as any, { workspaceId: "ws-a" });
    await waitFor(() => harness.io.sockets.adapter.rooms.has(workspaceRoomOf("ws-a")));

    const { runsGate } = await import("../../Runs/runs-gate.js");
    const { approvalGate } = await import("../../Approvals/approval-gate.js");
    const runSpy = vi.spyOn(runsGate, "getById").mockResolvedValue({
      id: "run-b",
      workspaceId: "ws-b",
      channelId: "ch-b",
      agentId: "ag-b",
    } as any);
    const apSpy = vi.spyOn(approvalGate, "getById").mockResolvedValue({
      id: "ap-b",
      runId: "run-b",
      status: "pending",
      toolName: "shell",
      riskClass: "high",
    } as any);

    const errors: Array<{ code?: string; message?: string }> = [];
    client.on("error" as any, (payload: any) => errors.push(payload));

    try {
      client.emit("approval:list" as any, { runId: "run-b" });
      await waitFor(() => errors.length >= 1);
      expect(errors[0]).toMatchObject({ code: "forbidden", message: "cross_workspace_denied" });

      client.emit("approval:decide" as any, { approvalId: "ap-b", decision: "approved" });
      await waitFor(() => errors.length >= 2);
      expect(errors[1]).toMatchObject({ code: "forbidden", message: "cross_workspace_denied" });
    } finally {
      runSpy.mockRestore();
      apSpy.mockRestore();
    }
  });
});
