/**
 * Agent Channel Lock Store (Shared, gate-exempt).
 * Persists lock state per workspace at <localstore>/locks/<workspaceId>/locks.json (§12/§30).
 */

import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";

import { mutateJsonObject, readJsonObject, resolveLocalStoreDir, withStoreLock } from "./local-file.js";

/** Lock key inside a workspace lock file: <channelId>:<agentId>. */
type LockKey = string;

interface LockRecord {
  locked: boolean;
  lockedAt: string;
}

const LOCKS_DIR = "locks";
const LOCKS_FILE = "locks.json";

/** Fallback scope for locks whose channel has no resolvable workspace row. */
export const UNSCOPED_WORKSPACE = "__unscoped__";

// The workspace id is immutable after channel create, so a bounded memo is
// safe (same rule as Messages' channelWorkspaceCache). Worst case one extra
// gate read per first-seen channel per process.
const channelWorkspaceCache = new Map<string, string>();

/**
 * Resolve a channel's owning workspace via the Channels gate. Never throws:
 * an unknown channel or a failing gate resolves to UNSCOPED_WORKSPACE.
 */
async function workspaceOfChannel(channelId: string): Promise<string> {
  const hit = channelWorkspaceCache.get(channelId);
  if (hit !== undefined) return hit;
  let workspaceId: string | null = null;
  try {
    // Dynamic import keeps Shared free of a static gate edge and cycle-safe.
    const { channelGate } = await import("../../Channels/channel-gate.js");
    const channel = await channelGate.get(channelId);
    workspaceId = channel?.workspaceId ?? null;
  } catch {
    workspaceId = null;
  }
  const resolved = workspaceId && workspaceId.trim() ? workspaceId : UNSCOPED_WORKSPACE;
  if (channelWorkspaceCache.size > 5000) channelWorkspaceCache.clear();
  channelWorkspaceCache.set(channelId, resolved);
  return resolved;
}

/** Scope directory name. Sanitized so an id can never escape the locks dir. */
function scopeDir(workspaceId: string): string {
  const safe = workspaceId.replace(/[^A-Za-z0-9_-]/g, "_");
  return safe || "_";
}

/** Relative lock-file name for a scope, as passed to the shared file helpers. */
function locksFileName(workspaceId: string): string {
  return LOCKS_DIR + "/" + scopeDir(workspaceId) + "/" + LOCKS_FILE;
}

/** Explicit per-scope resolution for callers that already know the workspace. */
export function lockFileNameForWorkspace(workspaceId: string): string {
  return locksFileName(workspaceId);
}

/** Absolute path of a scope's lock file (diagnostics/tests). */
export function lockFilePathForWorkspace(workspaceId: string): string {
  return join(resolveLocalStoreDir(), locksFileName(workspaceId));
}

export interface AgentLockEntry {
  channelId: string;
  agentId: string;
  lockedAt: string;
}

// mutateJsonObject only mkdirs the localstore root; the per-workspace scope
// directory is this store's own concern.
async function ensureScopeDir(workspaceId: string): Promise<void> {
  await fs.mkdir(dirname(lockFilePathForWorkspace(workspaceId)), { recursive: true });
}

class AgentLockStore {
  private key(channelId: string, agentId: string): LockKey {
    return channelId + ":" + agentId;
  }

  /** Workspace scope owning this channel (falls back to UNSCOPED_WORKSPACE). */
  async scopeForChannel(channelId: string): Promise<string> {
    return workspaceOfChannel(channelId);
  }

  async lockIn(agentId: string, channelId: string): Promise<void> {
    const scope = await workspaceOfChannel(channelId);
    await ensureScopeDir(scope);
    await mutateJsonObject<LockRecord>(locksFileName(scope), (obj) => {
      obj[this.key(channelId, agentId)] = { locked: true, lockedAt: new Date().toISOString() };
    });
  }

  async lockOut(agentId: string, channelId: string): Promise<void> {
    const scope = await workspaceOfChannel(channelId);
    await ensureScopeDir(scope);
    await mutateJsonObject<LockRecord>(locksFileName(scope), (obj) => {
      delete obj[this.key(channelId, agentId)];
    });
  }

  async isLockedIn(agentId: string, channelId: string): Promise<boolean> {
    const scope = await workspaceOfChannel(channelId);
    const obj = await readJsonObject<LockRecord>(locksFileName(scope));
    return obj[this.key(channelId, agentId)]?.locked ?? false;
  }

  /** All locked channel ids for one agent inside one workspace scope. */
  async getLockedChannelsForAgent(agentId: string, workspaceId?: string): Promise<string[]> {
    const scope = workspaceId ?? UNSCOPED_WORKSPACE;
    const obj = await readJsonObject<LockRecord>(locksFileName(scope));
    const suffix = ":" + agentId;
    const out: string[] = [];
    for (const [key, record] of Object.entries(obj)) {
      if (!record?.locked) continue;
      if (!key.endsWith(suffix)) continue;
      out.push(key.slice(0, key.length - suffix.length));
    }
    return out;
  }

  /** Every lock row inside one workspace scope (diagnostics/tests). */
  async listAll(workspaceId?: string): Promise<AgentLockEntry[]> {
    const scope = workspaceId ?? UNSCOPED_WORKSPACE;
    const obj = await readJsonObject<LockRecord>(locksFileName(scope));
    const entries: AgentLockEntry[] = [];
    for (const [key, record] of Object.entries(obj)) {
      if (!record?.locked) continue;
      const sep = key.indexOf(":");
      if (sep <= 0) continue;
      entries.push({
        channelId: key.slice(0, sep),
        agentId: key.slice(sep + 1),
        lockedAt: record.lockedAt,
      });
    }
    return entries;
  }

  /** Drop every lock in a workspace scope (isolated to that workspace). */
  async clearAll(workspaceId?: string): Promise<void> {
    const scope = workspaceId ?? UNSCOPED_WORKSPACE;
    await ensureScopeDir(scope);
    await mutateJsonObject<LockRecord>(locksFileName(scope), (obj) => {
      for (const key of Object.keys(obj)) delete obj[key];
    });
  }

  /** Test-only: clear the in-process workspace memo so a re-read hits disk. */
  resetCacheForTests(): void {
    channelWorkspaceCache.clear();
  }

  /** Absolute path of a scope's lock file (diagnostics/tests). */
  pathForWorkspace(workspaceId: string): string {
    return lockFilePathForWorkspace(workspaceId);
  }

  /** Serialized read-modify-write escape hatch for callers needing both scopes. */
  withLock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
    return withStoreLock("json:" + locksFileName(workspaceId), fn);
  }
}

export const agentLockStore = new AgentLockStore();

