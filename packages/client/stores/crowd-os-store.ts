import { create } from 'zustand';
import { socket } from '../src/config/socket';
import { capMessagesMirror, MESSAGE_MIRROR_CAP_PER_CHANNEL } from './message-pagination';
import { resolveApiUrl } from '../src/api/client';
import { setActiveWorkspaceIdGetter } from '../src/config/pin';
import { registerDeepLinkHandler, type DeepLinkParsed } from '../src/config/deep-link';
import type {
  Agent,
  CapabilitiesModule,
  Channel,
  ComposerMode,
  ConstraintsModule,
  InstructionModule,
  ModelModule,
  ModelProfile,
  Role,
  RuntimeOverride,
  ToolkitModule,
  Workspace,
  rightPanelView,
} from '../types/crowd-os';
import {
  initialTools,
  initialRoles,
  initialModelProfiles,
  initialInstructionModules,
  initialModelModules,
  initialToolkitModules,
  initialAgents,
  defaultWorkspaces,
  initialMessages,
} from './initial-data';
import {
  buildStoreAuthHeaders,
  fetchJsonOrThrow,
  fetchNoContentOrThrow,
  getFirstChannelId,
  getHashChannelId,
  getHashWorkspaceId,
  loadDraftByChannel,
  loadJobsByRun,
  loadOutbox,
  loadSeqCursors,
  persistActiveChannel,
  pushChannelHistory,
  safeParseJson,
  toBackendAgentStatus,
  type ApprovalRequest,
  type ArtifactRow,
  type CrowdOSState,
  type appliesTo,
  type draftRow,
  type inboxItem,
  type inboxKind,
  type jobRow,
  type outboxEntry,
  type outboxStatus,
  type resolvedRuntimeInfo,
} from './slices/store-types';
import { registerStreamSlice } from './slices/stream-slice';
import { createWorkspaceSlice } from './slices/workspace-slice';
import { createMessagesSlice } from './slices/messages-slice';
import { createRunsSlice } from './slices/runs-slice';
import { createApprovalsSlice } from './slices/approvals-slice';

export type {
  ApprovalRequest,
  ArtifactRow,
  CrowdOSState,
  appliesTo,
  draftRow,
  inboxItem,
  inboxKind,
  jobRow,
  outboxEntry,
  outboxStatus,
  resolvedRuntimeInfo,
};

// Tenant header source for the global fetch patch (src/config/pin.ts).
// Registered at module load, before any request can fire.
setActiveWorkspaceIdGetter(() => useCrowdOSStore.getState().activeWorkspaceId);

