// Audit HIGH-2 regression: Stop must be run-scoped, not channel/agent-scoped.
// The `user:cancel` transport aborts registry targets chosen by `cancelTargets`
// — with a `runId` (bound by the executor via `bindRunId`) it must abort ONLY
// that run, so Stop on a jobs card can never kill unrelated runs sharing the
// channel. Without `runId`/`agentId`, the legacy channel-wide semantics stand.

import { beforeEach, describe, expect, it } from "vitest";
import { activeRuns, beginRun, bindRunId, cancelTargets, endRun, runKey } from "./active-runs.js";

describe("active-runs run-scoped cancel (HIGH-2)", () => {
  beforeEach(() => {
    activeRuns.clear();
  });

  function seed(channelId: string, agentId: string) {
    return beginRun(runKey(channelId, agentId), agentId);
  }

  it("bindRunId binds a registered entry's signal and returns true", () => {
    const entry = seed("ch1", "agent-a");
    expect(entry.runId).toBeUndefined();
    expect(bindRunId(entry.controller.signal, "run-a")).toBe(true);
    expect(entry.runId).toBe("run-a");
  });

  it("bindRunId returns false for an unknown signal", () => {
    seed("ch1", "agent-a");
    expect(bindRunId(new AbortController().signal, "run-x")).toBe(false);
  });

  it("runId-scoped payload aborts exactly the bound run — not the neighbor agent's", () => {
    const a = seed("ch1", "agent-a");
    const b = seed("ch1", "agent-b");
    const unbound = seed("ch1", "agent-c");
    bindRunId(a.controller.signal, "run-a");
    bindRunId(b.controller.signal, "run-b");
    // agent-c deliberately left unbound (e.g. pre-binding window): must never
    // match a runId filter.

    const targets = cancelTargets({ channelId: "ch1", runId: "run-a" });
    expect(targets).toHaveLength(1);
    expect(targets[0].key).toBe("ch1:agent-a");
    expect(targets[0].entry).toBe(a);
    expect(b.controller.signal.aborted).toBe(false);
    expect(unbound.controller.signal.aborted).toBe(false);
  });

  it("runId filter with a mismatched channelId returns nothing", () => {
    const a = seed("ch1", "agent-a");
    bindRunId(a.controller.signal, "run-a");
    expect(cancelTargets({ channelId: "ch2", runId: "run-a" })).toHaveLength(0);
    expect(a.controller.signal.aborted).toBe(false);
  });

  it("channel-only payload keeps the legacy semantics: every entry of the channel", () => {
    const a = seed("ch1", "agent-a");
    const b = seed("ch1", "agent-b");
    bindRunId(a.controller.signal, "run-a");
    bindRunId(b.controller.signal, "run-b");

    const targets = cancelTargets({ channelId: "ch1" });
    expect(targets.map((t) => t.entry)).toEqual([a, b]);
  });

  it("agentId-scoped payload keeps the legacy semantics: only that agent's entries", () => {
    const a = seed("ch1", "agent-a");
    const b = seed("ch1", "agent-b");
    seed("ch2", "agent-a");

    const targets = cancelTargets({ channelId: "ch1", agentId: "agent-a" });
    expect(targets.map((t) => t.entry)).toEqual([a]);
    expect(b.controller.signal.aborted).toBe(false);
  });

  it("registry hygiene still holds: endRun removes the entry so a stale runId cannot be re-targeted", () => {
    const a = seed("ch1", "agent-a");
    bindRunId(a.controller.signal, "run-a");
    endRun(runKey("ch1", "agent-a"), a);
    expect(cancelTargets({ channelId: "ch1", runId: "run-a" })).toHaveLength(0);
  });

  it("handles colons inside both channelId (thread:123) and agentId (ws-a:default-assistant)", () => {
    const key = runKey("thread:123", "ws-a:default-assistant");
    expect(key).toBe("thread:123:ws-a:default-assistant");
    const entry = beginRun(key, "default-assistant");
    expect(entry.channelId).toBe("thread:123");
    expect(entry.agentId).toBe("ws-a:default-assistant");

    // Seed another channel whose name shares prefix "thread" so naive split(":") would collide
    const decoy = beginRun(runKey("thread", "ws-a:other-agent"), "decoy");
    const sameChannelOtherAgent = beginRun(runKey("thread:123", "ws-b:default-assistant"), "other");

    const byChannel = cancelTargets({ channelId: "thread:123" });
    expect(byChannel).toHaveLength(2);
    expect(byChannel.map((t) => t.entry)).toContain(entry);
    expect(byChannel.map((t) => t.entry)).toContain(sameChannelOtherAgent);
    expect(decoy.controller.signal.aborted).toBe(false);

    const byDecoyChannel = cancelTargets({ channelId: "thread" });
    expect(byDecoyChannel).toHaveLength(1);
    expect(byDecoyChannel[0].entry).toBe(decoy);

    const byAgent = cancelTargets({ channelId: "thread:123", agentId: "ws-a:default-assistant" });
    expect(byAgent).toHaveLength(1);
    expect(byAgent[0].entry).toBe(entry);

    // Explicit meta overrides raw key even without runKey() recording
    const explicitKey = "custom-raw-key-without-colons";
    const metaEntry = beginRun(explicitKey, "assistant", {
      channelId: "thread:456",
      agentId: "ws-b:default-assistant",
    });
    expect(metaEntry.channelId).toBe("thread:456");
    expect(metaEntry.agentId).toBe("ws-b:default-assistant");
    const byExplicit = cancelTargets({ channelId: "thread:456", agentId: "ws-b:default-assistant" });
    expect(byExplicit).toHaveLength(1);
    expect(byExplicit[0].entry).toBe(metaEntry);

    // Safe fallback split when constructed directly without runKey() or meta
    const fallbackEntry = beginRun("legacy-ch:legacy-agent", "legacy");
    expect(fallbackEntry.channelId).toBe("legacy-ch");
    expect(fallbackEntry.agentId).toBe("legacy-agent");
    expect(cancelTargets({ channelId: "legacy-ch", agentId: "legacy-agent" })).toHaveLength(1);
  });
});
