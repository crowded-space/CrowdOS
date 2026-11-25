import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { setLocalStoreDirForTests } from "../shared/core/local-file.js";
import { env } from "../shared/config/env.js";
import { validatorCompiler } from "../shared/core/validation.js";
import { channelRoutes } from "../routes/channels.js";
import { channelGate } from "./channel-gate.js";

const prevDatabaseUrl = env.DATABASE_URL;
(env as any).DATABASE_URL = undefined;
afterAll(() => {
  (env as any).DATABASE_URL = prevDatabaseUrl;
});

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "crowdos-channel-hard-"));
  setLocalStoreDirForTests(dir);
  return () => {
    setLocalStoreDirForTests(null);
    rmSync(dir, { recursive: true, force: true });
  };
});

async function makeApp(workspaceHeader?: string) {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  if (workspaceHeader !== undefined) {
    app.addHook("onRequest", async (request) => {
      (request as any).workspaceId = workspaceHeader;
    });
  }
  await channelRoutes(app);
  await app.ready();
  return app;
}

describe("channel race safety, preset seeding, IDOR protection, and #general guard", () => {
  it("serializes concurrent channel creates so only one succeeds and losers get 409/duplicate_name", async () => {
    const app = await makeApp("ws-race-ch");
    try {
      const responses = await Promise.all(
        Array.from({ length: 6 }, () =>
          app.inject({
            method: "POST",
            url: "/api/channels",
            payload: { name: "announcements", type: "standard", createdBy: "user-1", categoryId: null, position: 0 },
          }),
        ),
      );
      const created = responses.filter((r) => r.statusCode === 201);
      const conflicts = responses.filter((r) => r.statusCode === 409);
      expect(created).toHaveLength(1);
      expect(conflicts).toHaveLength(5);

      const list = await channelGate.list({ workspaceId: "ws-race-ch" });
      expect(list.filter((c: any) => c.name === "announcements")).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it("handles concurrent seedLocalPresets calls without crashing on duplicate General category", async () => {
    const [a, b] = await Promise.all([
      channelGate.seedLocalPresets("ws-seed-race"),
      channelGate.seedLocalPresets("ws-seed-race"),
    ]);
    expect(a.category.id).toBeTruthy();
    expect(b.category.id).toBe(a.category.id);
    expect(a.channel.id).toBeTruthy();
    expect(b.channel.id).toBe(a.channel.id);
  });

  it("blocks cross-workspace channel PATCH, PUT, DELETE, and settings writes with 403 (SEC-06)", async () => {
    const created = (await channelGate.create(
      { name: "private-chan", type: "standard", createdBy: "u1", categoryId: null, position: 0 } as any,
      undefined,
      "ws-owner",
    )) as any;
    const channelId = created.channel.id as string;

    const attackerApp = await makeApp("ws-attacker");
    try {
      const patchRes = await attackerApp.inject({
        method: "PATCH",
        url: `/api/channels/${channelId}`,
        payload: { name: "hijacked" },
      });
      expect(patchRes.statusCode).toBe(403);

      const putRes = await attackerApp.inject({
        method: "PUT",
        url: `/api/channels/${channelId}`,
        payload: { name: "hijacked" },
      });
      expect(putRes.statusCode).toBe(403);

      const delRes = await attackerApp.inject({
        method: "DELETE",
        url: `/api/channels/${channelId}`,
      });
      expect(delRes.statusCode).toBe(403);

      const settingsRes = await attackerApp.inject({
        method: "PATCH",
        url: `/api/channels/${channelId}/settings`,
        payload: { pinnedRuntime: "coding" },
      });
      expect(settingsRes.statusCode).toBe(403);

      const ownerCopy = await channelGate.get(channelId);
      expect(ownerCopy?.name).toBe("private-chan");
    } finally {
      await attackerApp.close();
    }
  });

  it("protects #general from deletion, archiving, and blanking regardless of categoryId (BUG-11)", async () => {
    const cat = (await channelGate.createCategory({
      name: "General",
      workspaceId: "ws-gen",
      createdBy: "system",
      position: 0,
    })) as any;
    const categorizedGeneral = (await channelGate.create(
      { name: "general", type: "standard", createdBy: "system", categoryId: cat.id, position: 0 } as any,
      undefined,
      "ws-gen",
    )) as any;
    const genId = categorizedGeneral.channel.id as string;

    const app = await makeApp("ws-gen");
    try {
      const delRes = await app.inject({
        method: "DELETE",
        url: `/api/channels/${genId}`,
      });
      expect(delRes.statusCode).toBe(409);

      const archRes = await app.inject({
        method: "PATCH",
        url: `/api/channels/${genId}`,
        payload: { type: "archived" },
      });
      expect(archRes.statusCode).toBe(409);

      const blankRes = await app.inject({
        method: "PATCH",
        url: `/api/channels/${genId}`,
        payload: { name: "   " },
      });
      expect(blankRes.statusCode).toBe(400);

      const tooLongRes = await app.inject({
        method: "PATCH",
        url: `/api/channels/${genId}`,
        payload: { name: "a".repeat(101) },
      });
      expect(tooLongRes.statusCode).toBe(400);

      // Direct gate calls also refuse archive/blank/delete on categorized #general
      expect(await channelGate.remove(genId)).toEqual({ conflictGeneral: true });
      expect(await channelGate.update(genId, { type: "archived" } as any)).toEqual({ conflictGeneral: true });
      expect(await channelGate.update(genId, { name: "" } as any)).toEqual({ conflictGeneral: true });

      const stillLive = await channelGate.get(genId);
      expect(stillLive?.name).toBe("general");
      expect(stillLive?.type).toBe("standard");
    } finally {
      await app.close();
    }
  });
});
