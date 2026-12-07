import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const socketMocks = vi.hoisted(() => ({
  handlers: {} as Record<string, (...args: any[]) => any>,
  emitChannelJoin: vi.fn(),
  emitChannelLeave: vi.fn(),
  emitWorkspaceLeave: vi.fn(),
}));

vi.mock("../src/config/socket", () => ({
  socket: {
    on: (ev: string, fn: (...args: any[]) => any) => {
      socketMocks.handlers[ev] = fn;
    },
    off: () => {},
    emit: () => {},
    connect: () => {},
    disconnect: () => ({ connect: () => {} }),
  },
  emitChannelJoin: socketMocks.emitChannelJoin,
  emitChannelLeave: socketMocks.emitChannelLeave,
  emitWorkspaceLeave: socketMocks.emitWorkspaceLeave,
  refreshSocketPin: () => {},
}));

import { setActiveApiKey, setActivePin, setActiveWorkspaceId } from "../src/api/client";
import { applyDeepLink } from "../src/config/deep-link";
import { setPin } from "../src/config/pin";
import { useCrowdOSStore } from "./crowd-os-store";

function makeLocalStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => (data.has(key) ? data.get(key)! : null),
    setItem: (key: string, value: string) => {
      data.set(key, String(value));
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    clear: () => {
      data.clear();
    },
  };
}

function jsonRes(ok: boolean, status: number, body: unknown) {
  return {
    ok,
    status,
    json: async () => body,
    clone: () => ({ json: async () => body }),
  };
}

const WS_SEED = {
  id: "ws-seed",
  name: "Seed Workspace",
  icon: "crow-indigo-circle",
  database: { configured: false },
  categories: [],
  channels: [{ id: "ch-general", name: "general" }],
  createdAt: "2026-01-01T00:00:00.000Z",
};

beforeEach(() => {
  vi.unstubAllGlobals();
  socketMocks.emitChannelJoin.mockClear();
  socketMocks.emitChannelLeave.mockClear();
  socketMocks.emitWorkspaceLeave.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("429 resilience and fetchWorkspaces coalescing", () => {
  it("preserves cached workspaces on 429 rate-limit errors", async () => {
    const ls = makeLocalStorage({
      crowdos_workspaces: JSON.stringify([WS_SEED]),
      crowdos_active_workspace: "ws-seed",
    });
    vi.stubGlobal("localStorage", ls);

    useCrowdOSStore.setState({
      workspaces: [WS_SEED as any],
      activeWorkspaceId: "ws-seed",
      activeChannelId: "ch-general",
    } as any);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonRes(false, 429, { message: "Too many requests" })),
    );

    await useCrowdOSStore.getState().fetchWorkspaces();

    const state = useCrowdOSStore.getState();
    expect(state.workspaces).toHaveLength(1);
    expect(state.workspaces[0].id).toBe("ws-seed");
    expect(ls.getItem("crowdos_workspaces")).toBeTruthy();

    // Also preserve cached list when already on Portal (activeWorkspaceId === null)
    useCrowdOSStore.setState({ activeWorkspaceId: null } as any);
    await useCrowdOSStore.getState().fetchWorkspaces();
    expect(useCrowdOSStore.getState().workspaces).toHaveLength(1);
    expect(useCrowdOSStore.getState().workspaceError).toMatch(/Too many requests/);
  });

  it("coalesces concurrent in-flight fetchWorkspaces calls", async () => {
    useCrowdOSStore.setState({ workspaces: [], activeWorkspaceId: null } as any);

    let workspaceGets = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = typeof input === "string" ? input : String((input as Request).url ?? input);
        if (url.includes("/api/workspaces")) {
          workspaceGets += 1;
          await gate;
          return jsonRes(true, 200, [WS_SEED]);
        }
        return jsonRes(true, 200, []);
      }),
    );

    const p1 = useCrowdOSStore.getState().fetchWorkspaces();
    const p2 = useCrowdOSStore.getState().fetchWorkspaces();
    release();
    await Promise.all([p1, p2]);

    expect(workspaceGets).toBe(1);
  });
});

