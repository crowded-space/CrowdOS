import { safeSet } from '../../src/config/desktop-storage';
import { stripToolCalls } from '@crowdspace/shared';
import { capMessagesMirror } from '../message-pagination';
import type { PageCursor } from '../message-pagination';
import {
  getActiveApiKey,
  getActivePin,
  getActiveWorkspaceId,
} from '../../src/api/client';
import { getPin, withTenantHeaders } from '../../src/config/pin';
import type {
  Agent,
  AgentStatus,
  Workspace,
  Message,
  ModelProfile,
  InstructionModule,
  ModelModule,
  ToolkitModule,
  RuntimeOverride,
  Tool,
  Role,
  Channel,
  Category,
  ConstraintsModule,
  CapabilitiesModule,
  ComposerMode,
  ToolExecution,
  rightPanelView,
} from '../../types/crowd-os';

// UX-7: DEMO_FALLBACK honesty — when false, outages show errors, not seeded demo data
export const DEMO_FALLBACK: boolean = (() => {
  try {
    const viteFlag = (import.meta as unknown as { env?: Record<string, string> })?.env?.VITE_DEMO_FALLBACK;
    if (viteFlag === 'true') return true;
    if (viteFlag === 'false') return false;
  } catch {}
  try {
    const nodeFlag = (typeof process !== 'undefined' ? (process as unknown as { env?: Record<string, string> })?.env?.DEMO_FALLBACK : undefined);
    if (nodeFlag === 'true') return true;
    if (nodeFlag === 'false') return false;
  } catch {}
  return false;
})();

export interface ApprovalRequest {
  id: string;
  runId: string;
  tool: string;
  argsPreview: Record<string, unknown> | null;
  riskClass: string;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  channelId?: string | null;
  scope?: string | null;
  expiresAt?: string | null;
  requestedBy?: string | null;
}

export interface ArtifactRow {
  id: string;
  runId: string | null;
  workspaceId: string;
  producerAgent: string;
  artifactType: string;
  path: string | null;
  beforeHash: string | null;
  afterHash: string | null;
  patch: string | null;
  contentRef: string | null;
  createdAt: string;
  metadata?: Record<string, unknown> | null;
}

export interface jobRow {
  runId: string;
  channelId: string;
  agentIds: string[];
  runtime: string | null;
  status: string;
  step?: string | null;
  elapsedMs?: number | null;
  tokens?: number | null;
  promptTokens?: number | null;
  cost?: number | null;
  contextPct?: number | null;
  rolledBackFrom?: string | null;
  firstSeenAt: string;
  updatedAt: string;
  workspaceId?: string | null;
  agentNames?: Record<string, string>;
  channelName?: string | null;
}

export interface resolvedRuntimeInfo {
  runtime: string;
  rolledBackFrom?: string | null;
  runId?: string | null;
  updatedAt: string;
}

export type inboxKind = 'approval' | 'failure' | 'mention';
export interface inboxItem {
  id: string;
  kind: inboxKind;
  title: string;
  detail: string | null;
  channelId: string | null;
  runId: string | null;
  approvalId: string | null;
}

export interface draftRow {
  text: string;
  mentionIds: string[];
  runtime: string | null;
  mountSnapshot: { path: string | null; source: string | null } | null;
  updatedAt: string;
}

export type outboxStatus = 'queued' | 'failed';
export interface outboxEntry {
  id: string;
  channelId: string;
  content: string;
  mentionIds: string[];
  runtimeMode: string | null;
  queuedAt: string;
  status: outboxStatus;
}

export type appliesTo = 'current' | 'next';

export interface CrowdOSState {
  // Data
  workspaces: Workspace[];
  agents: Agent[];
  messages: Message[];
  modelProfiles: ModelProfile[];
  instructionModules: InstructionModule[];
  modelModules: ModelModule[];
  toolkitModules: ToolkitModule[];
  constraintsModules: ConstraintsModule[];
  capabilitiesModules: CapabilitiesModule[];
  runtimeOverrides: RuntimeOverride[];
  tools: Tool[];
  roles: Role[];
  archivedChannels: Channel[];

  // Budget Telemetry
  globalSoftCap: number;
  perProviderBudget: Record<string, { softCap: number; used: number; resetPeriod: 'daily' | 'weekly' | 'monthly' | 'never'; lastResetAt?: string }>;
  totalTokensConsumed: number;

