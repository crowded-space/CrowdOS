import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocalStoreDirForTests } from "../shared/core/local-file.js";
import { saveWorkspaceRecord } from "../Workspace/workspace-gate.js";
import { env } from "../shared/config/env.js";
import {
  createArtifact,
  getArtifactById,
  purgeExpiredArtifacts,
  writeArtifactFile,
} from "./artifacts-repository.js";
import { isInsideRoot } from "../Filesystem/filesystem-gate.js";

let tempDirs: string[] = [];
const prevDbUrl = env.DATABASE_URL;

afterEach(() => {
  (env as any).DATABASE_URL = prevDbUrl;
  setLocalStoreDirForTests(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
  tempDirs = [];
});

async function registerWorkspace(dir: string, id: string): Promise<string> {
  setLocalStoreDirForTests(dir);
  vi.stubEnv("CROWDOS_WORKSPACE_REGISTRY_FILE", join(dir, "workspaces.json"));
  const wsRoot = join(dir, id);
  const now = new Date().toISOString();
  await saveWorkspaceRecord({
    id,
    name: id,
    icon: "box",
    databaseUrl: "",
    rootPath: wsRoot,
    screenLockPinHash: null,
    createdAt: now,
    updatedAt: now,
  });
  return wsRoot;
}

describe("WP-4 artifacts regressions", () => {
  it("writeArtifactFile sanitizes ../ in runId so files never escape artifactsRoot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crowdos-art-trav-"));
    tempDirs.push(dir);
    (env as any).DATABASE_URL = undefined;
    const wsRoot = await registerWorkspace(dir, "ws-art");

    const relPath = await writeArtifactFile(
      {
        workspaceId: "ws-art",
        producerAgent: "agent-1",
        runId: "../../../escape",
        type: "report",
        contentRef: "hello",
      },
      "art_test_1",
    );

    expect(relPath).toBeTruthy();
    const artifactsRoot = join(wsRoot, "vfs", "artifacts");
    const writtenAbs = resolve(wsRoot, relPath!);
    expect(isInsideRoot(writtenAbs, resolve(artifactsRoot))).toBe(true);
    expect(existsSync(writtenAbs)).toBe(true);
  });

  it("purgeExpiredArtifacts works without DATABASE_URL and deletes expired disk files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crowdos-art-purge-"));
    tempDirs.push(dir);
    (env as any).DATABASE_URL = undefined;
    await registerWorkspace(dir, "ws-purge");

    const created = await createArtifact({
      workspaceId: "ws-purge",
      producerAgent: "agent-1",
      runId: "run-1",
      type: "report",
      contentRef: "old report",
    });
    expect(created.path).toBeTruthy();
    const diskFile = resolve(dir, "ws-purge", created.path!);
    expect(existsSync(diskFile)).toBe(true);

    const purged = await purgeExpiredArtifacts(new Date(Date.now() + 60_000));
    expect(purged).toBe(1);
    expect(existsSync(diskFile)).toBe(false);
    expect(await getArtifactById(created.id)).toBeNull();
  });
});