describe("fetchGapAndDigest headers, status/to counters, and concurrent replay", () => {
  it("sends x-workspace-id, x-pin, and x-api-key headers, joins immediately, reads payload.to, and runs jobsOnly concurrently", async () => {
    setPin("");
    setActiveWorkspaceId("ws-gap");
    setActivePin("4321");
    setActiveApiKey("secret-api-key");

    useCrowdOSStore.setState({
      workspaces: [
        {
          id: "ws-gap",
          name: "Gap WS",
          icon: "crow-indigo-circle",
          categories: [],
          channels: [
            { id: "ch-1", name: "general" },
            { id: "ch-2", name: "ops" },
            { id: "ch-3", name: "build" },
          ],
          createdAt: "2026-01-01T00:00:00.000Z",
        } as any,
      ],
      activeWorkspaceId: "ws-gap",
      activeChannelId: "ch-1",
      jobsByRun: {},
      reconnectDigest: null,
    } as any);

    const capturedHeaders: Record<string, Record<string, string>> = {};
    const pendingResolvers: Record<string, () => void> = {};

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = typeof input === "string" ? input : String((input as Request).url ?? input);
        const match = url.match(/channelId=([^&]+)/);
        const ch = match ? decodeURIComponent(match[1]) : "";
        capturedHeaders[ch] = Object.fromEntries(new Headers(init?.headers).entries());

        await new Promise<void>((resolve) => {
          pendingResolvers[ch] = resolve;
        });

        if (ch === "ch-2") {
          throw new Error("ch-2 transient failure");
        }
        if (ch === "ch-1") {
          return jsonRes(true, 200, {
            channelId: "ch-1",
            lastSeq: 10,
            events: [
              {
                seq: 10,
                type: "run.status_changed",
                payload: { runId: "run-1", channelId: "ch-1", to: "completed" },
                createdAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          });
        }
        return jsonRes(true, 200, {
          channelId: "ch-3",
          lastSeq: 5,
          events: [
            {
              seq: 5,
              type: "run.status_changed",
              payload: { runId: "run-3", channelId: "ch-3", to: "running" },
              createdAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        });
      }),
    );

    socketMocks.handlers["disconnect"]();
    const connectDone = socketMocks.handlers["connect"]();

    // Channel join must fire immediately without blocking on the 3 gap fetches.
    expect(socketMocks.emitChannelJoin).toHaveBeenCalledWith("ch-1", "ws-gap");

    await new Promise((r) => setTimeout(r, 0));
    expect(Object.keys(pendingResolvers).sort()).toEqual(["ch-1", "ch-2", "ch-3"]);

    for (const ch of ["ch-1", "ch-2", "ch-3"]) {
      expect(capturedHeaders[ch]["x-workspace-id"]).toBe("ws-gap");
      expect(capturedHeaders[ch]["x-pin"]).toBe("4321");
      expect(capturedHeaders[ch]["x-api-key"]).toBe("secret-api-key");
      pendingResolvers[ch]();
    }

    await connectDone;

    const state = useCrowdOSStore.getState();
    expect(state.reconnectDigest?.message).toContain("1 run finished");
    expect(state.jobsByRun["run-3"]?.status).toBe("running");

    // Verify decoupled deep-link registration works via applyDeepLink
    await applyDeepLink({ view: "telemetry" });
    expect(useCrowdOSStore.getState().rightPanelView).toBe("telemetry");
  });
});

describe("cold start, leave reload, and hash hydration", () => {
  it("keeps activeWorkspaceId null when crowdos_active_workspace is null and hash has no workspace", { timeout: 15_000 }, async () => {
    const replaceState = vi.fn();
    const pushState = vi.fn();
    const ls = makeLocalStorage({
      crowdos_workspaces: JSON.stringify([WS_SEED]),
    });
    vi.stubGlobal("localStorage", ls);
    vi.stubGlobal("window", { location: { hash: "", pathname: "/", search: "" } });
    vi.stubGlobal("history", { replaceState, pushState });

    vi.resetModules();
    const { useCrowdOSStore: freshStore } = await import("./crowd-os-store");

    const state = freshStore.getState();
    expect(state.activeWorkspaceId).toBeNull();
    expect(state.activeChannelId).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();
    expect(pushState).not.toHaveBeenCalled();
  });

  it("stays at activeWorkspaceId null on reload after leaveWorkspace", { timeout: 15_000 }, async () => {
    const ls = makeLocalStorage({
      crowdos_workspaces: JSON.stringify([WS_SEED]),
      crowdos_active_workspace: "ws-seed",
      crowdos_active_channel: "ch-general",
    });
    const loc = { hash: "#ws-seed/ch-general", pathname: "/", search: "" };
    const pushState = vi.fn((_state: unknown, _title: string, url?: string) => {
      if (typeof url === "string") {
        const hashIdx = url.indexOf("#");
        loc.hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
      }
    });
    vi.stubGlobal("localStorage", ls);
    vi.stubGlobal("window", { location: loc, history: { pushState } });
    vi.stubGlobal("history", { replaceState: vi.fn(), pushState });

    vi.resetModules();
    let storeMod = await import("./crowd-os-store");
    expect(storeMod.useCrowdOSStore.getState().activeWorkspaceId).toBe("ws-seed");

    storeMod.useCrowdOSStore.getState().leaveWorkspace();
    expect(ls.getItem("crowdos_active_workspace")).toBeNull();
    expect(loc.hash).toBe("");

    // Simulate reload after leaveWorkspace
    vi.resetModules();
    storeMod = await import("./crowd-os-store");
    expect(storeMod.useCrowdOSStore.getState().activeWorkspaceId).toBeNull();
    expect(storeMod.useCrowdOSStore.getState().activeChannelId).toBeNull();
  });

  it("hydrates hash workspace and channel messages on reload instead of leaving #general empty", { timeout: 15_000 }, async () => {
    const ls = makeLocalStorage();
    vi.stubGlobal("localStorage", ls);
    vi.stubGlobal("window", { location: { hash: "#ws-hash/ch-general", pathname: "/", search: "" } });
    vi.stubGlobal("history", { replaceState: vi.fn(), pushState: vi.fn() });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = typeof input === "string" ? input : String((input as Request).url ?? input);
        if (url.includes("/api/workspaces")) {
          return jsonRes(true, 200, [
            {
              id: "ws-hash",
              name: "Hash Workspace",
              icon: "crow-indigo-circle",
              database: { configured: false },
              createdAt: "2026-01-01T00:00:00.000Z",
            },
          ]);
        }
        if (url.includes("/api/channels/ch-general/messages")) {
          return jsonRes(true, 200, {
            messages: [
              {
                id: "m-hydrated",
                channelId: "ch-general",
                authorId: "user-1",
                authorName: "Operator",
                authorType: "user",
                content: "Restored message from server",
                timestamp: "2026-01-01T00:00:00.000Z",
                sequenceNumber: 1,
              },
            ],
            cursor: null,
          });
        }
        if (url.endsWith("/api/channels")) {
          return jsonRes(true, 200, [
            { id: "ch-other", name: "other", categoryId: null },
            { id: "ch-general", name: "general", categoryId: null },
          ]);
        }
        return jsonRes(true, 200, []);
      }),
    );

    vi.resetModules();
    const { useCrowdOSStore: freshStore } = await import("./crowd-os-store");
    expect(freshStore.getState().activeWorkspaceId).toBe("ws-hash");

    await freshStore.getState().fetchWorkspaces();

    const state = freshStore.getState();
    expect(state.activeChannelId).toBe("ch-general");
    expect(state.messages.map((m) => m.content)).toEqual(["Restored message from server"]);
  });
});