  // Selection & UI
  activeWorkspaceId: string | null;
  activeChannelId: string | null;
  selectedAgentId: string | null;
  selectedSandboxFile: string | null;
  selectedSandboxRoot: 'effective' | 'workspace-local' | null;
  filesystemRevision: number;
  rightPanelView: rightPanelView;
  browserFrameByWorkspace: Record<string, { dataUrl: string; ts: number }>;
  browserStateByWorkspace: Record<string, { open: boolean; url: string | null; title: string | null }>;
  startBrowserWatch: (workspaceId?: string) => void;
  stopBrowserWatch: (workspaceId?: string) => void;
  leftSidebarCollapsed: boolean;
  settingsModalOpen: boolean;
  agentProfileModalOpen: boolean;
  workspaceSettingsTab: string;

  // Search & Filters
  chatSearchQuery: string;

  // Composer Mode State
  selectedMode: ComposerMode;
  isPinned: boolean;
  pinnedModeByChannel: Record<string, ComposerMode>;
  setMode: (mode: ComposerMode, channelId?: string) => void;
  togglePin: () => void;
  hydrateChannelPin: (channelId: string) => Promise<void>;
  resetOnChannelChange: (channelId?: string) => void;

  // Async indicators
  isFetchingWorkspaces: boolean;
  workspacesBootstrapped: boolean;
  isCreatingWorkspace: boolean;
  isUpdatingWorkspace: boolean;
  isDatabaseOffline: boolean;
  databaseErrorMessage: string | null;
  workspaceError: string | null;

  // Workspace actions
  fetchWorkspaces: () => Promise<void>;
  createWorkspace: (name: string, dbUrl?: string, icon?: string) => Promise<void>;
  updateWorkspace: (id: string, patch: { name?: string; icon?: string; databaseUrl?: string | null; storagePreference?: 'default' | 'local' }) => Promise<void>;
  deleteWorkspace: (id: string, opts?: { flush?: boolean }) => Promise<void>;
  enterWorkspace: (id: string) => Promise<void>;
  leaveWorkspace: () => void;
  dbSyncStatus: {
    storagePreference: 'default' | 'local';
    tier: 'dual' | 'local';
    dbConfigured: boolean;
    dbReachable: boolean;
    dbSync: { dbWorkspaceId: string | null; state: string; updatedAt: string } | null;
    backlog: number;
    backlogNotice: boolean;
    suggestion?: string;
  } | null;
  isSyncing: boolean;
  fetchDbSync: (id?: string) => Promise<void>;
  setStoragePreference: (id: string, preference: 'default' | 'local') => Promise<void>;
  resolveDbConflict: (id: string, choice: 'flush-local' | 'flush-db' | 'change-db') => Promise<any>;
  syncNow: (id: string) => Promise<any>;
  rebuildRag: (id: string) => Promise<any>;
  clearTenantSlices: () => void;
  setActiveChannel: (id: string) => Promise<void>;

  // Message actions
  addMessage: (msg: Omit<Message, 'id' | 'timestamp'> & { runtimeMode?: string }) => void;
  clearChannelMessages: (channelId: string) => void;

  // PERF-5 pagination state
  channelCursors: Record<string, PageCursor | null>;
  isLoadingOlder: boolean;
  loadOlderMessages: () => Promise<void>;

  // Jump-to-message
  messageLocateTarget: { channelId: string; messageId: string } | null;
  openMessageAt: (target: { channelId: string; messageId: string }) => Promise<void>;
  clearMessageLocate: () => void;

  // Agent actions
  addAgent: (agent: Omit<Agent, 'id' | 'createdAt' | 'lastActive'>) => Promise<void>;
  updateAgentStatus: (id: string, status: Agent['status']) => void;
  updateAgent: (id: string, patch: Partial<Agent>) => Promise<void>;
  deleteAgent: (id: string) => Promise<void>;
  openAgentProfileModal: (agentId: string) => void;
  closeAgentProfileModal: () => void;

  // Model Profile CRUD
  addModelProfile: (profile: Omit<ModelProfile, 'id' | 'createdAt'>) => Promise<void>;
  updateModelProfile: (id: string, patch: Partial<ModelProfile>) => Promise<void>;
  deleteModelProfile: (id: string) => Promise<void>;

