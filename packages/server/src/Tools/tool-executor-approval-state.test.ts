import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBroker } from "../EventBroker/event-broker-gate.js";
import { toolsGate, toolRegistry } from "./tools-gate.js";
import { agentGate } from "../Agents/agent-gate.js";
import { skillsGate } from "../Skills/skills-gate.js";
import { approvalGate } from "../Approvals/approval-gate.js";
import { stateGate } from "../State/state-gate.js";
import { runsGate } from "../Runs/runs-gate.js";
import { channelMountGate } from "../ChannelMounts/channel-mount-gate.js";

describe("ToolExecutor approval wait state transitions via stateGate (§28 Invariant #1)", () => {
  const originalExecBash = toolRegistry.get("execute_bash");

  beforeEach(() => {
    vi.stubEnv("APPROVALS_ENABLED", "true");
    vi.stubEnv("APPROVAL_TTL_MS", "5000");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (originalExecBash) {
      toolRegistry.register(originalExecBash, { overwrite: true });
    }
  });

  it("emits run.status_changed for waiting_for_approval and running via stateGate when execute_bash requires approval", async () => {
    const broker = new EventBroker();
    const statusEvents: Array<{ status: string; from?: string; reason?: string | null; runId: string }> = [];
    broker.on("run.status_changed", undefined, (raw: any) => {
      const ev = raw?.payload ?? raw;
      statusEvents.push({
        runId: ev.runId,
        status: ev.status,
        from: ev.from,
        reason: ev.reason,
      });
    });

    const baseBash = toolRegistry.get("execute_bash")!;
    toolRegistry.register(
      {
        ...baseBash,
        handler: async () => ({ success: true, output: "approved-run-ok" }),
      },
      { overwrite: true },
    );

    vi.spyOn(agentGate, "getById").mockResolvedValue({
      id: "agent-apr-1",
      name: "Builder",
      authorityLevel: 1,
      isOmniscient: false,
    } as never);
    vi.spyOn(skillsGate, "getResolvedToolsForAgent").mockResolvedValue(["execute_bash"]);
    vi.spyOn(channelMountGate, "effectiveRoot").mockResolvedValue({ path: process.cwd() } as never);
    vi.spyOn(approvalGate, "findReusableGrant").mockResolvedValue(null);
    let approvalRow: any = {
      id: "apr-row-1",
      runId: "run-apr-1",
      toolName: "execute_bash",
      argsPreview: { command: "npm install left-pad" },
      riskClass: "install",
      status: "pending",
      requestedBy: "agent-apr-1",
      decidedBy: null,
      scope: "scope-hash",
      expiresAt: new Date(Date.now() + 5000),
      createdAt: new Date(),
      decidedAt: null,
    };
    vi.spyOn(approvalGate, "createPending").mockResolvedValue(approvalRow as never);
    vi.spyOn(approvalGate, "getById").mockImplementation(async () => approvalRow as never);

    let currentStatus = "running";
    vi.spyOn(runsGate, "transition").mockImplementation(async (runId, to, reason) => {
      const from = currentStatus;
      currentStatus = to;
      return {
        changed: true,
        from: from as never,
        to: to as never,
        reason: reason ?? null,
        row: {
          id: runId,
          agentId: "agent-apr-1",
          channelId: "ch-apr-1",
          workspaceId: "ws-apr-1",
          runtimeType: "agentic",
          status: to,
          errorCode: null,
        } as never,
      };
    });

    const stateSpy = vi.spyOn(stateGate, "applyRunTransition");

    // Decide shortly after approval.requested arrives on the broker
    broker.on("approval.requested" as never, undefined, (ev: any) => {
      setTimeout(() => {
        approvalRow = { ...approvalRow, status: "approved", decidedBy: "local-user", decidedAt: new Date() };
        broker.emit("approval.decided" as never, {
          runId: ev.runId,
          approvalId: ev.approvalId,
          tool: ev.tool,
          decision: "approved",
          decidedBy: "local-user",
          scope: ev.scope,
          riskClass: ev.riskClass,
          channelId: "ch-apr-1",
        } as never, { channelId: "ch-apr-1" });
      }, 25);
    });

    const res = await toolsGate.execute(
      "agent-apr-1",
      "execute_bash",
      { command: "npm install left-pad" },
      { channelId: "ch-apr-1", workspaceId: "ws-apr-1", runId: "run-apr-1", broker } as never,
    );

    expect(res).toMatchObject({ success: true, output: "approved-run-ok" });
    expect(stateSpy).toHaveBeenCalledTimes(2);
    expect(statusEvents).toEqual([
      {
        runId: "run-apr-1",
        status: "waiting_for_approval",
        from: "running",
        reason: "approval_required:execute_bash:install",
      },
      {
        runId: "run-apr-1",
        status: "running",
        from: "waiting_for_approval",
        reason: "approval_granted",
      },
    ]);
  });

  it("registers execute_safe with a 300s tool-level timeout matching execHardened", () => {
    const def = toolsGate.get("execute_safe");
    expect(def?.timeoutMs).toBe(300_000);
  });
});
