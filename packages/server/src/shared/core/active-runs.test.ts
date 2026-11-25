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
});