  // Module actions
  addInstructionModule: (mod: Omit<InstructionModule, 'id' | 'createdAt'>) => Promise<void>;
  updateInstructionModule: (id: string, patch: Partial<InstructionModule>) => Promise<void>;
  deleteInstructionModule: (id: string) => Promise<void>;

  addModelModule: (mod: Omit<ModelModule, 'id' | 'createdAt'>) => Promise<void>;
  updateModelModule: (id: string, patch: Partial<ModelModule>) => Promise<void>;
  deleteModelModule: (id: string) => Promise<void>;

  addToolkitModule: (mod: Omit<ToolkitModule, 'id' | 'createdAt'>) => Promise<void>;
  updateToolkitModule: (id: string, patch: Partial<ToolkitModule>) => Promise<void>;
  deleteToolkitModule: (id: string) => Promise<void>;

  addConstraintsModule: (mod: Omit<ConstraintsModule, 'id' | 'createdAt'>) => Promise<void>;
  updateConstraintsModule: (id: string, patch: Partial<ConstraintsModule>) => Promise<void>;
  deleteConstraintsModule: (id: string) => Promise<void>;

  addCapabilitiesModule: (mod: Omit<CapabilitiesModule, 'id' | 'createdAt'>) => Promise<void>;
  updateCapabilitiesModule: (id: string, patch: Partial<CapabilitiesModule>) => Promise<void>;
  deleteCapabilitiesModule: (id: string) => Promise<void>;

  // Override actions
  addRuntimeOverride: (override: Omit<RuntimeOverride, 'id' | 'createdAt'>) => void;
  toggleRuntimeOverride: (id: string, active: boolean) => void;
  deleteRuntimeOverride: (id: string) => void;

  // Layout UI Toggles
  setRightPanelView: (view: rightPanelView) => void;
  toggleLeftSidebar: () => void;
  setSettingsModalOpen: (open: boolean) => void;
  setWorkspaceSettingsTab: (tab: string) => void;
  toggleCategoryCollapse: (categoryId: string) => void;
  deleteCategory: (categoryId: string) => Promise<void>;
  createCategory: (name: string) => Promise<void>;
  createChannel: (categoryId: string | null, name: string, description?: string) => Promise<void>;
  deleteChannel: (channelId: string) => Promise<void>;
  archiveChannel: (channelId: string, archive: boolean) => Promise<void>;
  reorderCategory: (categoryId: string, direction: 'up' | 'down') => Promise<void>;
  reorderChannel: (channelId: string, direction: 'up' | 'down') => Promise<void>;

  setSelectedSandboxFile: (file: string | null, root?: 'effective' | 'workspace-local' | null) => void;
  incrementFilesystemRevision: () => void;

  // Tools Setup Toggle
  toggleToolEnabled: (toolId: string) => void;

  // Roles Mutation
  addRole: (role: Omit<Role, 'id'>) => void;
  updateRole: (id: string, patch: Partial<Role>) => void;
  reorderRoles: (startIndex: number, endIndex: number) => void;
  deleteRole: (id: string) => void;

  // Budget Actions
  fetchBudget: () => Promise<void>;
  updateBudget: (globalSoftCap?: number, perProviderBudget?: any) => Promise<void>;
  resetBudget: () => Promise<void>;

  // UX-1 cancel + UX-5 background continuity
  channelSeq: Record<string, number>;
  reconnectDigest: { message: string; visible: boolean } | null;
  cancellingByAgent: Record<string, boolean>;
  cancelRun: (channelId: string, agentId?: string, runId?: string) => void;
  clearReconnectDigest: () => void;
  emitChannelJoin: (channelId: string, workspaceId?: string | null) => void;
  isChannelMuted: (channelId: string) => boolean;

  // UX-2 Approval cards
  approvalRequests: ApprovalRequest[];
  decideApproval: (approvalId: string, decision: 'approved' | 'denied', scope?: string | null) => Promise<void>;

