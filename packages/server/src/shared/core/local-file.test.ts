import { existsSync, mkdirSync, mkdtempSync, promises as fsPromises, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendJsonlIfAbsentById,
  localStoreDirsForTests,
  mutateJsonArray,
  mutateJsonObject,
  readJsonArray,
  readJsonl,
  readJsonObject,
  setLocalStoreDirForTests,
  writeFileAtomic,
} from "./local-file.js";

let dir: string;
let previousLocalStoreDir: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "crowdos-local-file-"));
  previousLocalStoreDir = process.env.CROWDOS_LOCALSTORE_DIR;
  setLocalStoreDirForTests(dir);
});

afterEach(() => {
  setLocalStoreDirForTests(null);
  if (previousLocalStoreDir === undefined) delete process.env.CROWDOS_LOCALSTORE_DIR;
  else process.env.CROWDOS_LOCALSTORE_DIR = previousLocalStoreDir;
  rmSync(dir, { recursive: true, force: true });
});

describe("appendJsonlIfAbsentById", () => {
  it("atomically appends only one row for concurrent writes with the same id", async () => {
    const writes = Array.from({ length: 32 }, (_, index) =>
      appendJsonlIfAbsentById("channel-a", {
        id: "message-a",
        channelId: "channel-a",
        workspaceId: "workspace-a",
        writer: index,
      }, "workspace-a"),
    );

    const results = await Promise.all(writes);
    const rows = await readJsonl("channel-a", "workspace-a");
    const storedRows = new Set(results.map((result) => JSON.stringify(result.row)));

    expect(results.filter((result) => result.appended)).toHaveLength(1);
    expect(rows).toHaveLength(1);
    expect(storedRows).toHaveLength(1);
    expect(results.map((result) => result.row)).toEqual(Array(32).fill(rows[0]));
    expect(results.every((result) => result.row.id === "message-a")).toBe(true);
  });

  it("does not suppress a same-id row from another raw channel sharing the sanitized filename", async () => {
    const fromColonChannel = await appendJsonlIfAbsentById(
      "channel:a",
      { id: "message-collision", channelId: "channel:a", workspaceId: "workspace-a", body: "colon" },
      "workspace-a",
    );
    const fromQuestionChannel = await appendJsonlIfAbsentById(
      "channel?a",
      { id: "message-collision", channelId: "channel?a", workspaceId: "workspace-a", body: "question" },
      "workspace-a",
    );

    expect(fromColonChannel.appended).toBe(true);
    expect(fromQuestionChannel.appended).toBe(true);
    expect(await readJsonl("channel:a", "workspace-a")).toEqual([
      fromColonChannel.row,
      fromQuestionChannel.row,
    ]);
  });

  it("keeps duplicate ids distinct between workspaces under the shared store override", async () => {
    setLocalStoreDirForTests(null);
    process.env.CROWDOS_LOCALSTORE_DIR = dir;

    const fromA = await appendJsonlIfAbsentById(
      "channel-a",
      { id: "message-shared", channelId: "channel-a", workspaceId: "workspace-a", body: "A" },
      "workspace-a",
    );
    const fromB = await appendJsonlIfAbsentById(
      "channel-a",
      { id: "message-shared", channelId: "channel-a", workspaceId: "workspace-b", body: "B" },
      "workspace-b",
    );
    const retryA = await appendJsonlIfAbsentById(
      "channel-a",
      { id: "message-shared", channelId: "channel-a", workspaceId: "workspace-a", body: "retry" },
      "workspace-a",
    );

    expect(fromA).toEqual({
      appended: true,
      row: { id: "message-shared", channelId: "channel-a", workspaceId: "workspace-a", body: "A" },
    });
    expect(fromB).toEqual({
      appended: true,
      row: { id: "message-shared", channelId: "channel-a", workspaceId: "workspace-b", body: "B" },
    });
    expect(retryA).toEqual({ appended: false, row: fromA.row });
    expect(await readJsonl("channel-a", "workspace-a")).toHaveLength(2);
  });

  it("terminates a torn message tail before appending a new row", async () => {
    const file = join(localStoreDirsForTests("workspace-a").crowdos, "messages", "channel-a.jsonl");
    mkdirSync(join(localStoreDirsForTests("workspace-a").crowdos, "messages"), { recursive: true });
    writeFileSync(file, '{"id":"torn-fragment"', "utf8");

    const result = await appendJsonlIfAbsentById(
      "channel-a",
      { id: "message-after-torn-tail", channelId: "channel-a", workspaceId: "workspace-a" },
      "workspace-a",
    );

    expect(result.appended).toBe(true);
    expect(await readJsonl("channel-a", "workspace-a")).toEqual([result.row]);
  });

  it("populates the seen-ID set once and performs steady-state appends without re-scanning the file (BUG-07)", async () => {
    const first = await appendJsonlIfAbsentById(
      "channel-o1",
      { id: "msg-0", channelId: "channel-o1", workspaceId: "ws-o1" },
      "ws-o1",
    );
    expect(first.appended).toBe(true);

    const readSpy = vi.spyOn(fsPromises, "readFile");
    try {
      for (let i = 1; i <= 10; i++) {
        const res = await appendJsonlIfAbsentById(
          "channel-o1",
          { id: `msg-${i}`, channelId: "channel-o1", workspaceId: "ws-o1" },
          "ws-o1",
        );
        expect(res.appended).toBe(true);
      }

      const jsonlReads = readSpy.mock.calls.filter((call) => String(call[0]).endsWith("channel-o1.jsonl"));
      expect(jsonlReads).toHaveLength(0);

      const dup = await appendJsonlIfAbsentById(
        "channel-o1",
        { id: "msg-5", channelId: "channel-o1", workspaceId: "ws-o1", extra: "ignored" },
        "ws-o1",
      );
      expect(dup).toEqual({
        appended: false,
        row: { id: "msg-5", channelId: "channel-o1", workspaceId: "ws-o1" },
      });
    } finally {
      readSpy.mockRestore();
    }
  });
});

