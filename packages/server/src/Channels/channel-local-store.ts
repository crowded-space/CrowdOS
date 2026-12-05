// ─── Channel/Category Local Store (C3 local-first) ─────────────────────
// File truth for categories + channels when no DATABASE_URL is configured.
//
// Canon (mock-structure-polished): these rows live INSIDE their workspace:
//
//   <workspaceFolder>/vfs/.crowdos/categories.json   ONLY place for categories
//   <workspaceFolder>/vfs/.crowdos/channels.json     ONLY place for channels
//   <workspaceFolder>/vfs/.crowdos/channel-settings.json
//
// Shapes mirror db/schema.ts rows with ISO-string dates (revived on read), plus
// the canon fsMounts descriptor { scope, mode, mounts[] }, where mode is
// "inherit" (follow the parent level) or "override" (use these mounts).
// ponytail: O(n) scans — single-user local mode only.

import { randomUUID } from "node:crypto";
import {
  DEFAULT_WORKSPACE_SCOPE,
  mutateJsonArray,
  readJsonArray,
  searchableWorkspaceScopes,
} from "../shared/core/local-file.js";

/** Canon mount descriptor carried by categories and channels. */
export type FsMountScope = "workspace" | "category" | "channel";
export type FsMountMode = "default" | "inherit" | "override";

export interface FsMount {
  id: string;
  /** Virtual source path the agent sees (e.g. "/workspace/repository"). */
  source: string;
  /** Virtual target path the agent sees (e.g. "/mnt/repository"). */
  target: string;
  type: string;
  readOnly: boolean;
}

export interface FsMounts {
  scope: FsMountScope;
  mode: FsMountMode;
  mounts: FsMount[];
}

/** Canon default for a child level: follow the parent, declare no mounts. */
export function inheritMounts(scope: FsMountScope): FsMounts {
  return { scope, mode: "inherit", mounts: [] };
}

export interface LocalCategoryRow {
  id: string;
  name: string;
  workspaceId: string | null;
  folderPath: string | null;
  ownedByAgentId: string | null;
  embeddingProfileId: string | null;
  createdBy: string;
  position: number;
  createdAt: string;
  fsMounts?: FsMounts;
}

export interface LocalChannelRow {
  id: string;
  categoryId: string | null;
  workspaceId: string | null;
  folderPath: string | null;
  name: string;
  /** Optional topic line (UI audit §2.14); absent on rows created before it. */
  description?: string | null;
  type: string;
  createdBy: string;
  position: number;
  createdAt: string;
  archivedAt: string | null;
  archivedReason: string | null;
  fsMounts?: FsMounts;
}

const CATEGORIES_FILE = "categories.json";
const CHANNELS_FILE = "channels.json";
const CHANNEL_SETTINGS_FILE = "channel-settings.json";

export interface LocalChannelSettingsRow {
  channelId: string;
  /** §30 scope: the settings PK is (channelId, workspaceId), not channelId alone. */
  workspaceId: string;
  pinnedRuntime: string | null;
  activeAgentId: string | null;
  defaultAgentId: string | null;
  updatedAt: string;
}

function reviveCategory(row: LocalCategoryRow): any {
  return { ...row, createdAt: new Date(row.createdAt), fsMounts: row.fsMounts ?? inheritMounts("category") };
}

function reviveChannel(row: LocalChannelRow): any {
  return {
    ...row,
    createdAt: new Date(row.createdAt),
    archivedAt: row.archivedAt ? new Date(row.archivedAt) : null,
    fsMounts: row.fsMounts ?? inheritMounts("channel"),
  };
}

/** Workspace folders to search when the caller did not name one. */
function scopesFor(workspaceId?: string | null): Array<string | null> {
  return workspaceId && workspaceId.trim() ? [workspaceId] : searchableWorkspaceScopes();
}

/**
 * Locate the FOLDER that physically holds a row, plus the row itself.
 *
 * Canon writes and reads use the same folder, so an update must target the
 * folder the row was found in — not the workspaceId the row merely declares.
 * Those differ for legacy rows (written before per-workspace files existed) and
 * for fixtures that seed a row with an explicit workspaceId into the default
 * folder. Targeting the declared id would write a second copy and leave the
 * original untouched.
 */
async function findCategory(id: string, workspaceId?: string | null): Promise<{ row: LocalCategoryRow; scope: string } | null> {
  for (const scope of scopesFor(workspaceId)) {
    const rows = await readJsonArray<LocalCategoryRow>(CATEGORIES_FILE, scope).catch(() => []);
    const row = rows.find((r) => r.id === id);
    if (row) return { row, scope: scope ?? DEFAULT_WORKSPACE_SCOPE };
  }
  return null;
}