export const useCrowdOSStore = create<CrowdOSState>((set, get) => {
  // Read initial workspace state safely from localStorage (guarded against corrupt JSON)
  let storedWorkspaceId = typeof localStorage !== 'undefined' ? localStorage.getItem('crowdos_active_workspace') : null;
  if (storedWorkspaceId === 'ws-crowdos') {
    storedWorkspaceId = 'crowdos';
    if (typeof localStorage !== 'undefined') {
      try { localStorage.setItem('crowdos_active_workspace', 'crowdos'); } catch {}
    }
  }

  const storedWorkspaces = typeof localStorage !== 'undefined' ? localStorage.getItem('crowdos_workspaces') : null;
  let parsedWorkspaces = safeParseJson<Workspace[]>(storedWorkspaces, defaultWorkspaces);
  if (!Array.isArray(parsedWorkspaces)) parsedWorkspaces = defaultWorkspaces;

  let migratedWorkspaces = false;
  parsedWorkspaces = parsedWorkspaces.map((ws: any) => {
    if (ws.id === 'ws-crowdos') {
      migratedWorkspaces = true;
      return { ...ws, id: 'crowdos' };
    }
    return ws;
  });
  if (migratedWorkspaces && typeof localStorage !== 'undefined') {
    try { localStorage.setItem('crowdos_workspaces', JSON.stringify(parsedWorkspaces)); } catch {}
  }

  const storedAgents = typeof localStorage !== 'undefined' ? localStorage.getItem('crowdos_agents') : null;
  const storedProfiles = typeof localStorage !== 'undefined' ? localStorage.getItem('crowdos_model_profiles') : null;
  const storedMessages = typeof localStorage !== 'undefined' ? localStorage.getItem('crowdos_messages') : null;
  const storedInstructionModules = typeof localStorage !== 'undefined' ? localStorage.getItem('crowdos_instruction_modules') : null;
  const storedModelModules = typeof localStorage !== 'undefined' ? localStorage.getItem('crowdos_model_modules') : null;
  const storedToolkitModules = typeof localStorage !== 'undefined' ? localStorage.getItem('crowdos_toolkit_modules') : null;

  const storedPinnedModes: Record<string, ComposerMode> = (() => {
    if (typeof localStorage === 'undefined') return {};
    const parsed = safeParseJson<Record<string, ComposerMode> | null>(localStorage.getItem('crowdos_pinned_modes'), null);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  })();

  const initialSelectedMode: ComposerMode = (() => {
    const restored = typeof localStorage !== 'undefined' ? localStorage.getItem('crowdos_active_channel') : null;
    return restored && storedPinnedModes[restored] ? storedPinnedModes[restored] : 'auto';
  })();

  const hashWorkspaceId = getHashWorkspaceId();
  const parsedActiveId = hashWorkspaceId || storedWorkspaceId || null;
  const parsedAgents = safeParseJson<Agent[]>(storedAgents, initialAgents);
  const parsedProfiles = safeParseJson<ModelProfile[]>(storedProfiles, initialModelProfiles);
  const parsedMessages = capMessagesMirror(
    safeParseJson(storedMessages, initialMessages),
    MESSAGE_MIRROR_CAP_PER_CHANNEL,
  );
  const parsedInstructionModules = safeParseJson<InstructionModule[]>(storedInstructionModules, initialInstructionModules);
  const parsedModelModules = safeParseJson<ModelModule[]>(storedModelModules, initialModelModules);
  const parsedToolkitModules = safeParseJson<ToolkitModule[]>(storedToolkitModules, initialToolkitModules);

  const currentWS = parsedWorkspaces.find((w: Workspace) => w.id === parsedActiveId);
  const storedChannelId = typeof localStorage !== 'undefined' ? localStorage.getItem('crowdos_active_channel') : null;
  const hashChannelId = getHashChannelId();
  const allChannelIdsForInit = new Set([
    ...((currentWS as any)?.channels?.map((c: Channel) => c.id) || []),
    ...((currentWS?.categories.flatMap((category: any) => category.channels.map((ch: any) => ch.id)) || []) as string[]),
  ]);

  const parsedJobsByRun = loadJobsByRun(parsedActiveId, allChannelIdsForInit);
  const parsedDraftByChannel = loadDraftByChannel();
  const parsedOutbox = loadOutbox();

  const initialChannelId = (() => {
    if (!parsedActiveId) return null;
    if (hashChannelId && allChannelIdsForInit.has(hashChannelId)) return hashChannelId;
    if (storedChannelId && allChannelIdsForInit.has(storedChannelId)) return storedChannelId;
    return getFirstChannelId(currentWS as Workspace | undefined);
  })();

  if (parsedActiveId && initialChannelId) {
    persistActiveChannel(initialChannelId);
    if (typeof window !== 'undefined' && !window.location.hash) {
      pushChannelHistory(parsedActiveId, initialChannelId, true);
    }
  }

  // Register realtime socket & streaming slice with complete HMR disposal
  const stream = registerStreamSlice(set, get, loadSeqCursors());
  if (typeof import.meta !== 'undefined' && (import.meta as any).hot) {
    (import.meta as any).hot.dispose(() => stream.dispose());
  }

  const workspaceSlice = createWorkspaceSlice(
    set,
    get,
    {
      workspaces: parsedWorkspaces,
      activeWorkspaceId: parsedActiveId,
      activeChannelId: initialChannelId,
    },
    stream,
  );

  const messagesSlice = createMessagesSlice(
    set,
    get,
    {
      messages: parsedMessages,
      selectedMode: initialSelectedMode,
      pinnedModeByChannel: storedPinnedModes,
      draftByChannel: parsedDraftByChannel,
      outbox: parsedOutbox,
    },
    stream,
  );

  const runsSlice = createRunsSlice(set, get, parsedJobsByRun);
  const approvalsSlice = createApprovalsSlice(set, get);

  return {
    ...workspaceSlice,
    ...messagesSlice,
    ...runsSlice,
    ...approvalsSlice,

    // Catalog, Agents, Modules, Roles, Budget & UI Layout slices
    agents: parsedAgents,
    modelProfiles: parsedProfiles,
    instructionModules: parsedInstructionModules,
    modelModules: parsedModelModules,
    toolkitModules: parsedToolkitModules,
    constraintsModules: [],
    capabilitiesModules: [],
    runtimeOverrides: [],
    tools: initialTools,
    roles: initialRoles,

    globalSoftCap: 1000000,
    perProviderBudget: {},
    totalTokensConsumed: 0,

    selectedAgentId: null,
    selectedSandboxFile: null,
    selectedSandboxRoot: null,
    filesystemRevision: 0,
    rightPanelView: 'roster' as rightPanelView,
    browserFrameByWorkspace: {},
    browserStateByWorkspace: {},
    leftSidebarCollapsed: false,
    settingsModalOpen: false,
    agentProfileModalOpen: false,
    workspaceSettingsTab: 'overview',
    chatSearchQuery: '',

    // Agent operations
    addAgent: async (agent) => {
      try {
        const modelModuleId = agent.modelModuleId || null;
        const instructionModuleId = agent.instructionModuleId || null;
        const body = {
          name: agent.name,
          title: agent.description || 'Agent node',
          species: agent.species || 'Crow',
          avatar: agent.avatar || '🤖',
          authorityLevel: agent.level,
          modelModuleId,
          instructionModuleId,
          toolkitModuleId: agent.toolkitModuleId || undefined,
          ...(Number.isFinite(agent.contextTokenCap) ? { contextTokenCap: agent.contextTokenCap } : {}),
          isOmniscient: agent.isOmniscient || false,
          memorySharingPolicy: agent.level === 0 ? 'full' : agent.level === 1 ? 'full' : 'vertical',
          permissions: { spawnAgents: true, patchRuntime: true, accessAllChannels: true },
          status: toBackendAgentStatus(agent.status) || 'idle',
        };
        await fetchJsonOrThrow<Agent>('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }, 'Failed to create agent.');
        await get().fetchWorkspaces();
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to create agent.';
        console.error('Failed to commit agent to live database.', err);
        set({ workspaceError: message });
        throw err;
      }
    },

    updateAgentStatus: (id, status) => {
      const updated = get().agents.map((ag) => (ag.id === id ? { ...ag, status, lastActive: new Date().toISOString() } : ag));
      set({ agents: updated });
      if (typeof localStorage !== 'undefined') {
        try { localStorage.setItem('crowdos_agents', JSON.stringify(updated)); } catch {}
      }
    },

    updateAgent: async (id, patch) => {
      try {
        const body: Record<string, any> = {};
        if (patch.name !== undefined) body.name = patch.name;
        if (patch.description !== undefined) body.title = patch.description;
        if (patch.species !== undefined) body.species = patch.species;
        if (patch.level !== undefined) body.authorityLevel = patch.level;
        if (patch.avatar !== undefined) body.avatar = patch.avatar;
        if (patch.instructionModuleId !== undefined) body.instructionModuleId = patch.instructionModuleId;
        if (patch.modelModuleId !== undefined) body.modelModuleId = patch.modelModuleId;
        if ('toolkitModuleId' in patch) body.toolkitModuleId = patch.toolkitModuleId ?? null;
        if (patch.contextTokenCap !== undefined && (patch.contextTokenCap === null || Number.isFinite(patch.contextTokenCap))) {
          body.contextTokenCap = patch.contextTokenCap;
        }
        if (patch.isOmniscient !== undefined) body.isOmniscient = patch.isOmniscient;
        const backendStatus = toBackendAgentStatus(patch.status);
        if (backendStatus !== undefined) body.status = backendStatus;

        await fetchJsonOrThrow<Agent>(`/api/agents/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }, 'Failed to update agent.');
        await get().fetchWorkspaces();
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to update agent.';
        console.error('Failed to save agent profile update to database.', err);
        set({ workspaceError: message });
        throw err;
      }
    },

    deleteAgent: async (id) => {
      try {
        await fetchNoContentOrThrow(`/api/agents/${id}`, { method: 'DELETE' }, 'Failed to delete agent.');
        const updated = get().agents.filter((ag) => ag.id !== id);
        set({ agents: updated });
        if (typeof localStorage !== 'undefined') {
          try { localStorage.setItem('crowdos_agents', JSON.stringify(updated)); } catch {}
        }
        await get().fetchWorkspaces();
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to delete agent.';
        console.error('Failed to delete agent.', err);
        set({ workspaceError: message });
        throw err;
      }
    },

    openAgentProfileModal: (agentId) => set({ selectedAgentId: agentId, agentProfileModalOpen: true }),
    closeAgentProfileModal: () => set({ selectedAgentId: null, agentProfileModalOpen: false }),

    // Model Profile CRUD
    addModelProfile: async (profile) => {
      try {
        const res = await fetch(resolveApiUrl('/api/providers/generation'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...buildStoreAuthHeaders(get().activeWorkspaceId) },
          body: JSON.stringify({
            label: profile.label,
            provider: profile.provider,
            modelName: profile.modelName,
            apiKey: profile.apiKey || null,
            endpointUrl: profile.baseUrl || null,
            temperature: 0.7,
            topP: 0.9,
            maxOutputTokens: 2048,
            maxRecentMessages: 10,
            compressionThreshold: 15,
          }),
        });
        if (res.ok) {
          await get().fetchWorkspaces();
        } else {
          const detail = await res.json().catch(() => ({} as any));
          throw new Error((detail as any)?.message || 'Failed to create model profile (HTTP ' + res.status + ').');
        }
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to create model profile.' });
        throw err;
      }
    },

    updateModelProfile: async (id, patch) => {
      try {
        const body: Record<string, any> = {};
        if (patch.label !== undefined) body.label = patch.label;
        if (patch.provider !== undefined) body.provider = patch.provider;
        if (patch.modelName !== undefined) body.modelName = patch.modelName;
        if (patch.apiKey !== undefined) body.apiKey = patch.apiKey;
        if (patch.baseUrl !== undefined) body.endpointUrl = patch.baseUrl;

        const res = await fetch(resolveApiUrl(`/api/providers/generation/${id}`), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', ...buildStoreAuthHeaders(get().activeWorkspaceId) },
          body: JSON.stringify(body),
        });
        if (res.ok) {
          await get().fetchWorkspaces();
        } else {
          const detail = await res.json().catch(() => ({} as any));
          throw new Error((detail as any)?.message || 'Failed to update model profile (HTTP ' + res.status + ').');
        }
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to update model profile.' });
        throw err;
      }
    },

    deleteModelProfile: async (id) => {
      try {
        const res = await fetch(resolveApiUrl(`/api/providers/generation/${id}`), {
          method: 'DELETE',
          headers: buildStoreAuthHeaders(get().activeWorkspaceId),
        });
        if (res.ok) {
          const updated = get().modelProfiles.filter((prof) => prof.id !== id);
          set({ modelProfiles: updated });
          if (typeof localStorage !== 'undefined') {
            try { localStorage.setItem('crowdos_model_profiles', JSON.stringify(updated)); } catch {}
          }
          await get().fetchWorkspaces();
        } else {
          const detail = await res.json().catch(() => ({} as any));
          throw new Error((detail as any)?.message || 'Failed to delete model profile (HTTP ' + res.status + ').');
        }
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to delete model profile.' });
        throw err;
      }
    },

    // Module management CRUD
    addInstructionModule: async (mod) => {
      try {
        await fetchJsonOrThrow<InstructionModule>('/api/modules/instruction', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: mod.name, base: [mod.systemPrompt], runtimePatchable: true }),
        }, 'Failed to create InstructionModule.');
        await get().fetchWorkspaces();
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to create InstructionModule.' });
        throw err;
      }
    },

    updateInstructionModule: async (id, patch) => {
      try {
        await fetchJsonOrThrow<InstructionModule>(`/api/modules/instruction/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: patch.name, base: patch.systemPrompt ? [patch.systemPrompt] : undefined }),
        }, 'Failed to update InstructionModule.');
        await get().fetchWorkspaces();
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to update InstructionModule.' });
        throw err;
      }
    },

    deleteInstructionModule: async (id) => {
      try {
        await fetchNoContentOrThrow(`/api/modules/instruction/${id}`, { method: 'DELETE' }, 'Failed to delete InstructionModule.');
        set({ instructionModules: get().instructionModules.filter((m) => m.id !== id) });
        await get().fetchWorkspaces();
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to delete InstructionModule.' });
        throw err;
      }
    },

    addModelModule: async (mod) => {
      try {
        await fetchJsonOrThrow<ModelModule>('/api/modules/model', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            label: mod.name,
            provider: mod.provider,
            modelName: mod.modelProfileId,
            apiKey: mod.apiKey || '',
            endpointUrl: mod.baseUrl || null,
            apiEndpoint: mod.apiEndpoint || undefined,
            thinkingLevel: mod.thinkingLevel && mod.thinkingLevel !== 'none' ? mod.thinkingLevel : undefined,
            temperature: mod.temperature ?? 0.7,
            topP: mod.topP ?? 0.9,
            maxOutputTokens: mod.maxTokens || 2048,
            maxRecentMessages: mod.maxRecentMessages ?? 10,
            enableCompression: mod.enableCompression ?? true,
            compressionThreshold: mod.compressionThreshold ?? 15,
          }),
        }, 'Failed to create ModelModule.');
        await get().fetchWorkspaces();
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to create ModelModule.' });
        throw err;
      }
    },

    updateModelModule: async (id, patch) => {
      try {
        const body: Record<string, unknown> = {};
        if (patch.name !== undefined) body.label = patch.name;
        if (patch.provider !== undefined) body.provider = patch.provider;
        if (patch.modelProfileId !== undefined) body.modelName = patch.modelProfileId;
        if (patch.apiKey !== undefined && patch.apiKey !== '') body.apiKey = patch.apiKey;
        if (patch.baseUrl !== undefined) body.endpointUrl = patch.baseUrl || null;
        if (patch.apiEndpoint !== undefined) body.apiEndpoint = patch.apiEndpoint || null;
        if (patch.thinkingLevel !== undefined) body.thinkingLevel = (!patch.thinkingLevel || patch.thinkingLevel === 'none') ? null : patch.thinkingLevel;
        if (patch.temperature != null && Number.isFinite(patch.temperature)) body.temperature = patch.temperature;
        if (patch.topP != null && Number.isFinite(patch.topP)) body.topP = patch.topP;
        if (patch.maxTokens != null && Number.isFinite(patch.maxTokens)) body.maxOutputTokens = patch.maxTokens;
        if (patch.maxRecentMessages != null && Number.isFinite(patch.maxRecentMessages)) body.maxRecentMessages = patch.maxRecentMessages;
        if (patch.enableCompression !== undefined) body.enableCompression = patch.enableCompression;
        if (patch.compressionThreshold != null && Number.isFinite(patch.compressionThreshold)) body.compressionThreshold = patch.compressionThreshold;

        await fetchJsonOrThrow<ModelModule>(`/api/modules/model/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }, 'Failed to update ModelModule.');
        await get().fetchWorkspaces();
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to update ModelModule.' });
        throw err;
      }
    },

    deleteModelModule: async (id) => {
      try {
        await fetchNoContentOrThrow(`/api/modules/model/${id}`, { method: 'DELETE' }, 'Failed to delete ModelModule.');
        set({ modelModules: get().modelModules.filter((m) => m.id !== id) });
        await get().fetchWorkspaces();
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to delete ModelModule.' });
        throw err;
      }
    },

    addToolkitModule: async (mod) => {
      try {
        await fetchJsonOrThrow<ToolkitModule>('/api/modules/toolkit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: mod.name, tools: mod.enabledToolIds }),
        }, 'Failed to create ToolkitModule.');
        await get().fetchWorkspaces();
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to create ToolkitModule.' });
        throw err;
      }
    },

    updateToolkitModule: async (id, patch) => {
      try {
        await fetchJsonOrThrow<ToolkitModule>(`/api/modules/toolkit/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: patch.name, tools: patch.enabledToolIds }),
        }, 'Failed to update ToolkitModule.');
        await get().fetchWorkspaces();
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to update ToolkitModule.' });
        throw err;
      }
    },

    deleteToolkitModule: async (id) => {
      try {
        await fetchNoContentOrThrow(`/api/modules/toolkit/${id}`, { method: 'DELETE' }, 'Failed to delete ToolkitModule.');
        set({ toolkitModules: get().toolkitModules.filter((m) => m.id !== id) });
        await get().fetchWorkspaces();
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to delete ToolkitModule.' });
        throw err;
      }
    },

    addConstraintsModule: async (mod) => {
      try {
        await fetchJsonOrThrow<ConstraintsModule>('/api/modules/constraints', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: mod.name, rules: mod.rules || [], disallowedActions: mod.disallowedActions || [] }),
        }, 'Failed to create ConstraintsModule.');
        await get().fetchWorkspaces();
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to create ConstraintsModule.' });
        throw err;
      }
    },

    updateConstraintsModule: async (id, patch) => {
      try {
        await fetchJsonOrThrow<ConstraintsModule>(`/api/modules/constraints/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: patch.name, rules: patch.rules, disallowedActions: patch.disallowedActions }),
        }, 'Failed to update ConstraintsModule.');
        await get().fetchWorkspaces();
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to update ConstraintsModule.' });
        throw err;
      }
    },

    deleteConstraintsModule: async (id) => {
      try {
        await fetchNoContentOrThrow(`/api/modules/constraints/${id}`, { method: 'DELETE' }, 'Failed to delete ConstraintsModule.');
        set({ constraintsModules: get().constraintsModules.filter((m) => m.id !== id) });
        await get().fetchWorkspaces();
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to delete ConstraintsModule.' });
        throw err;
      }
    },

    addCapabilitiesModule: async (mod) => {
      try {
        await fetchJsonOrThrow<CapabilitiesModule>('/api/modules/capabilities', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: mod.name, skills: mod.skills || [], functionSchemas: mod.functionSchemas || [] }),
        }, 'Failed to create CapabilitiesModule.');
        await get().fetchWorkspaces();
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to create CapabilitiesModule.' });
        throw err;
      }
    },

    updateCapabilitiesModule: async (id, patch) => {
      try {
        await fetchJsonOrThrow<CapabilitiesModule>(`/api/modules/capabilities/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: patch.name, skills: patch.skills, functionSchemas: patch.functionSchemas }),
        }, 'Failed to update CapabilitiesModule.');
        await get().fetchWorkspaces();
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to update CapabilitiesModule.' });
        throw err;
      }
    },

    deleteCapabilitiesModule: async (id) => {
      try {
        await fetchNoContentOrThrow(`/api/modules/capabilities/${id}`, { method: 'DELETE' }, 'Failed to delete CapabilitiesModule.');
        set({ capabilitiesModules: get().capabilitiesModules.filter((m) => m.id !== id) });
        await get().fetchWorkspaces();
      } catch (err) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to delete CapabilitiesModule.' });
        throw err;
      }
    },

    // Overrides management
    addRuntimeOverride: (override) => {
      const newOver: RuntimeOverride = { ...override, id: `ov-${Date.now()}`, createdAt: new Date().toISOString() };
      set((s) => ({ runtimeOverrides: [...s.runtimeOverrides, newOver] }));
    },
    toggleRuntimeOverride: (id, active) => {
      set((s) => ({ runtimeOverrides: s.runtimeOverrides.map((o) => (o.id === id ? { ...o, active } : o)) }));
    },
    deleteRuntimeOverride: (id) => {
      set((s) => ({ runtimeOverrides: s.runtimeOverrides.filter((o) => o.id !== id) }));
    },

    // Sidebar & Modal Layout controls
    setRightPanelView: (view) => set({ rightPanelView: view }),
    startBrowserWatch: (workspaceId) => {
      const target = workspaceId ?? get().activeWorkspaceId;
      if (!target) return;
      try { socket.emit('browser:subscribe' as any, { workspaceId: target }); } catch {}
    },
    stopBrowserWatch: (workspaceId) => {
      const target = workspaceId ?? get().activeWorkspaceId;
      if (!target) return;
      try { socket.emit('browser:unsubscribe' as any, { workspaceId: target }); } catch {}
    },
    toggleLeftSidebar: () => set((s) => ({ leftSidebarCollapsed: !s.leftSidebarCollapsed })),
    setSettingsModalOpen: (open) => set({ settingsModalOpen: open }),
    setWorkspaceSettingsTab: (tab) => set({ workspaceSettingsTab: tab }),
    setSelectedSandboxFile: (file, root) =>
      set((state) => ({
        selectedSandboxFile: file,
        selectedSandboxRoot: file === null ? null : (root ?? state.selectedSandboxRoot ?? 'effective'),
      })),
    incrementFilesystemRevision: () => set((state) => ({ filesystemRevision: state.filesystemRevision + 1 })),

    // Tools & Roles
    toggleToolEnabled: (toolId) => {
      set({ tools: get().tools.map((tool) => (tool.id === toolId ? { ...tool, enabled: !tool.enabled } : tool)) });
    },
    addRole: (role) => {
      const newRole: Role = { ...role, id: `role-${Date.now()}` };
      set((s) => ({ roles: [...s.roles, newRole] }));
    },
    updateRole: (id, patch) => {
      set((s) => ({ roles: s.roles.map((r) => (r.id === id ? { ...r, ...patch } : r)) }));
    },
    reorderRoles: (startIndex, endIndex) => {
      set((s) => {
        const result = Array.from(s.roles);
        const [removed] = result.splice(startIndex, 1);
        result.splice(endIndex, 0, removed);
        return { roles: result };
      });
    },
    deleteRole: (id) => {
      set((s) => ({ roles: s.roles.filter((r) => r.id !== id) }));
    },

    // Budget Telemetry
    fetchBudget: async () => {
      try {
        const activeWs = get().workspaces.find((w) => w.id === get().activeWorkspaceId);
        if (!activeWs?.database?.configured) return;
        const res = await fetch(resolveApiUrl('/api/workspace/budget'), {
          headers: buildStoreAuthHeaders(get().activeWorkspaceId),
        });
        if (res.ok) {
          const data = await res.json();
          const perProvider = data.perProviderBudget || {};
          let totalConsumed = 0;
          for (const key of Object.keys(perProvider)) {
            totalConsumed += perProvider[key].used || 0;
          }
          set({
            globalSoftCap: data.globalSoftCap ?? 1000000,
            perProviderBudget: perProvider,
            totalTokensConsumed: totalConsumed,
          });
        }
      } catch (err) {
        console.error('Failed to fetch workspace budget telemetry', err);
      }
    },

    updateBudget: async (globalSoftCap, perProviderBudget) => {
      try {
        const body: any = {};
        if (globalSoftCap !== undefined) body.globalSoftCap = globalSoftCap;
        if (perProviderBudget !== undefined) body.perProviderBudget = perProviderBudget;
        const res = await fetch(resolveApiUrl('/api/workspace/budget'), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', ...buildStoreAuthHeaders(get().activeWorkspaceId) },
          body: JSON.stringify(body),
        });
        if (res.ok) await get().fetchBudget();
      } catch (err) {
        console.error('Failed to update budget', err);
      }
    },

    resetBudget: async () => {
      try {
        const res = await fetch(resolveApiUrl('/api/workspace/budget/reset'), {
          method: 'POST',
          headers: buildStoreAuthHeaders(get().activeWorkspaceId),
        });
        if (res.ok) await get().fetchBudget();
      } catch (err) {
        console.error('Failed to reset budget logs', err);
      }
    },
  };
});