  // UX-3 Diff review
  artifactsByRun: Record<string, ArtifactRow[]>;
  fetchArtifacts: (runId: string) => Promise<void>;
  artifactsFetching: Record<string, boolean>;
  artifactsFetchError: Record<string, string | null>;
  applyDiff: (artifactId: string) => Promise<void>;
  revertDiff: (artifactId: string) => Promise<void>;
  diffBusy: string | null;
  setDiffBusy: (busy: string | null) => void;
  diffError: string | null;
  setDiffError: (message: string | null) => void;
  clearDiffError: () => void;
  applyAllDiffs: (runId: string) => Promise<void>;
  restoreRun: (runId: string) => Promise<void>;
  restoreAuditByRun: Record<string, { restoredAt: string; files: string[] }>;
  runRuntimeByRun: Record<string, string>;
  /** Stage 6B: latest resolved runtime + honest rollback metadata per channel (Invariant #9). */
  lastResolvedRuntimeByChannel: Record<string, resolvedRuntimeInfo>;

  // Phase D: jobs + inbox
  jobsByRun: Record<string, jobRow>;
  hydrateRuns: (workspaceId?: string | null) => Promise<void>;
  hydratePendingApprovals: (workspaceId?: string | null) => Promise<void>;
  stopRun: (runId: string) => void;
  inboxDeferred: Record<string, true>;
  deferLater: (approvalId: string) => void;
  undeferInbox: (approvalId: string) => void;
  inboxItems: () => inboxItem[];

  // Phase E: drafts, outbox, follow-up scope
  draftByChannel: Record<string, draftRow>;
  setDraft: (channelId: string, patch: Partial<Omit<draftRow, 'updatedAt'>>) => void;
  clearDraft: (channelId: string) => void;
  draftExpandNonce: number;
  bumpDraftExpandNonce: () => void;

  outbox: outboxEntry[];
  queueSend: (entry: { channelId: string; content: string; mentionIds?: string[]; runtimeMode?: string | null }) => string;
  flushOutbox: () => void;
  removeOutboxEntry: (id: string) => void;

  appliesTo: Record<string, appliesTo>;
  setAppliesTo: (channelId: string, scope: appliesTo) => void;

  // UX-4 Edit/regenerate/retry
  editResend: (originalMessageId: string, newContent: string) => void;
  regenerate: (messageId: string) => void;
  retryRun: (runId: string) => Promise<void>;
}

export type StoreSet = (
  partial: CrowdOSState | Partial<CrowdOSState> | ((state: CrowdOSState) => CrowdOSState | Partial<CrowdOSState>),
  replace?: false,
) => void;
export type StoreGet = () => CrowdOSState;

// ─── Storage & serialization helpers ────────────────────────────────────────

export function safeParseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function loadSeqCursors(): Record<string, number> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem('crowdos_seq_cursors');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed as Record<string, number>;
    }
  } catch {}
  return {};
}

export function persistSeqCursors(map: Record<string, number>) {
  if (typeof localStorage === 'undefined') return;
  try { localStorage.setItem('crowdos_seq_cursors', JSON.stringify(map)); } catch {}
}

let _persistSeqTimer: ReturnType<typeof setTimeout> | null = null;
export function schedulePersistSeqCursors(map: Record<string, number>) {
  if (typeof localStorage === 'undefined') return;
  if (_persistSeqTimer) return;
  _persistSeqTimer = setTimeout(() => {
    _persistSeqTimer = null;
    try {
      const idle = (globalThis as any).requestIdleCallback as ((cb: () => void) => void) | undefined;
      if (idle) idle(() => persistSeqCursors(map));
      else persistSeqCursors(map);
    } catch { persistSeqCursors(map); }
  }, 500);
}

const JOBS_MIRROR_KEY = 'crowdos_jobs_by_run';
const JOBS_MIRROR_CAP = 200;

