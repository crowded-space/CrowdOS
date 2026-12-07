import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execHardened } from "./hardened-exec.js";
import { EventBroker } from "../../EventBroker/event-broker-gate.js";
import { toolsGate } from "../tools-gate.js";

describe("Stage 6A · hardened-exec live output coalescing & tool:output_delta", () => {
  let tmpRoot: string;
  let workDir: string;
  let prevWorkspaceDir: string | undefined;

  beforeEach(() => {
    prevWorkspaceDir = process.env.WORKSPACE_DIR;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hardened-exec-test-"));
    workDir = path.join(tmpRoot, "ws-live");
    fs.mkdirSync(workDir, { recursive: true });
    process.env.WORKSPACE_DIR = tmpRoot;
  });

  afterEach(() => {
    if (prevWorkspaceDir === undefined) delete process.env.WORKSPACE_DIR;
    else process.env.WORKSPACE_DIR = prevWorkspaceDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("coalesces stdout/stderr frames at outputChunkIntervalMs, enforces maxBytes cap, and flushes on exit", async () => {
    const frames: Array<{ chunk: string; stream: "stdout" | "stderr" }> = [];
    const script =
      "process.stdout.write('A'.repeat(600)); process.stderr.write('ERR-1\\n'); setTimeout(() => { process.stdout.write('B'.repeat(400)); }, 10);";
    const cmd = `"${process.execPath}" -e "${script}"`;

    const res = await execHardened({
      command: cmd,
      cwd: workDir,
      timeoutMs: 10_000,
      outputChunkIntervalMs: 100,
      outputChunkMaxBytes: 300,
      onOutputChunk: (chunk, stream) => {
        frames.push({ chunk, stream });
      },
    });

    expect(res.success).toBe(true);
    const combinedStdout = frames
      .filter((f) => f.stream === "stdout")
      .map((f) => f.chunk)
      .join("");
    const combinedStderr = frames
      .filter((f) => f.stream === "stderr")
      .map((f) => f.chunk)
      .join("");

    expect(combinedStdout).toBe("A".repeat(600) + "B".repeat(400));
    expect(combinedStderr).toBe("ERR-1\n");
    for (const frame of frames) {
      expect(Buffer.byteLength(frame.chunk, "utf8")).toBeLessThanOrEqual(300);
    }
  });

  it("swallows onOutputChunk listener errors without breaking command completion", async () => {
    const cmd = `"${process.execPath}" -e "console.log('still-ok')"`;
    const res = await execHardened({
      command: cmd,
      cwd: workDir,
      timeoutMs: 10_000,
      onOutputChunk: () => {
        throw new Error("listener boom");
      },
    });

    expect(res.success).toBe(true);
    expect(res.output.trim()).toBe("still-ok");
  });

  it("emits tool:output_delta through execute_bash with callId/runId/channelId scoping", async () => {
    const broker = new EventBroker();
    const deltas: Array<{
      channelId?: string;
      payload: { runId?: string | null; callId: string; agentId: string; channelId: string; chunk: string; stream: "stdout" | "stderr" };
    }> = [];
    broker.on("tool:output_delta", "ch-stream-test", (evt) => {
      deltas.push({ channelId: evt.channelId, payload: evt.payload });
    });

    const bashDef = toolsGate.get("execute_bash");
    expect(bashDef).toBeDefined();
    const res = await bashDef!.handler(
      { command: "echo hello-live-delta" },
      {
        agentId: "agent-bash",
        channelId: "ch-stream-test",
        workspaceId: "ws-live",
        runId: "run-live-1",
        callId: "call-live-1",
        broker,
      },
    );

    expect(res).toMatchObject({ success: true });
    expect(deltas.length).toBeGreaterThanOrEqual(1);
    expect(deltas.every((d) => d.channelId === "ch-stream-test")).toBe(true);
    expect(deltas.every((d) => d.payload.callId === "call-live-1")).toBe(true);
    expect(deltas.every((d) => d.payload.runId === "run-live-1")).toBe(true);
    expect(deltas.every((d) => d.payload.agentId === "agent-bash")).toBe(true);
    expect(deltas.map((d) => d.payload.chunk).join("")).toContain("hello-live-delta");
  });
});