describe("Stage 3: stream finalization metadata preservation & pending approval hydration", () => {
  it("preserves runId/runtimeType/rolledBackFrom on final message:new when monologue exists and ignores tool-result monologue rows", async () => {
    vi.stubGlobal("localStorage", makeLocalStorage());
    vi.resetModules();
    const { useCrowdOSStore: freshStore } = await import("./crowd-os-store");
    freshStore.setState({
      workspaces: [WS_SEED as any],
      activeWorkspaceId: "ws-seed",
      activeChannelId: "ch-general",
      messages: [],
    } as any);

    const onMessageNew = socketMocks.handlers["message:new"];
    expect(typeof onMessageNew).toBe("function");

    // Step 1 thought
    onMessageNew({
      id: "mono-1",
      channelId: "ch-general",
      workspaceId: "ws-seed",
      authorId: "agent-1",
      authorName: "Scout",
      authorType: "agent",
      isInternalMonologue: true,
      content: "First reasoning step.",
      timestamp: "2026-01-01T00:00:01.000Z",
    });

    // Tool result audit row with isInternalMonologue: true must NOT overwrite monologue
    onMessageNew({
      id: "tool-row-1",
      channelId: "ch-general",
      workspaceId: "ws-seed",
      authorId: "agent-1",
      authorName: "Scout",
      authorType: "agent",
      isInternalMonologue: true,
      content: "🛠️ [Tool Result: read_file]\nfile contents",
      toolCalls: [{ name: "read_file", args: { path: "a.ts" }, result: "file contents" }],
      timestamp: "2026-01-01T00:00:02.000Z",
    });

    // Step 2 thought appends instead of overwriting Step 1
    onMessageNew({
      id: "mono-2",
      channelId: "ch-general",
      workspaceId: "ws-seed",
      authorId: "agent-1",
      authorName: "Scout",
      authorType: "agent",
      isInternalMonologue: true,
      content: "Second reasoning step.",
      timestamp: "2026-01-01T00:00:03.000Z",
    });

    // Final agent message with runId, runtimeType, rolledBackFrom
    onMessageNew({
      id: "final-1",
      channelId: "ch-general",
      workspaceId: "ws-seed",
      authorId: "agent-1",
      authorName: "Scout",
      authorType: "agent",
      isInternalMonologue: false,
      content: "Final answer.",
      metadata: {
        runId: "run-meta-1",
        runtimeType: "agentic",
        rolledBackFrom: "research",
      },
      timestamp: "2026-01-01T00:00:04.000Z",
    });

    const stored = freshStore.getState().messages.find((m) => m.id === "final-1");
    expect(stored?.metadata).toEqual({
      runId: "run-meta-1",
      runtimeType: "agentic",
      rolledBackFrom: "research",
      monologue: "First reasoning step.\n\nSecond reasoning step.",
    });
  });

  it("rehydrates pending approvals on hydratePendingApprovals and socket reconnect", async () => {
    const ls = makeLocalStorage();
    vi.stubGlobal("localStorage", ls);
    vi.resetModules();
    const { useCrowdOSStore: freshStore } = await import("./crowd-os-store");

    freshStore.setState({
      workspaces: [WS_SEED as any],
      activeWorkspaceId: "ws-seed",
      activeChannelId: "ch-general",
      approvalRequests: [],
    } as any);

    const fetchMock = vi.fn(async (input: unknown) => {
      const url = typeof input === "string" ? input : String((input as Request).url ?? input);
      if (url.includes("/api/approvals?status=pending")) {
        return jsonRes(true, 200, {
          status: "pending",
          approvals: [
            {
              id: "apr-pending-1",
              runId: "run-wait-1",
              toolName: "execute_bash",
              argsPreview: { command: "npm install zod" },
              riskClass: "install",
              status: "pending",
              requestedBy: "agent-1",
              scope: "scope-1",
              expiresAt: "2099-01-01T00:00:00.000Z",
              channelId: "ch-general",
              workspaceId: "ws-seed",
            },
          ],
        });
      }
      if (url.includes("/api/runs")) {
        return jsonRes(true, 200, { runs: [], durable: true });
      }
      if (url.includes("/api/channels/ch-general/events")) {
        return jsonRes(true, 200, { events: [], lastSeq: 0 });
      }
      return jsonRes(true, 200, []);
    });
    vi.stubGlobal("fetch", fetchMock);

    // Simulate disconnect -> reconnect
    socketMocks.handlers["disconnect"]?.();
    await socketMocks.handlers["connect"]?.();
    // Flush async microtasks for fire-and-forget hydratePendingApprovals
    await new Promise((r) => setTimeout(r, 20));

    const approvals = freshStore.getState().approvalRequests;
    expect(approvals).toEqual([
      {
        id: "apr-pending-1",
        runId: "run-wait-1",
        tool: "execute_bash",
        argsPreview: { command: "npm install zod" },
        riskClass: "install",
        status: "pending",
        channelId: "ch-general",
        scope: "scope-1",
        expiresAt: "2099-01-01T00:00:00.000Z",
        requestedBy: "agent-1",
      },
    ]);
  });
});