function parseJobsMirror(raw: string): Record<string, jobRow> {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, jobRow> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const row = value as Partial<jobRow>;
    if (typeof row.runId !== 'string' || !row.runId) continue;
    if (typeof row.channelId !== 'string' || !row.channelId) continue;
    const workspaceId = typeof row.workspaceId === 'string' && row.workspaceId.trim() !== '' ? row.workspaceId.trim() : undefined;
    const channelName = typeof row.channelName === 'string' && row.channelName.trim() !== '' ? row.channelName.trim() : undefined;
    const rolledBackFrom = typeof row.rolledBackFrom === 'string' && row.rolledBackFrom.trim() !== '' ? row.rolledBackFrom.trim() : undefined;
    let agentNames: Record<string, string> | undefined;
    if (row.agentNames && typeof row.agentNames === 'object' && !Array.isArray(row.agentNames)) {
      const clean: Record<string, string> = {};
      for (const [aid, name] of Object.entries(row.agentNames as Record<string, unknown>)) {
        if (typeof name === 'string' && name.trim() !== '') clean[aid] = name.trim();
      }
      if (Object.keys(clean).length > 0) agentNames = clean;
    }
    out[key] = {
      runId: row.runId,
      channelId: row.channelId,
      agentIds: Array.isArray(row.agentIds)
        ? row.agentIds.filter((a): a is string => typeof a === 'string')
        : [],
      runtime: typeof row.runtime === 'string' ? row.runtime : null,
      status: typeof row.status === 'string' ? row.status : 'unknown',
      step: typeof row.step === 'string' ? row.step : null,
      elapsedMs: typeof row.elapsedMs === 'number' ? row.elapsedMs : null,
      tokens: typeof row.tokens === 'number' ? row.tokens : null,
      ...(typeof row.promptTokens === 'number' ? { promptTokens: row.promptTokens } : {}),
      cost: typeof row.cost === 'number' ? row.cost : null,
      ...(typeof row.contextPct === 'number' ? { contextPct: row.contextPct } : {}),
      ...(rolledBackFrom ? { rolledBackFrom } : {}),
      firstSeenAt: typeof row.firstSeenAt === 'string' ? row.firstSeenAt : new Date().toISOString(),
      updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : new Date().toISOString(),
      ...(workspaceId ? { workspaceId } : {}),
      ...(agentNames ? { agentNames } : {}),
      ...(channelName ? { channelName } : {}),
    };
  }
  return out;
}

export function loadJobsByRun(activeWorkspaceId?: string | null, allowedChannelIds?: Set<string>): Record<string, jobRow> {
  if (typeof localStorage === 'undefined') return {};
  if (!activeWorkspaceId) return {};
  try {
    const raw = localStorage.getItem(JOBS_MIRROR_KEY);
    if (!raw) return {};
    const all = parseJobsMirror(raw);
    const out: Record<string, jobRow> = {};
    for (const [key, row] of Object.entries(all)) {
      if (row.workspaceId) {
        if (row.workspaceId === activeWorkspaceId) out[key] = row;
      } else if (allowedChannelIds && allowedChannelIds.has(row.channelId)) {
        out[key] = { ...row, workspaceId: activeWorkspaceId };
      }
    }
    return out;
  } catch { return {}; }
}

export function persistJobsByRun(map: Record<string, jobRow>, activeWorkspaceId?: string | null) {
  if (typeof localStorage === 'undefined') return;
  try {
    const merged: Record<string, jobRow> = {};
    if (activeWorkspaceId) {
      try {
        const raw = localStorage.getItem(JOBS_MIRROR_KEY);
        if (raw) {
          const existing = parseJobsMirror(raw);
          for (const [k, row] of Object.entries(existing)) {
            if (row.workspaceId && row.workspaceId !== activeWorkspaceId) {
              merged[k] = row;
            }
          }
        }
      } catch {}
    }
    for (const [k, row] of Object.entries(map)) {
      merged[k] = activeWorkspaceId && !row.workspaceId
        ? { ...row, workspaceId: activeWorkspaceId }
        : row;
    }
    const rows = Object.values(merged)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .slice(0, JOBS_MIRROR_CAP);
    const capped: Record<string, jobRow> = {};
    for (const row of rows) capped[row.runId] = row;
    safeSet(JOBS_MIRROR_KEY, JSON.stringify(capped));
  } catch {}
}

const DRAFTS_MIRROR_KEY = 'crowdos_drafts';

export function loadDraftByChannel(): Record<string, draftRow> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(DRAFTS_MIRROR_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, draftRow> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const row = value as Partial<draftRow>;
      out[key] = {
        text: typeof row.text === 'string' ? row.text : '',
        mentionIds: Array.isArray(row.mentionIds)
          ? row.mentionIds.filter((a): a is string => typeof a === 'string')
          : [],
        runtime: typeof row.runtime === 'string' ? row.runtime : null,
        mountSnapshot:
          row.mountSnapshot && typeof row.mountSnapshot === 'object'
            ? {
                path: typeof (row.mountSnapshot as { path?: unknown }).path === 'string'
                  ? (row.mountSnapshot as { path: string }).path
                  : null,
                source: typeof (row.mountSnapshot as { source?: unknown }).source === 'string'
                  ? (row.mountSnapshot as { source: string }).source
                  : null,
              }
            : null,
        updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : new Date().toISOString(),
      };
    }
    return out;
  } catch { return {}; }
}

