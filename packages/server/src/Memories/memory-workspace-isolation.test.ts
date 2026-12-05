import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocalStoreDirForTests } from "../shared/core/local-file.js";
import * as databaseMod from "../shared/config/database.js";
import {
  archiveMemoryNote,
  createMemoryNote,
  listMemoryPreviews,
  readMemoryNote,
  suppressMemoryNote,
  updateMemoryNote,
} from "./agent-memory-store.js";

describe("§5.10 · agent-memory-store workspace isolation (mirrorMemoryNote / readLocalMemoryNotes)", () => {
  let baseDir: string;

  beforeEach(() => {
    baseDir = mkdtempSync(join(tmpdir(), "mem-ws-iso-"));
    setLocalStoreDirForTests(baseDir);
    vi.stubEnv("DATABASE_URL", "");
    vi.spyOn(databaseMod, "isDatabaseConfigured").mockReturnValue(false);
    vi.spyOn(databaseMod, "dbForWorkspace").mockRejectedValue(
      Object.assign(new Error("no db"), { code: "NO_DATABASE" }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    setLocalStoreDirForTests(null);
    rmSync(baseDir, { recursive: true, force: true });
  });

  it("isolates create, list, read, update, archive, and suppress between workspaces for identical agentId", async () => {
    const alphaCreated = await createMemoryNote(
      {
        agentId: "shared-agent",
        channelId: "ch-1",
        noteType: "episodic",
        hook: "Alpha secret",
        brief: "Alpha workspace brief",
      },
      { workspaceId: "ws-alpha" },
    );
    const betaCreated = await createMemoryNote(
      {
        agentId: "shared-agent",
        channelId: "ch-1",
        noteType: "episodic",
        hook: "Beta secret",
        brief: "Beta workspace brief",
      },
      { workspaceId: "ws-beta" },
    );

    expect(alphaCreated.ok).toBe(true);
    expect(betaCreated.ok).toBe(true);
    if (!alphaCreated.ok || !betaCreated.ok) return;

    const alphaList = await listMemoryPreviews("shared-agent", {}, { workspaceId: "ws-alpha" });
    const betaList = await listMemoryPreviews("shared-agent", {}, { workspaceId: "ws-beta" });
    const defaultList = await listMemoryPreviews("shared-agent", {}, { workspaceId: "default" });

    expect(alphaList.ok && alphaList.value.map((n) => n.hook)).toEqual(["Alpha secret"]);
    expect(betaList.ok && betaList.value.map((n) => n.hook)).toEqual(["Beta secret"]);
    expect(defaultList.ok && defaultList.value).toEqual([]);

    // Cross-workspace read/update/archive/suppress must not find the other workspace's note
    const crossRead = await readMemoryNote(
      "shared-agent",
      alphaCreated.value.id,
      {},
      { workspaceId: "ws-beta" },
    );
    expect(crossRead.ok).toBe(false);

    const updatedAlpha = await updateMemoryNote(
      "shared-agent",
      alphaCreated.value.id,
      { hook: "Alpha updated" },
      { workspaceId: "ws-alpha" },
    );
    expect(updatedAlpha.ok).toBe(true);

    const archivedAlpha = await archiveMemoryNote(
      "shared-agent",
      alphaCreated.value.id,
      "done",
      { workspaceId: "ws-alpha" },
    );
    expect(archivedAlpha.ok).toBe(true);
    if (archivedAlpha.ok) {
      expect(archivedAlpha.value.lifecycleStatus).toBe("archived");
    }

    const suppressedBeta = await suppressMemoryNote(
      "shared-agent",
      betaCreated.value.id,
      "noise",
      new Date(Date.now() + 60_000),
      { workspaceId: "ws-beta" },
    );
    expect(suppressedBeta.ok).toBe(true);
    if (suppressedBeta.ok) {
      expect(suppressedBeta.value.lifecycleStatus).toBe("suppressed");
    }

    // Re-read each workspace separately to confirm changes did not bleed
    const rereadAlpha = await readMemoryNote(
      "shared-agent",
      alphaCreated.value.id,
      {},
      { workspaceId: "ws-alpha" },
    );
    const rereadBeta = await readMemoryNote(
      "shared-agent",
      betaCreated.value.id,
      {},
      { workspaceId: "ws-beta" },
    );
    expect(rereadAlpha.ok && rereadAlpha.value.hook).toBe("Alpha updated");
    expect(rereadBeta.ok && rereadBeta.value.hook).toBe("Beta secret");
    expect(rereadBeta.ok && rereadBeta.value.lifecycleStatus).toBe("suppressed");
  });

  it("threads workspaceId through degraded PG isConnectionError fallback branches", async () => {
    const created = await createMemoryNote(
      {
        agentId: "shared-agent",
        channelId: "ch-1",
        noteType: "semantic",
        hook: "Degraded alpha",
        brief: "Stored locally first",
      },
      { workspaceId: "ws-alpha" },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const connErr = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    vi.spyOn(databaseMod, "isConnectionError").mockImplementation((err) => err === connErr);
    vi.spyOn(databaseMod, "dbForWorkspace").mockResolvedValue({
      query: {
        agents: { findFirst: async () => { throw connErr; } },
        agentMemoryNotes: {
          findFirst: async () => { throw connErr; },
          findMany: async () => { throw connErr; },
        },
      },
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async () => { throw connErr; },
            }),
          }),
        }),
      }),
    } as never);

    // Fallback read/list/update/archive/suppress under ws-alpha succeed via ws-alpha local store
    const alphaList = await listMemoryPreviews("shared-agent", {}, { workspaceId: "ws-alpha" });
    const betaList = await listMemoryPreviews("shared-agent", {}, { workspaceId: "ws-beta" });
    expect(alphaList.ok && alphaList.value.map((n) => n.id)).toEqual([created.value.id]);
    expect(betaList.ok && betaList.value).toEqual([]);

    const alphaRead = await readMemoryNote("shared-agent", created.value.id, {}, { workspaceId: "ws-alpha" });
    const betaRead = await readMemoryNote("shared-agent", created.value.id, {}, { workspaceId: "ws-beta" });
    expect(alphaRead.ok).toBe(true);
    expect(betaRead.ok).toBe(false);

    const alphaPatch = await updateMemoryNote(
      "shared-agent",
      created.value.id,
      { brief: "Degraded alpha patched" },
      { workspaceId: "ws-alpha" },
    );
    expect(alphaPatch.ok).toBe(true);

    const alphaArchive = await archiveMemoryNote("shared-agent", created.value.id, "cleanup", {
      workspaceId: "ws-alpha",
    });
    expect(alphaArchive.ok && alphaArchive.value.lifecycleStatus).toBe("archived");

    const alphaSuppress = await suppressMemoryNote(
      "shared-agent",
      created.value.id,
      "muted",
      new Date(Date.now() + 30_000),
      { workspaceId: "ws-alpha" },
    );
    expect(alphaSuppress.ok && alphaSuppress.value.lifecycleStatus).toBe("suppressed");
  });
});