describe("writeFileAtomic and locked JSON reads (BUG-05)", () => {
  it("writes atomically and leaves no leftover .tmp files", async () => {
    const target = join(dir, "atomic.json");
    await writeFileAtomic(target, JSON.stringify({ ok: true }));
    expect(existsSync(target)).toBe(true);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("serializes readJsonArray and readJsonObject against concurrent mutations without observing partial JSON", async () => {
    const writers = Array.from({ length: 12 }, (_, idx) =>
      mutateJsonArray<{ idx: number }>("items.json", (rows) => {
        rows.push({ idx });
      }, "ws-lock"),
    );
    const readers = Array.from({ length: 12 }, () =>
      readJsonArray<{ idx: number }>("items.json", "ws-lock"),
    );
    const [, readResults] = await Promise.all([Promise.all(writers), Promise.all(readers)]);
    for (const rows of readResults) {
      expect(Array.isArray(rows)).toBe(true);
    }
    const finalArray = await readJsonArray<{ idx: number }>("items.json", "ws-lock");
    expect(finalArray).toHaveLength(12);

    await Promise.all([
      ...Array.from({ length: 12 }, (_, idx) =>
        mutateJsonObject<number>("counts.json", (obj) => {
          obj[`k${idx}`] = idx;
        }, "ws-lock"),
      ),
      ...Array.from({ length: 12 }, () => readJsonObject<number>("counts.json", "ws-lock")),
    ]);
    const finalObj = await readJsonObject<number>("counts.json", "ws-lock");
    expect(Object.keys(finalObj)).toHaveLength(12);
    const crowdosDir = localStoreDirsForTests("ws-lock").crowdos;
    expect(readdirSync(crowdosDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});