async function findChannel(id: string, workspaceId?: string | null): Promise<{ row: LocalChannelRow; scope: string } | null> {
  for (const scope of scopesFor(workspaceId)) {
    const rows = await readJsonArray<LocalChannelRow>(CHANNELS_FILE, scope).catch(() => []);
    const row = rows.find((r) => r.id === id);
    if (row) return { row, scope: scope ?? DEFAULT_WORKSPACE_SCOPE };
  }
  return null;
}

// ─── Categories ────────────────────────────────────────────────────────

export async function localListCategories(workspaceId?: string | null): Promise<any[]> {
  const rows = await readJsonArray<LocalCategoryRow>(CATEGORIES_FILE, workspaceId);
  return rows
    .filter((r) => !workspaceId || !r.workspaceId || r.workspaceId === workspaceId)
    .slice()
    .sort((a, b) => a.position - b.position)
    .map(reviveCategory);
}

export async function localGetCategory(id: string, workspaceId?: string | null): Promise<any | null> {
  const found = await findCategory(id, workspaceId);
  return found ? reviveCategory(found.row) : null;
}

export async function localCreateCategory(input: {
  id?: string;
  name: string;
  workspaceId?: string | null;
  ownedByAgentId?: string | null;
  embeddingProfileId?: string | null;
  createdBy: string;
  position?: number;
  fsMounts?: FsMounts;
}): Promise<any> {
  if (!input.workspaceId || !String(input.workspaceId).trim()) {
    // Tenant guard (QA audit 2026-09-23): a headerless request used to fall
    // back to the "default" scope and silently misfile the row. Fail loudly
    // instead — callers must name the workspace explicitly.
    throw new Error("localCreateCategory: workspaceId is required (refusing to write to the 'default' scope)");
  }
  const now = new Date().toISOString();
  const workspaceId = input.workspaceId;
  const row: LocalCategoryRow = {
    id: input.id ?? randomUUID(),
    name: input.name,
    workspaceId,
    folderPath: null,
    ownedByAgentId: input.ownedByAgentId ?? null,
    embeddingProfileId: input.embeddingProfileId ?? null,
    createdBy: input.createdBy,
    position: input.position ?? 0,
    createdAt: now,
    fsMounts: input.fsMounts ?? inheritMounts("category"),
  };
  // CHN-006: dup check INSIDE the mutate lock (was check-then-act outside
  // it, so concurrent creates both passed). CHN-006b: return a union
  // instead of throwing, so the route maps it instead of 500.
  let duplicate = false;
  await mutateJsonArray<LocalCategoryRow>(CATEGORIES_FILE, (rows) => {
    if (
      rows.some(
        (r) =>
          (!r.workspaceId || r.workspaceId === workspaceId) &&
          r.name.trim().toLowerCase() === input.name.trim().toLowerCase(),
      )
    ) {
      duplicate = true;
      return;
    }
    rows.push(row);
  }, workspaceId);
  if (duplicate) return { error: "duplicate_name", name: input.name } as const;
  return reviveCategory(row);
}

export async function localUpdateCategory(
  id: string,
  patch: Partial<Pick<LocalCategoryRow, "name" | "ownedByAgentId" | "embeddingProfileId" | "position" | "folderPath" | "workspaceId" | "fsMounts">>,
  workspaceId?: string | null,
): Promise<any | null> {
  const existing = await localGetCategory(id, workspaceId);
  const scope = (await findCategory(id, workspaceId))?.scope ?? workspaceId ?? DEFAULT_WORKSPACE_SCOPE;
  let updated: LocalCategoryRow | null = null;
  await mutateJsonArray<LocalCategoryRow>(CATEGORIES_FILE, (rows) => {
    const idx = rows.findIndex((r) => r.id === id);
    if (idx === -1) return;
    rows[idx] = { ...rows[idx], ...patch, id: rows[idx].id };
    updated = rows[idx];
  }, scope);
  return updated ? reviveCategory(updated) : null;
}

