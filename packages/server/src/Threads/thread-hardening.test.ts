import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { setLocalStoreDirForTests } from "../shared/core/local-file.js";
import { env } from "../shared/config/env.js";
import { validatorCompiler } from "../shared/core/validation.js";
import { channelGate } from "../channels/channel-gate.js";
import { messageGate } from "../messages/message-gate.js";
import { threadRoutes } from "../routes/threads.js";
import { threadGate } from "./thread-gate.js";
import {
  localFindThreadByParent,
  localListThreads,
  localUpsertThread,
} from "./thread-local-store.js";

const prevDatabaseUrl = env.DATABASE_URL;
(env as any).DATABASE_URL = undefined;
afterAll(() => {
  (env as any).DATABASE_URL = prevDatabaseUrl;
});

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "crowdos-thread-hard-"));
  setLocalStoreDirForTests(dir);
  return () => {
    setLocalStoreDirForTests(null);
    rmSync(dir, { recursive: true, force: true });
  };
});

describe("thread atomicity, channelId validation, and route Zod schemas", () => {
  it("deduplicates concurrent thread creations on the same parentMessageId atomically (BUG-05)", async () => {
    const ws = "ws-thread-race";
    const createdChannel = (await channelGate.create(
      { name: "race-ch", type: "standard", createdBy: "test", categoryId: null, position: 0 } as any,
      undefined,
      ws,
    )) as any;
    const channelId = createdChannel.channel.id as string;

    const parent = await messageGate.append({
      channelId,
      workspaceId: ws,
      authorId: "u1",
      authorName: "User",
      authorLevel: "1",
      authorType: "user",
      content: "anchor",
    });

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        threadGate.create(
          { channelId, parentMessageId: parent.id, createdBy: "u1" },
          { workspaceId: ws },
        ),
      ),
    );
    const ids = new Set(results.map((r: any) => r.thread.id));
    expect(ids.size).toBe(1);

    const stored = await localListThreads(channelId, { includeArchived: true, workspaceId: ws });
    expect(stored).toHaveLength(1);
    expect(stored[0].id).toBe([...ids][0]);
  });

  it("increments messageCount atomically under concurrent incrementCount calls (BUG-05)", async () => {
    const ws = "ws-thread-count";
    const createdChannel = (await channelGate.create(
      { name: "count-ch", type: "standard", createdBy: "test", categoryId: null, position: 0 } as any,
      undefined,
      ws,
    )) as any;
    const channelId = createdChannel.channel.id as string;

    const created = (await threadGate.create(
      { channelId, createdBy: "u1" },
      { workspaceId: ws },
    )) as any;
    const threadId = created.thread.id as string;

    await Promise.all(
      Array.from({ length: 16 }, () => threadGate.incrementCount(threadId, { workspaceId: ws })),
    );

    const after = await threadGate.get(threadId, { workspaceId: ws });
    expect(after?.messageCount).toBe(16);
  });

  it("rejects traversal channelId values in thread-local-store (BUG-13)", async () => {
    await expect(localListThreads("../escape")).rejects.toThrow(/Unsafe thread channelId/);
    await expect(localListThreads("a/b")).rejects.toThrow(/Unsafe thread channelId/);
    await expect(localListThreads("a\\b")).rejects.toThrow(/Unsafe thread channelId/);
    await expect(localFindThreadByParent("p1", "../../etc")).rejects.toThrow(/Unsafe thread channelId/);
    await expect(
      localUpsertThread({ id: "t1", channelId: "../bad", createdBy: "u1" }),
    ).rejects.toThrow(/Unsafe thread channelId/);
  });

  it("enforces Zod params and body schemas on thread routes (BUG-06)", async () => {
    const ws = "ws-thread-zod";
    const createdChannel = (await channelGate.create(
      { name: "zod-ch", type: "standard", createdBy: "test", categoryId: null, position: 0 } as any,
      undefined,
      ws,
    )) as any;
    const channelId = createdChannel.channel.id as string;
    const createdThread = (await threadGate.create(
      { channelId, createdBy: "u1" },
      { workspaceId: ws },
    )) as any;
    const threadId = createdThread.thread.id as string;

    const app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.addHook("onRequest", async (request) => {
      (request as any).workspaceId = ws;
    });
    await threadRoutes(app);
    await app.ready();

    try {
      const blankBody = await app.inject({
        method: "POST",
        url: `/api/threads/${threadId}/messages`,
        payload: { content: "   " },
      });
      expect(blankBody.statusCode).toBe(400);

      const oversizedBody = await app.inject({
        method: "POST",
        url: `/api/threads/${threadId}/messages`,
        payload: { content: "x".repeat(32_001) },
      });
      expect(oversizedBody.statusCode).toBe(400);

      const badParam = await app.inject({
        method: "GET",
        url: "/api/channels/..%2Fbad/threads",
      });
      expect(badParam.statusCode).toBe(400);

      const badThreadParam = await app.inject({
        method: "POST",
        url: "/api/threads/..%2Fbad/messages",
        payload: { content: "hi" },
      });
      expect(badThreadParam.statusCode).toBe(400);

      const ok = await app.inject({
        method: "POST",
        url: `/api/threads/${threadId}/messages`,
        payload: { content: "valid reply" },
      });
      expect(ok.statusCode).toBe(201);
      expect(ok.json().content).toBe("valid reply");
    } finally {
      await app.close();
    }
  });
});