registerDeepLinkHandler(async (parsed: DeepLinkParsed) => {
  const workspaceId = parsed.workspaceId;
  const channelId = parsed.channelId;
  const runId = parsed.runId;
  const view = parsed.view;
  const state = useCrowdOSStore.getState();
  if (workspaceId && workspaceId !== state.activeWorkspaceId) {
    const exists = state.workspaces.some((w) => w.id === workspaceId);
    if (exists) {
      await state.enterWorkspace(workspaceId);
    }
  }
  if (channelId && channelId !== useCrowdOSStore.getState().activeChannelId) {
    const cur = useCrowdOSStore.getState();
    const activeWs = cur.workspaces.find((w) => w.id === cur.activeWorkspaceId);
    const visibleIds = new Set<string>([
      ...(activeWs?.channels?.map((c) => c.id) || []),
      ...(activeWs?.categories.flatMap((cat) => cat.channels.map((c) => c.id)) || []),
    ]);
    if (visibleIds.has(channelId)) {
      await cur.setActiveChannel(channelId);
    }
  }
  if (view) {
    const target = view === 'inbox' ? 'jobs' : view;
    try { useCrowdOSStore.getState().setRightPanelView(target as 'jobs' | 'telemetry'); } catch {}
  }
  if (runId) {
    try { await useCrowdOSStore.getState().fetchArtifacts(runId); } catch {}
  }
});