describe("Stage 6B: background stream retention, streamTurnId continuity, tool:output_delta, and persisted toolCalls hydration", () => {
  it("retains background channel stream buffers across channel switches and preserves streamTurnId on finalization", async () => {
    vi.stubGlobal("localStorage", makeLocalStorage());
    vi.resetModules();
    const { useCrowdOSStore: freshStore } = await import("./crowd-os-store");

    freshStore.setState({
      workspaces: [
        {
          ...WS_SEED,
          channels: [
            { id: "ch-a", name: "alpha" },
            { id: "ch-b", name: "beta" },
          ],
        } as any,
      ],
      agents: [{ id: "agent-1", name: "Scout", species: "Crow", level: 1, status: "idle", createdAt: "", lastActive: "" }],
      activeWorkspaceId: "ws-seed",
      activeChannelId: "ch-a",
      messages: [],
    } as any);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonRes(true, 200, { messages: [], cursor: null })),
    );

    // Chunks arrive for background channel ch-b while user is viewing ch-a
    socketMocks.handlers["message:stream"]({
      channelId: "ch-b",
      agentId: "agent-1",
      runId: "run-b-1",
      streamTurnId: "turn-b-stable",
      chunk: "Background delta ",
      isThoughts: false,
      streamed: true,
    });
    socketMocks.handlers["message:stream"]({
      channelId: "ch-b",
      agentId: "agent-1",
      runId: "run-b-1",
      streamTurnId: "turn-b-stable",
      chunk: "preserved.",
      isThoughts: false,
      streamed: true,
    });

    // Wait past coalescer window; ch-a must stay clean
    await new Promise((r) => setTimeout(r, 50));
    expect(freshStore.getState().messages.filter((m) => m.channelId === "ch-a")).toHaveLength(0);

    // Switch to ch-b: retained stream buffer materializes immediately with its streamTurnId
    await freshStore.getState().setActiveChannel("ch-b");
    const liveStreamMsg = freshStore.getState().messages.find((m) => m.id === "stream-agent-1" && m.channelId === "ch-b");
    expect(liveStreamMsg?.content).toBe("Background delta preserved.");
    expect(liveStreamMsg?.streamTurnId).toBe("turn-b-stable");

    // Final message:new replaces stream-* while keeping the exact same streamTurnId key
    socketMocks.handlers["message:new"]({
      id: "persisted-b-1",
      channelId: "ch-b",
      workspaceId: "ws-seed",
      authorId: "agent-1",
      authorName: "Scout",
      authorType: "agent",
      content: "Background delta preserved.",
      streamTurnId: "turn-b-stable",
      metadata: { runId: "run-b-1", runtimeType: "agentic", streamTurnId: "turn-b-stable" },
      timestamp: "2026-01-01T00:00:10.000Z",
    });

    const msgs = freshStore.getState().messages;
    expect(msgs.some((m) => m.id === "stream-agent-1")).toBe(false);
    const persisted = msgs.find((m) => m.id === "persisted-b-1");
    expect(persisted?.streamTurnId).toBe("turn-b-stable");
  });

  it("streams live tool:output_delta onto working tool card, skips legacy <call_tool> scan when native tool:start is active, and replaces output on tool:complete", async () => {
    vi.stubGlobal("localStorage", makeLocalStorage());
    vi.resetModules();
    const { useCrowdOSStore: freshStore } = await import("./crowd-os-store");

    freshStore.setState({
      workspaces: [WS_SEED as any],
      agents: [{ id: "agent-1", name: "Scout", species: "Crow", level: 1, status: "idle", createdAt: "", lastActive: "" }],
      activeWorkspaceId: "ws-seed",
      activeChannelId: "ch-general",
      messages: [],
    } as any);

    socketMocks.handlers["tool:start"]({
      channelId: "ch-general",
      agentId: "agent-1",
      runId: "run-live-1",
      callId: "call-42",
      toolName: "execute_bash",
      input: { command: "echo hi" },
    });

    // Stream chunk mentioning <call_tool> must NOT create a duplicate legacy stream-tool-* card
    socketMocks.handlers["message:stream"]({
      channelId: "ch-general",
      agentId: "agent-1",
      runId: "run-live-1",
      chunk: '<call_tool name="legacy">{"x":1}</call_tool>Working...',
      isThoughts: false,
      streamed: true,
    });

    socketMocks.handlers["tool:output_delta"]({
      channelId: "ch-general",
      agentId: "agent-1",
      runId: "run-live-1",
      callId: "call-42",
      chunk: "line 1\n",
      stream: "stdout",
    });
    socketMocks.handlers["tool:output_delta"]({
      channelId: "ch-general",
      agentId: "agent-1",
      runId: "run-live-1",
      callId: "call-42",
      chunk: "line 2\n",
      stream: "stderr",
    });

    await new Promise((r) => setTimeout(r, 60));

    const workingMessages = freshStore.getState().messages;
    expect(workingMessages.some((m) => m.id === "stream-tool-agent-1")).toBe(false);
    const liveTool = workingMessages.find((m) => m.id === "tool-call-42");
    expect(liveTool?.toolExecution).toMatchObject({
      callId: "call-42",
      name: "execute_bash",
      status: "working",
      output: "line 1\nline 2\n",
      liveStream: "stderr",
    });

    socketMocks.handlers["tool:complete"]({
      channelId: "ch-general",
      agentId: "agent-1",
      runId: "run-live-1",
      callId: "call-42",
      toolName: "execute_bash",
      success: true,
      output: "final output",
      durationMs: 145,
    });

    const completedTool = freshStore.getState().messages.find((m) => m.id === "tool-call-42");
    expect(completedTool?.toolExecution).toMatchObject({
      callId: "call-42",
      status: "success",
      output: "final output",
      durationMs: 145,
    });
  });

  it("hydrates persisted toolCalls rows from /api/channels/:id/messages and projects rolledBackFrom/usage telemetry", async () => {
    vi.stubGlobal("localStorage", makeLocalStorage());
    vi.resetModules();
    const { useCrowdOSStore: freshStore } = await import("./crowd-os-store");

    freshStore.setState({
      workspaces: [WS_SEED as any],
      activeWorkspaceId: "ws-seed",
      activeChannelId: "ch-general",
      messages: [],
    } as any);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = typeof input === "string" ? input : String((input as Request).url ?? input);
        if (url.includes("/api/channels/ch-general/messages")) {
          return jsonRes(true, 200, {
            messages: [
              {
                id: "m-agent-1",
                channelId: "ch-general",
                authorId: "agent-1",
                authorName: "Scout",
                authorType: "agent",
                content: "Done inspecting.",
                toolCalls: [
                  {
                    callId: "call-persisted-1",
                    name: "grep_files",
                    args: { pattern: "foo" },
                    result: "src/a.ts:1:foo",
                    durationMs: 22,
                  },
                ],
                timestamp: "2026-01-01T00:00:05.000Z",
                sequenceNumber: 2,
              },
            ],
            cursor: null,
          });
        }
        return jsonRes(true, 200, {});
      }),
    );

    await freshStore.getState().setActiveChannel("ch-general");
    const msgs = freshStore.getState().messages;
    const toolCard = msgs.find((m) => m.type === "tool_execution");
    expect(toolCard).toBeDefined();
    expect(toolCard?.toolExecution).toMatchObject({
      callId: "call-persisted-1",
      name: "grep_files",
      output: "src/a.ts:1:foo",
      status: "success",
      durationMs: 22,
    });

    // run.status_changed records rolledBackFrom + real usage into jobsByRun & lastResolvedRuntimeByChannel
    socketMocks.handlers["run.status_changed"]({
      runId: "run-rb-1",
      channelId: "ch-general",
      workspaceId: "ws-seed",
      agentId: "agent-1",
      runtimeType: "agentic",
      rolledBackFrom: "research",
      to: "completed",
      usage: { totalTokens: 1250, promptTokens: 900, costUsd: 0.0045 },
    });

    const state = freshStore.getState();
    expect(state.lastResolvedRuntimeByChannel["ch-general"]).toMatchObject({
      runtime: "agentic",
      rolledBackFrom: "research",
      runId: "run-rb-1",
    });
    expect(state.jobsByRun["run-rb-1"]).toMatchObject({
      runtime: "agentic",
      rolledBackFrom: "research",
      tokens: 1250,
      promptTokens: 900,
      cost: 0.0045,
    });
  });
});