function persistDraftByChannel(map: Record<string, draftRow>) {
  if (typeof localStorage === 'undefined') return;
  try { safeSet(DRAFTS_MIRROR_KEY, JSON.stringify(map)); } catch {}
}

let _persistDraftTimer: ReturnType<typeof setTimeout> | null = null;
export function schedulePersistDraftByChannel(map: Record<string, draftRow>) {
  if (typeof localStorage === 'undefined') return;
  if (_persistDraftTimer) return;
  _persistDraftTimer = setTimeout(() => {
    _persistDraftTimer = null;
    try {
      const idle = (globalThis as any).requestIdleCallback as ((cb: () => void) => void) | undefined;
      if (idle) idle(() => persistDraftByChannel(map));
      else persistDraftByChannel(map);
    } catch { persistDraftByChannel(map); }
  }, 500);
}

const OUTBOX_MIRROR_KEY = 'crowdos_outbox';

export function loadOutbox(): outboxEntry[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(OUTBOX_MIRROR_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: outboxEntry[] = [];
    for (const value of parsed) {
      if (!value || typeof value !== 'object') continue;
      const row = value as Partial<outboxEntry>;
      if (typeof row.id !== 'string' || !row.id) continue;
      if (typeof row.channelId !== 'string' || !row.channelId) continue;
      out.push({
        id: row.id,
        channelId: row.channelId,
        content: typeof row.content === 'string' ? row.content : '',
        mentionIds: Array.isArray(row.mentionIds)
          ? row.mentionIds.filter((a): a is string => typeof a === 'string')
          : [],
        runtimeMode: typeof row.runtimeMode === 'string' ? row.runtimeMode : null,
        queuedAt: typeof row.queuedAt === 'string' ? row.queuedAt : new Date().toISOString(),
        status: row.status === 'failed' ? 'failed' : 'queued',
      });
    }
    return out;
  } catch { return []; }
}

export function persistOutbox(rows: outboxEntry[]) {
  if (typeof localStorage === 'undefined') return;
  try { safeSet(OUTBOX_MIRROR_KEY, JSON.stringify(rows)); } catch {}
}

export function isChannelMutedLS(channelId: string): boolean {
  if (typeof localStorage === 'undefined' || !channelId) return false;
  try {
    if (localStorage.getItem(`crowdos_mute_${channelId}`) === 'true') return true;
    const raw = localStorage.getItem('crowdos_muted_channels');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed[channelId]) return true;
    }
  } catch {}
  return false;
}

export function unwrapEnvelope(raw: any): { payload: any; seq: number | null; type?: string; eventId?: string } {
  if (raw && typeof raw === 'object' && 'payload' in raw && ('eventId' in raw || 'type' in raw || 'seq' in raw)) {
    return { payload: raw.payload, seq: raw.seq ?? null, type: raw.type, eventId: raw.eventId };
  }
  return { payload: raw, seq: raw?.seq ?? null, type: raw?.type, eventId: raw?.eventId };
}

export function isForeignWorkspacePayload(payload: any, activeWorkspaceId: string | null): boolean {
  const wid = payload?.workspaceId;
  return typeof wid === 'string' && wid.length > 0 && wid !== activeWorkspaceId;
}

export async function readApiError(response: Response, fallback: string): Promise<Error> {
  try {
    const body = await response.json() as { message?: string; error?: string };
    return new Error(body.message || body.error || fallback);
  } catch {
    return new Error(fallback);
  }
}

export async function fetchJsonOrThrow<T>(url: string, init: RequestInit, fallback: string): Promise<T> {
  const response = await fetch(url, withTenantHeaders(init));
  if (!response.ok) {
    throw await readApiError(response, fallback);
  }
  return response.json() as Promise<T>;
}

export async function fetchNoContentOrThrow(url: string, init: RequestInit, fallback: string): Promise<void> {
  const response = await fetch(url, withTenantHeaders(init));
  if (!response.ok) {
    throw await readApiError(response, fallback);
  }
}