export async function localRemoveCategory(id: string, workspaceId?: string | null): Promise<boolean> {
  const existing = await localGetCategory(id, workspaceId);
  const scope = (await findCategory(id, workspaceId))?.scope ?? workspaceId ?? DEFAULT_WORKSPACE_SCOPE;
  let removed = false;
  await mutateJsonArray<LocalCategoryRow>(CATEGORIES_FILE, (rows) => {
    const next = rows.filter((r) => r.id !== id);
    removed = next.length !== rows.length;
    return next;
  }, scope);
  if (removed) {
    // Cascade: channels in the category go with it (PG ON DELETE CASCADE parity).
    // CHN-019: cascade settings rows too (were orphaned, stale pins could
    // resurrect on id reuse). Message logs are RETAINED deliberately.
    let doomed: string[] = [];
    await mutateJsonArray<LocalChannelRow>(CHANNELS_FILE, (rows) => {
      doomed = rows.filter((r) => r.categoryId === id).map((r) => r.id);
      return rows.filter((r) => r.categoryId !== id);
    }, scope);
    if (doomed.length > 0) {
      const doomedSet = new Set(doomed);
      await mutateJsonArray<LocalChannelSettingsRow>(CHANNEL_SETTINGS_FILE, (rows) =>
        rows.filter((r) => !doomedSet.has(r.channelId)), scope);
    }
  }
  return removed;
}

// ─── Channels ──────────────────────────────────────────────────────────

export async function localListChannels(opts?: {
  limit?: number;
  cursor?: string | null;
  workspaceId?: string | null;
  includeArchived?: boolean;
}): Promise<any[]> {
  const limit = Math.max(1, opts?.limit ?? 200);
  let offset = 0;
  let keyset: { position: number; id: string } | null = null;
  if (opts?.cursor) {
    const sep = opts.cursor.indexOf(":");
    if (sep > 0) {
      const position = Number(opts.cursor.slice(0, sep));
      const id = opts.cursor.slice(sep + 1);
      if (Number.isFinite(position) && id) keyset = { position, id };
    } else {
      const parsed = Number(opts.cursor);
      if (Number.isFinite(parsed) && parsed >= 0) offset = Math.floor(parsed);
    }
  }
  const workspaceId = opts?.workspaceId ?? null;
  const rows = await readJsonArray<LocalChannelRow>(CHANNELS_FILE, workspaceId);
  return rows
    .filter((r) => !workspaceId || !r.workspaceId || r.workspaceId === workspaceId)
    .filter((r) => opts?.includeArchived || r.archivedAt === null)
    .filter((r) => !keyset || r.position > keyset.position || (r.position === keyset.position && r.id > keyset.id))
    .sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1))
    .slice(offset, offset + limit)
    .map(reviveChannel);
}

/** One workspace read for active page rows and every id that shadows a PG replica. */
export async function localChannelListSnapshot(opts?: {
  limit?: number;
  cursor?: string | null;
  workspaceId?: string | null;
  includeArchived?: boolean;
}): Promise<{ rows: any[]; ids: Set<string> }> {
  const limit = Math.max(1, opts?.limit ?? 200);
  let offset = 0;
  let keyset: { position: number; id: string } | null = null;
  if (opts?.cursor) {
    const sep = opts.cursor.indexOf(":");
    if (sep > 0) {
      const position = Number(opts.cursor.slice(0, sep));
      const id = opts.cursor.slice(sep + 1);
      if (Number.isFinite(position) && id) keyset = { position, id };
    } else {
      const parsed = Number(opts.cursor);
      if (Number.isFinite(parsed) && parsed >= 0) offset = Math.floor(parsed);
    }
  }
  const workspaceId = opts?.workspaceId ?? null;
  const rows = await readJsonArray<LocalChannelRow>(CHANNELS_FILE, workspaceId);
  const scopedRows = rows.filter((r) => !workspaceId || !r.workspaceId || r.workspaceId === workspaceId);
  return {
    ids: new Set(scopedRows.map((row) => row.id)),
    rows: scopedRows
      .filter((r) => opts?.includeArchived || r.archivedAt === null)
      .filter((r) => !keyset || r.position > keyset.position || (r.position === keyset.position && r.id > keyset.id))
      .sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1))
      .slice(offset, offset + limit)
      .map(reviveChannel),
  };
}

export async function localGetChannel(id: string, workspaceId?: string | null): Promise<any | null> {
  const found = await findChannel(id, workspaceId);
  return found ? reviveChannel(found.row) : null;
}

export async function localCategoryExists(categoryId: string, workspaceId?: string | null): Promise<boolean> {
  return (await localGetCategory(categoryId, workspaceId)) !== null;
}

function isProtectedGeneralChannel(channel: { name?: unknown }): boolean {
  return String(channel?.name ?? "").trim().toLowerCase() === "general";
}

