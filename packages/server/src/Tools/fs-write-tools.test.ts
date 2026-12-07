import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolRegistry } from "./tool-registry.js";
import { artifactsGate } from "../Artifacts/artifacts-gate.js";
import { runsGate } from "../Runs/runs-gate.js";
import { globalBroker } from "../shared/sockets/register-socket-server.js";
import type { ToolExecutionContext } from "./tool-types.js";

const TEST_ROOT = mkdtempSync(join(tmpdir(), "tools-fs-write-"));
const WS = "ws-fs-write";
const WS_ROOT = join(TEST_ROOT, WS);
const savedWorkspaceDir = process.env.WORKSPACE_DIR;

function ctxWith(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    agentId: "agent-test",
    channelId: "ch-test",
    workspaceId: WS,
    ...overrides,
  };
}

describe("fs-write-tools (write_file & edit_file)", () => {
  beforeEach(() => {
    process.env.WORKSPACE_DIR = TEST_ROOT;
    rmSync(WS_ROOT, { recursive: true, force: true });
    mkdirSync(WS_ROOT, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    if (savedWorkspaceDir === undefined) delete process.env.WORKSPACE_DIR;
    else process.env.WORKSPACE_DIR = savedWorkspaceDir;
    rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it("edit_file preserves CRLF line endings and keeps literal $& $$1", async () => {
    const filePath = join(WS_ROOT, "crlf.txt");
    writeFileSync(filePath, "line1\r\nhello world\r\nline3\r\n", "utf8");

    const handler = toolRegistry.get("edit_file")!.handler;
    const res = await handler(
      {
        path: "crlf.txt",
        targetContent: "hello world\nline3",
        replacementContent: "val=$& $$1",
      },
      ctxWith(),
    );

    expect(res.success).toBe(true);
    expect(readFileSync(filePath, "utf8")).toBe("line1\r\nval=$& $$1\r\n");
  });

  it("edit_file scopes search-and-replace with startLine and endLine", async () => {
    const filePath = join(WS_ROOT, "lines.txt");
    writeFileSync(filePath, "dup\nkeep\ndup\nend", "utf8");

    const handler = toolRegistry.get("edit_file")!.handler;
    const res = await handler(
      {
        path: "lines.txt",
        targetContent: "dup",
        replacementContent: "REPLACED",
        startLine: 3,
        endLine: 3,
      },
      ctxWith(),
    );

    expect(res.success).toBe(true);
    expect(readFileSync(filePath, "utf8")).toBe("dup\nkeep\nREPLACED\nend");
  });

  it("edit_file refuses ambiguous matches unless allowMultiple is true", async () => {
    const filePath = join(WS_ROOT, "multi.txt");
    writeFileSync(filePath, "foo\nbar\nfoo\n", "utf8");

    const handler = toolRegistry.get("edit_file")!.handler;
    const denied = await handler(
      { path: "multi.txt", targetContent: "foo", replacementContent: "baz" },
      ctxWith(),
    );
    expect(denied.success).toBe(false);
    expect(denied.error).toMatch(/found 2 times/i);

    const allowed = await handler(
      { path: "multi.txt", targetContent: "foo", replacementContent: "baz", allowMultiple: true },
      ctxWith(),
    );
    expect(allowed.success).toBe(true);
    expect(readFileSync(filePath, "utf8")).toBe("baz\nbar\nbaz\n");
  });

  it("write_file and edit_file create file/diff artifacts and populate ToolResult.artifacts when runId is set", async () => {
    vi.spyOn(runsGate, "addCompensation").mockResolvedValue(null as never);
    const createSpy = vi
      .spyOn(artifactsGate, "create")
      .mockImplementation(async (input: any) => ({ id: `art-${input.type}`, path: input.path }) as never);

    const writeHandler = toolRegistry.get("write_file")!.handler;
    const editHandler = toolRegistry.get("edit_file")!.handler;

    const wRes = await writeHandler(
      { path: "notes.md", content: "hello\n" },
      ctxWith({ runId: "run-123" }),
    );
    expect(wRes.success).toBe(true);
    expect(wRes.artifacts).toEqual([
      expect.objectContaining({
        type: "file",
        path: "notes.md",
        metadata: expect.objectContaining({ artifactId: "art-file", persisted: true }),
      }),
    ]);

    const eRes = await editHandler(
      { path: "notes.md", targetContent: "hello", replacementContent: "world" },
      ctxWith({ runId: "run-123" }),
    );
    expect(eRes.success).toBe(true);
    expect(eRes.artifacts).toEqual([
      expect.objectContaining({
        type: "diff",
        path: "notes.md",
        metadata: expect.objectContaining({ artifactId: "art-diff", persisted: true }),
      }),
    ]);
    expect(createSpy).toHaveBeenCalledTimes(2);
  });

  it("emits sandbox:updated on both write_file and edit_file", async () => {
    const emitSpy = globalBroker ? vi.spyOn(globalBroker, "emit") : null;
    if (!emitSpy) return;

    const writeHandler = toolRegistry.get("write_file")!.handler;
    const editHandler = toolRegistry.get("edit_file")!.handler;

    await writeHandler({ path: "emit.txt", content: "one" }, ctxWith());
    await editHandler({ path: "emit.txt", targetContent: "one", replacementContent: "two" }, ctxWith());

    const sandboxCalls = emitSpy.mock.calls.filter(([evt]) => evt === "sandbox:updated");
    expect(sandboxCalls).toHaveLength(2);
  });

  it("refuses write_file and edit_file when abortSignal is already aborted", async () => {
    const ctrl = new AbortController();
    ctrl.abort(new Error("aborted"));
    writeFileSync(join(WS_ROOT, "keep.txt"), "safe", "utf8");

    const wRes = await toolRegistry.get("write_file")!.handler(
      { path: "new.txt", content: "bad" },
      ctxWith({ abortSignal: ctrl.signal }),
    );
    const eRes = await toolRegistry.get("edit_file")!.handler(
      { path: "keep.txt", targetContent: "safe", replacementContent: "bad" },
      ctxWith({ abortSignal: ctrl.signal }),
    );

    expect(wRes.success).toBe(false);
    expect(wRes.error).toMatch(/abort/i);
    expect(eRes.success).toBe(false);
    expect(eRes.error).toMatch(/abort/i);
    expect(readFileSync(join(WS_ROOT, "keep.txt"), "utf8")).toBe("safe");
  });
});