export function mapBackendChannel(channel: any): Channel {
  return {
    id: channel.id,
    name: channel.name,
    description:
      typeof channel.description === 'string' && channel.description.trim()
        ? channel.description
        : '',
    unreadCount: 0,
    hasMention: false,
    categoryId: channel.categoryId ?? null,
    type: channel.type,
    position: channel.position,
    archivedAt: channel.archivedAt ?? null,
  };
}

export function getFirstChannelId(workspace?: Workspace): string | null {
  return workspace?.channels?.[0]?.id || workspace?.categories.flatMap(category => category.channels)[0]?.id || null;
}

export function buildStoreAuthHeaders(wsId?: string | null): Record<string, string> {
  const headers: Record<string, string> = {};
  const resolvedWsId = wsId ?? getActiveWorkspaceId();
  const pin = getActivePin() || getPin();
  const apiKey = getActiveApiKey();
  if (resolvedWsId) headers['x-workspace-id'] = resolvedWsId;
  if (pin) headers['x-pin'] = pin;
  if (apiKey) headers['x-api-key'] = apiKey;
  return headers;
}

export function getHashWorkspaceId(): string | null {
  if (typeof window === 'undefined' || !window.location.hash) return null;
  const hash = window.location.hash.replace(/^#\/?/, '').trim();
  if (!hash) return null;
  if (hash.includes('channel=') || hash.includes('run=') || hash.includes('inbox=') || hash.includes('view=')) {
    return null;
  }
  const parts = hash.split('/').map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  try {
    return decodeURIComponent(parts[0]);
  } catch {
    return parts[0];
  }
}

export function getHashChannelId(): string | null {
  if (typeof window === 'undefined' || !window.location.hash) return null;
  const hash = window.location.hash.replace(/^#\/?/, '').trim();
  if (!hash) return null;
  if (hash.includes('run=') || hash.includes('inbox=') || hash.includes('view=')) return null;
  if (hash.includes('channel=')) {
    const m = hash.match(/channel=([^&]+)/);
    return m ? decodeURIComponent(m[1]) : null;
  }
  const parts = hash.split('/').map((p) => p.trim()).filter(Boolean);
  const raw = parts[parts.length - 1];
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function pushChannelHistory(workspaceId: string | null, channelId: string | null, replace = false) {
  if (typeof window === 'undefined') return;
  if (!workspaceId || !channelId) return;
  const next = `#${workspaceId}/${channelId}`;
  if (window.location.hash === next) return;
  try {
    if (replace) window.history.replaceState({ workspaceId, channelId }, '', next);
    else window.history.pushState({ workspaceId, channelId }, '', next);
  } catch {}
}

export function persistActiveChannel(channelId: string | null) {
  if (typeof localStorage === 'undefined') return;
  if (channelId) localStorage.setItem('crowdos_active_channel', channelId);
  else localStorage.removeItem('crowdos_active_channel');
}

export function writeMessagesMirror(messages: Message[]) {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem('crowdos_messages', JSON.stringify(capMessagesMirror(messages)));
  } catch {}
}

let _writeMirrorTimer: ReturnType<typeof setTimeout> | null = null;
let _pendingMirrorMessages: Message[] | null = null;
export function scheduleWriteMessagesMirror(messages: Message[]) {
  _pendingMirrorMessages = messages;
  if (_writeMirrorTimer) return;
  _writeMirrorTimer = setTimeout(() => {
    const toWrite = _pendingMirrorMessages;
    _pendingMirrorMessages = null;
    _writeMirrorTimer = null;
    if (toWrite) {
      const idle = (globalThis as any).requestIdleCallback as ((cb: () => void) => void) | undefined;
      if (idle) idle(() => writeMessagesMirror(toWrite));
      else writeMessagesMirror(toWrite);
    }
  }, 500);
}

export function flushWriteMessagesMirrorImmediate(messages: Message[]) {
  if (_writeMirrorTimer) { clearTimeout(_writeMirrorTimer); _writeMirrorTimer = null; _pendingMirrorMessages = null; }
  writeMessagesMirror(messages);
}

function hydrateStructuredToolCall(tc: any): ToolExecution {
  const input = typeof tc.args === 'string'
    ? tc.args
    : tc.args !== undefined && tc.args !== null
      ? (() => { try { return JSON.stringify(tc.args, null, 2); } catch { return String(tc.args); } })()
      : typeof tc.input === 'string'
        ? tc.input
        : '';
  const rawResult = tc.result !== undefined ? tc.result : tc.output;
  const output = typeof rawResult === 'string'
    ? rawResult
    : rawResult !== undefined && rawResult !== null
      ? (() => { try { return JSON.stringify(rawResult, null, 2); } catch { return String(rawResult); } })()
      : '';
  let status: 'success' | 'error' = 'success';
  if (tc.status === 'error' || tc.success === false) {
    status = 'error';
  } else if (rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult)) {
    const rec = rawResult as Record<string, unknown>;
    if (rec.ok === false || (typeof rec.error === 'string' && rec.error.length > 0)) {
      status = 'error';
    }
  } else if (typeof output === 'string' && (output.startsWith('Error:') || output.startsWith('error:'))) {
    status = 'error';
  }
  return {
    ...(typeof tc.callId === 'string' && tc.callId ? { callId: tc.callId } : {}),
    name: String(tc.name || tc.toolName || 'tool'),
    input,
    output,
    durationMs: typeof tc.durationMs === 'number' && Number.isFinite(tc.durationMs) ? tc.durationMs : 0,
    status,
  };
}

export function mapBackendMessage(msg: any): Message {
  const streamTurnId =
    typeof msg.streamTurnId === 'string' && msg.streamTurnId
      ? msg.streamTurnId
      : typeof msg.metadata?.streamTurnId === 'string' && msg.metadata.streamTurnId
        ? msg.metadata.streamTurnId
        : undefined;
  return {
    id: msg.id,
    ...(streamTurnId ? { streamTurnId } : {}),
    type: msg.type || (msg.authorType === 'user' ? 'human' : msg.authorType === 'system' ? 'system' : 'agent'),
    content: stripToolCalls(msg.content || ''),
    authorId: msg.authorId,
    authorName: msg.authorName,
    authorAvatar: msg.authorType === 'user' ? undefined : '🤖',
    channelId: msg.channelId,
    timestamp: new Date(msg.timestamp).toISOString(),
    metadata: msg.metadata
      ? {
          ...msg.metadata,
          monologue: msg.metadata.monologue ? stripToolCalls(msg.metadata.monologue) : undefined,
        }
      : undefined,
    toolExecution: msg.toolExecution || undefined,
  };
}

/**
 * Hydrate persisted REST rows from `/api/channels/:id/messages`, preserving both
 * server-merged `tool_execution` rows and raw persisted `toolCalls[]` arrays so
 * tool cards always survive channel switch & page reload.
 */
export function mapBackendMessages(rows: any[]): Message[] {
  const out: Message[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const rawToolCalls = Array.isArray(row.toolCalls) ? row.toolCalls : [];
    const ts = new Date(row.timestamp || Date.now()).toISOString();

    if (row.type === 'tool_execution' && row.toolExecution) {
      out.push(mapBackendMessage(row));
      continue;
    }

    if (rawToolCalls.length > 0) {
      // Emit persisted tool_execution cards before the owning agent message so
      // MainChatArea folds them deterministically into that agent bubble.
      for (let i = 0; i < rawToolCalls.length; i++) {
        const tc = rawToolCalls[i];
        if (!tc || typeof tc !== 'object' || typeof (tc.name ?? tc.toolName) !== 'string') continue;
        const hydrated = hydrateStructuredToolCall(tc);
        out.push({
          id: `tool-${row.id}-${i}`,
          type: 'tool_execution',
          content: '',
          authorId: row.authorId,
          authorName: row.authorName || 'Agent',
          authorAvatar: '🤖',
          channelId: row.channelId,
          timestamp: ts,
          toolExecution: hydrated,
        });
      }
      // Pure internal tool-result audit rows do not emit a duplicate agent bubble.
      if (row.isInternalMonologue) {
        continue;
      }
    }

    out.push(mapBackendMessage(row));
  }
  return out;
}

export function toBackendAgentStatus(status?: AgentStatus): 'idle' | 'working' | 'paused' | 'offline' | undefined {
  if (!status) return undefined;
  if (status === 'paused' || status === 'offline' || status === 'idle' || status === 'working') return status;
  if (status === 'active' || status === 'thinking' || status === 'delegating' || status === 'executing') return 'working';
  return 'offline';
}