export async function localCreateChannel(input: {
  id?: string;
  name: string;
  description?: string | null;
  type: string;
  createdBy: string;
  categoryId?: string | null;
  workspaceId?: string | null;
  position?: number;
  fsMounts?: FsMounts;
}): Promise<{ channel?: any; error?: "category" | "duplicate_name"; categoryId?: string; name?: string }> {
  if (!input.workspaceId || !String(input.workspaceId).trim()) {
    // Tenant guard (QA audit 2026-09-23): same contract as categories — a
    // headerless request must fail loudly, not land in the "default" scope.
    // Surfaced as a distinct error so routes/tests can tell it from a truly
    // missing parent category.
    console.error("[localCreateChannel] rejected: workspaceId is required (refusing to write to the 'default' scope)");
    return { error: "category", categoryId: "(missing workspace scope)" };
  }
  const workspaceId = input.workspaceId;
  if (input.categoryId) {
    if (!(await localCategoryExists(input.categoryId, workspaceId))) {
      return { error: "category", categoryId: input.categoryId };
    }
  }

  const now = new Date().toISOString();
  const row: LocalChannelRow = {
    id: input.id ?? randomUUID(),
    categoryId: input.categoryId ?? null,
    workspaceId,
    folderPath: null,
    name: input.name,
    description: input.description ?? null,
    type: input.type,
    createdBy: input.createdBy,
    position: input.position ?? 0,
    createdAt: now,
    archivedAt: null,
    archivedReason: null,
    fsMounts: input.fsMounts ?? inheritMounts("channel"),
  };
  let duplicate = false;
  await mutateJsonArray<LocalChannelRow>(CHANNELS_FILE, (existing) => {
    // CHN-003: archived-excluded, matching the service-level scan. Archived
    // names are reusable; recreating after archive succeeds on both tiers.
    const dupe = existing.find(
      (r) =>
        (!r.workspaceId || r.workspaceId === workspaceId) &&
        r.archivedAt === null &&
        r.name.trim().toLowerCase() === input.name.trim().toLowerCase() &&
        (r.categoryId ?? null) === (input.categoryId ?? null),
    );
    if (dupe) {
      duplicate = true;
      return;
    }
    existing.push(row);
  }, workspaceId);
  if (duplicate) return { error: "duplicate_name", name: input.name };
  return { channel: reviveChannel(row) };
}

export async function localUpdateChannel(
  id: string,
  patch: {
    categoryId?: string | null;
    name?: string;
    description?: string | null;
    position?: number;
    type?: string;
    folderPath?: string | null;
    fsMounts?: FsMounts;
  },
  workspaceId?: string | null,
): Promise<{
  channel?: any;
  error?: "category" | "duplicate_name" | "invalid_name";
  categoryId?: string;
  name?: string;
  notFound?: true;
  conflictGeneral?: true;
}> {
  const scope = (await findChannel(id, workspaceId))?.scope ?? workspaceId ?? DEFAULT_WORKSPACE_SCOPE;
  if (patch.categoryId) {
    if (!(await localCategoryExists(patch.categoryId, scope))) {
      return { error: "category", categoryId: patch.categoryId };
    }
  }
  let updated: LocalChannelRow | null = null;
  let duplicate = false;
  let invalidName = false;
  let conflictGeneral = false;
  await mutateJsonArray<LocalChannelRow>(CHANNELS_FILE, (rows) => {
    const idx = rows.findIndex((r) => r.id === id);
    if (idx === -1) return;
    const current = rows[idx];
    if (patch.name !== undefined && !String(patch.name).trim()) {
      if (isProtectedGeneralChannel(current)) conflictGeneral = true;
      else invalidName = true;
      return;
    }
    if (isProtectedGeneralChannel(current) && patch.type === "archived") {
      conflictGeneral = true;
      return;
    }
    if (patch.name !== undefined || patch.categoryId !== undefined) {
      const targetName = (patch.name ?? current.name).trim().toLowerCase();
      const targetCat = patch.categoryId !== undefined ? patch.categoryId : current.categoryId ?? null;
      const targetArchived = patch.type !== undefined ? patch.type === "archived" : current.archivedAt !== null;
      if (
        !targetArchived &&
        rows.some(
          (r) =>
            r.id !== id &&
            r.archivedAt === null &&
            r.name.trim().toLowerCase() === targetName &&
            (r.categoryId ?? null) === targetCat,
        )
      ) {
        duplicate = true;
        return;
      }
    }
    const next = { ...current };
    if (patch.categoryId !== undefined) next.categoryId = patch.categoryId;
    if (patch.folderPath !== undefined) next.folderPath = patch.folderPath;
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.description !== undefined) next.description = patch.description;
    if (patch.position !== undefined) next.position = patch.position;
    if (patch.fsMounts !== undefined) next.fsMounts = patch.fsMounts;
    if (patch.type !== undefined) {
      next.type = patch.type;
      next.archivedAt = patch.type === "archived" ? new Date().toISOString() : null;
    }
    rows[idx] = next;
    updated = next;
  }, scope);
  if (conflictGeneral) return { conflictGeneral: true };
  if (invalidName) return { error: "invalid_name", name: patch.name };
  if (duplicate) return { error: "duplicate_name", name: patch.name };
  if (!updated) return { notFound: true };
  return { channel: reviveChannel(updated) };
}

export async function localDeleteChannel(
  id: string,
  workspaceId?: string | null,
): Promise<{ deleted?: true; notFound?: true; conflictGeneral?: true }> {
  const found = await findChannel(id, workspaceId);
  if (!found) return { notFound: true };
  let deleted = false;
  let conflictGeneral = false;
  await mutateJsonArray<LocalChannelRow>(
    CHANNELS_FILE,
    (all) => {
      const target = all.find((r) => r.id === id);
      if (!target) return all;
      if (isProtectedGeneralChannel(target)) {
        conflictGeneral = true;
        return all;
      }
      deleted = true;
      return all.filter((r) => r.id !== id);
    },
    found.scope,
  );
  if (conflictGeneral) return { conflictGeneral: true };
  if (!deleted) return { notFound: true };
  await mutateJsonArray<LocalChannelSettingsRow>(
    CHANNEL_SETTINGS_FILE,
    (rows) => rows.filter((r) => r.channelId !== id),
    found.scope,
  ).catch(() => {});
  return { deleted: true };
}

// ─── Channel settings (§6-8 pins: runtime, active agent, default agent) ──
// §30: the settings PK is the (channelId, workspaceId) PAIR. Canon puts the file
// inside the workspace folder, so the file itself scopes the workspace and rows
// are keyed by channelId; workspaceId stays on the row for PG parity.

function settingsScope(workspaceId?: string | null): string {
  return workspaceId && workspaceId.trim() ? workspaceId : DEFAULT_WORKSPACE_SCOPE;
}

export async function localGetChannelSettings(
  channelId: string,
  workspaceId?: string | null,
): Promise<LocalChannelSettingsRow | null> {
  const scope = settingsScope(workspaceId);
  const rows = await readJsonArray<LocalChannelSettingsRow>(CHANNEL_SETTINGS_FILE, scope);
  return rows.find((r) => r.channelId === channelId) ?? null;
}

export async function localUpsertChannelSettings(
  channelId: string,
  patch: { pinnedRuntime?: string | null; activeAgentId?: string | null; defaultAgentId?: string | null },
  workspaceId?: string | null,
): Promise<LocalChannelSettingsRow> {
  const now = new Date().toISOString();
  const scope = settingsScope(workspaceId);
  let result: LocalChannelSettingsRow | null = null;
  await mutateJsonArray<LocalChannelSettingsRow>(CHANNEL_SETTINGS_FILE, (rows) => {
    const idx = rows.findIndex((r) => r.channelId === channelId);
    if (idx === -1) {
      const created: LocalChannelSettingsRow = {
        channelId,
        workspaceId: scope,
        pinnedRuntime: patch.pinnedRuntime ?? null,
        activeAgentId: patch.activeAgentId ?? null,
        defaultAgentId: patch.defaultAgentId ?? null,
        updatedAt: now,
      };
      rows.push(created);
      result = created;
      return;
    }
    const next = { ...rows[idx], workspaceId: scope, updatedAt: now };
    if (patch.pinnedRuntime !== undefined) next.pinnedRuntime = patch.pinnedRuntime;
    if (patch.activeAgentId !== undefined) next.activeAgentId = patch.activeAgentId;
    if (patch.defaultAgentId !== undefined) next.defaultAgentId = patch.defaultAgentId;
    rows[idx] = next;
    result = next;
  }, scope);
  return result!;
}

/** Categories with nested channels (routes/categories.ts list shape parity). */
export async function localListCategoriesWithChannels(opts?: {
  limit?: number;
  offset?: number;
  workspaceId?: string | null;
}): Promise<any[]> {
  const limit = Math.min(200, Math.max(1, opts?.limit ?? 200));
  const offset = Math.max(0, opts?.offset ?? 0);
  const workspaceId = opts?.workspaceId ?? null;
  const [cats, chans] = await Promise.all([
    localListCategories(workspaceId),
    readJsonArray<LocalChannelRow>(CHANNELS_FILE, workspaceId),
  ]);
  return cats.slice(offset, offset + limit).map((cat) => ({
    ...cat,
    channels: chans
      .filter((c) => c.categoryId === cat.id && c.archivedAt == null && (!workspaceId || !c.workspaceId || c.workspaceId === workspaceId))
      .sort((a, b) => a.position - b.position)
      .slice(0, 100)
      .map(reviveChannel),
  }));
}
