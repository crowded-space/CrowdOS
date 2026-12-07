import { emitChannelLeave, emitWorkspaceLeave } from '../../src/config/socket';
import { apiClient, resolveApiUrl, setActiveWorkspaceId } from '../../src/api/client';
import { isScreenlockError, useScreenLockStore } from '../screen-lock-store';
import type { Category, Channel, Workspace } from '../../types/crowd-os';
import {
  DEMO_FALLBACK,
  buildStoreAuthHeaders,
  fetchJsonOrThrow,
  fetchNoContentOrThrow,
  getFirstChannelId,
  getHashChannelId,
  getHashWorkspaceId,
  loadJobsByRun,
  mapBackendChannel,
  persistActiveChannel,
  pushChannelHistory,
  type CrowdOSState,
  type StoreGet,
  type StoreSet,
  type jobRow,
} from './store-types';
import type { StreamRuntimeController } from './stream-slice';

export type WorkspaceSlice = Pick<
  CrowdOSState,
  | 'workspaces'
  | 'archivedChannels'
  | 'activeWorkspaceId'
  | 'activeChannelId'
  | 'isFetchingWorkspaces'
  | 'workspacesBootstrapped'
  | 'isCreatingWorkspace'
  | 'isUpdatingWorkspace'
  | 'isDatabaseOffline'
  | 'databaseErrorMessage'
  | 'workspaceError'
  | 'dbSyncStatus'
  | 'isSyncing'
  | 'fetchWorkspaces'
  | 'createWorkspace'
  | 'updateWorkspace'
  | 'deleteWorkspace'
  | 'enterWorkspace'
  | 'leaveWorkspace'
  | 'clearTenantSlices'
  | 'fetchDbSync'
  | 'setStoragePreference'
  | 'resolveDbConflict'
  | 'syncNow'
  | 'rebuildRag'
  | 'toggleCategoryCollapse'
  | 'deleteCategory'
  | 'createCategory'
  | 'createChannel'
  | 'deleteChannel'
  | 'archiveChannel'
  | 'reorderCategory'
  | 'reorderChannel'
>;

export interface WorkspaceSliceInitial {
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  activeChannelId: string | null;
}

export function createWorkspaceSlice(
  set: StoreSet,
  get: StoreGet,
  initial: WorkspaceSliceInitial,
  stream: StreamRuntimeController,
): WorkspaceSlice {
  let inFlightWorkspacesFetch: Promise<void> | null = null;
  let inFlightWorkspacesTargetId: string | null = null;

  return {
    workspaces: initial.workspaces,
    archivedChannels: [],
    activeWorkspaceId: initial.activeWorkspaceId,
    activeChannelId: initial.activeChannelId,
    isFetchingWorkspaces: false,
    workspacesBootstrapped: false,
    isCreatingWorkspace: false,
    isUpdatingWorkspace: false,
    isDatabaseOffline: false,
    databaseErrorMessage: null,
    workspaceError: null,
    dbSyncStatus: null,
    isSyncing: false,

    fetchWorkspaces: async () => {
      const requestedWsId = get().activeWorkspaceId;
      if (inFlightWorkspacesFetch) {
        if (inFlightWorkspacesTargetId === requestedWsId) {
          return inFlightWorkspacesFetch;
        }
        await inFlightWorkspacesFetch.catch(() => {});
        const latestWsId = get().activeWorkspaceId;
        if (inFlightWorkspacesFetch && inFlightWorkspacesTargetId === latestWsId) {
          return inFlightWorkspacesFetch;
        }
      }

      const targetForRun = get().activeWorkspaceId;
      const run = (async () => {
        const markName = 'crowdos:fetchWorkspaces';
        try { performance.mark(`${markName}:start`); } catch {}
        set({ isFetchingWorkspaces: true });
        try {
          let rawWsList: any[] = [];
          let fetchSucceeded = false;
          try {
            rawWsList = await apiClient.getWorkspaces();
            fetchSucceeded = true;
          } catch (wsErr: any) {
            if (isScreenlockError(wsErr?.message)) {
              set({ isFetchingWorkspaces: false, workspaceError: wsErr.message });
              useScreenLockStore.getState().lock();
              return;
            }
            console.warn('Failed to load workspaces list:', wsErr);
            if (!get().activeWorkspaceId) {
              set({
                isFetchingWorkspaces: false,
                workspaceError: wsErr instanceof Error ? wsErr.message : 'Failed to load workspaces.',
              });
              return;
            }
          }

          if (fetchSucceeded && Array.isArray(rawWsList)) {
            if (rawWsList.length === 0) {
              get().clearTenantSlices();
              set({
                workspaces: [],
                activeWorkspaceId: null,
                activeChannelId: null,
                isFetchingWorkspaces: false,
                workspaceError: null,
              });
              if (typeof localStorage !== 'undefined') {
                localStorage.removeItem('crowdos_workspaces');
                localStorage.removeItem('crowdos_active_workspace');
              }
              return;
            }

            const existingWsMap = new Map(get().workspaces.map((w) => [w.id, w]));
            const mappedWs: Workspace[] = rawWsList.map((dto: any) => {
              const existing = existingWsMap.get(dto.id);
              return {
                id: dto.id,
                name: dto.name,
                icon: dto.icon || '💼',
                screenLockEnabled: !!dto.screenLockEnabled,
                dbUrl: dto.database?.configured ? `postgresql://***@${dto.database.host}/${dto.database.database}` : '',
                database: dto.database,
                storagePreference: dto.storagePreference === 'local' ? 'local' : 'default',
                dbSync: dto.dbSync ?? null,
                categories: existing?.categories || [],
                channels: existing?.channels || [],
                createdAt: dto.createdAt || new Date().toISOString(),
              };
            });

            const currentActive = get().activeWorkspaceId;
            const activeStillValid = currentActive && mappedWs.some((w) => w.id === currentActive);
            if (!activeStillValid) {
              get().clearTenantSlices();
              set({
                workspaces: mappedWs,
                activeWorkspaceId: null,
                activeChannelId: null,
                isFetchingWorkspaces: false,
              });
              if (typeof localStorage !== 'undefined') {
                localStorage.removeItem('crowdos_active_workspace');
              }
              if (typeof window !== 'undefined' && window.location.hash) {
                try { history.replaceState(null, '', window.location.pathname + window.location.search); } catch {}
              }
              return;
            }

            set({ workspaces: mappedWs });
          }

          const targetWsId = get().activeWorkspaceId;
          if (!targetWsId) {
            set({ isFetchingWorkspaces: false });
            return;
          }

          const reqHeaders: Record<string, string> = buildStoreAuthHeaders(targetWsId);
          const tenantSignal = AbortSignal.timeout(30_000);
          const [catRes, chanRes, agentRes, moduleRes, profRes] = await Promise.all([
            fetch(resolveApiUrl('/api/categories'), { headers: reqHeaders, signal: tenantSignal }),
            fetch(resolveApiUrl('/api/channels'), { headers: reqHeaders, signal: tenantSignal }),
            fetch(resolveApiUrl('/api/agents'), { headers: reqHeaders, signal: tenantSignal }),
            fetch(resolveApiUrl('/api/modules'), { headers: reqHeaders, signal: tenantSignal }),
            fetch(resolveApiUrl('/api/providers/generation'), { headers: reqHeaders, signal: tenantSignal }),
          ]);

          for (const res of [catRes, chanRes, agentRes, moduleRes, profRes]) {
            if (res && res.status === 401) {
              const body = await res.clone().json().catch(() => ({}));
              if (isScreenlockError(body?.message)) {
                get().clearTenantSlices();
                set({
                  isFetchingWorkspaces: false,
                  workspaceError: body?.message || 'Screenlock is enabled.',
                });
                useScreenLockStore.getState().lock();
                return;
              }
            }
            if (res && res.status === 503) {
              const body = await res.clone().json().catch(() => ({}));
              get().clearTenantSlices();
              set({
                isDatabaseOffline: true,
                databaseErrorMessage: body?.message || 'Database Offline: could not reach workspace database.',
                isFetchingWorkspaces: false,
              });
              return;
            }
          }
          set({ isDatabaseOffline: false, databaseErrorMessage: null });

          const requiredFailedRes = [catRes, chanRes, agentRes].find((r) => !r || !r.ok);
          if (requiredFailedRes) {
            const detail = await requiredFailedRes.clone().json().catch(() => ({} as any));
            get().clearTenantSlices();
            set({
              isFetchingWorkspaces: false,
              workspaceError: (detail as any)?.message || `Failed to load workspace data (HTTP ${requiredFailedRes.status})`,
            });
            return;
          }

          let dbWorkspaces = get().workspaces;
          let dbArchivedChannels = get().archivedChannels;

          if (catRes.ok && chanRes.ok) {
            const dbCategories = await catRes.json();
            const dbChannels = await chanRes.json();
            const previousWorkspace = get().workspaces.find((ws) => ws.id === get().activeWorkspaceId);
            const previousCollapseById = new Map(
              previousWorkspace?.categories.map((category) => [category.id, category.collapsed]) || [],
            );

            const topLevelChannels = (dbChannels || [])
              .filter((ch: any) => ch.categoryId === null && ch.type !== 'archived')
              .map((ch: any) => mapBackendChannel(ch));

            dbArchivedChannels = (dbChannels || [])
              .filter((ch: any) => ch.type === 'archived')
              .map((ch: any) => mapBackendChannel(ch));

            dbWorkspaces = get().workspaces.map((ws) => {
              if (ws.id === get().activeWorkspaceId) {
                return {
                  ...ws,
                  channels: topLevelChannels,
                  categories: (dbCategories || []).map((c: any) => ({
                    id: c.id,
                    name: c.name,
                    collapsed: previousCollapseById.get(c.id) ?? false,
                    position: c.position,
                    channels: (c.channels || [])
                      .filter((ch: any) => ch.type !== 'archived')
                      .map((ch: any) => mapBackendChannel(ch)),
                  })),
                };
              }
              return ws;
            });
          }

          let dbAgents = get().agents;
          if (agentRes.ok) {
            const backendAgents = await agentRes.json();
            dbAgents = (backendAgents || []).map((ag: any) => ({
              id: ag.id,
              name: ag.name,
              species: ag.species || 'AI Assistant',
              level: ag.authorityLevel,
              status: ag.status || 'idle',
              avatar: ag.avatar || '🤖',
              instructionModuleId: ag.instructionModuleId,
              modelModuleId: ag.modelModuleId,
              toolkitModuleId: ag.toolkitModuleId,
              contextTokenCap: ag.contextTokenCap ?? null,
              description: ag.title || '',
              isOmniscient: ag.isOmniscient || false,
              createdAt: ag.createdAt,
              lastActive: ag.updatedAt,
            }));
          }

          let dbInstructions = get().instructionModules;
          let dbModels = get().modelModules;
          let dbToolkits = get().toolkitModules;
          let dbConstraints = get().constraintsModules;
          let dbCapabilities = get().capabilitiesModules;
          if (!moduleRes.ok) {
            dbInstructions = [];
            dbModels = [];
            dbToolkits = [];
            dbConstraints = [];
            dbCapabilities = [];
          } else {
            const mods = await moduleRes.json();
            dbInstructions = (mods.instructionModules || []).map((m: any) => ({
              id: m.id,
              name: m.label,
              systemPrompt: m.base?.join('\n') || '',
              rules: [],
              createdAt: m.createdAt,
            }));
            dbModels = (mods.modelModules || []).map((m: any) => ({
              id: m.id,
              name: m.label,
              modelProfileId: m.modelName,
              provider: m.provider,
              apiKey: m.apiKey,
              baseUrl: m.endpointUrl,
              apiEndpoint: m.apiEndpoint || undefined,
              thinkingLevel: m.thinkingLevel || undefined,
              temperature: m.temperature,
              maxTokens: m.maxOutputTokens,
              topP: m.topP,
              maxRecentMessages: m.maxRecentMessages,
              enableCompression: m.enableCompression,
              compressionThreshold: m.compressionThreshold,
              createdAt: m.createdAt,
            }));
            dbToolkits = (mods.toolkitModules || []).map((m: any) => ({
              id: m.id,
              name: m.label,
              enabledToolIds: m.tools || [],
              createdAt: m.createdAt,
            }));
            dbConstraints = (mods.constraintsModules || []).map((m: any) => ({
              id: m.id,
              name: m.label,
              rules: m.rules || [],
              disallowedActions: m.disallowedActions || [],
              createdAt: m.createdAt,
            }));
            dbCapabilities = (mods.capabilitiesModules || []).map((m: any) => ({
              id: m.id,
              name: m.label,
              skills: m.skills || [],
              functionSchemas: m.functionSchemas || [],
              createdAt: m.createdAt,
            }));
          }

          let dbProfiles = get().modelProfiles;
          if (!profRes.ok) {
            dbProfiles = [];
          } else {
            const backendProfs = await profRes.json();
            dbProfiles = (backendProfs || []).map((p: any) => ({
              id: p.id,
              label: p.label,
              provider: p.provider,
              modelName: p.modelName,
              apiKeyConfigured: !!p.apiKey,
              createdAt: p.createdAt,
            }));
          }

          const activeWsForBudget = get().workspaces.find((w) => w.id === targetWsId);
          if (activeWsForBudget?.database?.configured) {
            await get().fetchBudget();
          }

          if (typeof localStorage !== 'undefined') {
            try {
              localStorage.setItem('crowdos_workspaces', JSON.stringify(dbWorkspaces));
              localStorage.setItem('crowdos_agents', JSON.stringify(dbAgents));
              localStorage.setItem('crowdos_model_profiles', JSON.stringify(dbProfiles));
              localStorage.setItem('crowdos_constraints_modules', JSON.stringify(dbConstraints));
              localStorage.setItem('crowdos_capabilities_modules', JSON.stringify(dbCapabilities));
            } catch {}
          }

          set({
            workspaces: dbWorkspaces,
            agents: dbAgents,
            instructionModules: dbInstructions,
            modelModules: dbModels,
            toolkitModules: dbToolkits,
            constraintsModules: dbConstraints,
            capabilitiesModules: dbCapabilities,
            modelProfiles: dbProfiles,
            archivedChannels: dbArchivedChannels,
            isFetchingWorkspaces: false,
          });

          {
            const wsObj = dbWorkspaces.find((w) => w.id === targetWsId);
            const wsChanIds = new Set<string>([
              ...((wsObj?.channels || []).map((c) => c.id)),
              ...((wsObj?.categories || []).flatMap((cat) => (cat.channels || []).map((c) => c.id))),
              ...((dbArchivedChannels || []).map((c) => c.id)),
            ]);
            const currentJobs = get().jobsByRun as Record<string, jobRow>;
            const mergedJobs: Record<string, jobRow> = {};
            const mirrorJobs = loadJobsByRun(targetWsId, wsChanIds);
            for (const [k, row] of Object.entries(mirrorJobs)) mergedJobs[k] = row;
            for (const [k, row] of Object.entries(currentJobs)) {
              if (row.workspaceId) {
                if (row.workspaceId === targetWsId) mergedJobs[k] = row;
              } else if (wsChanIds.has(row.channelId)) {
                mergedJobs[k] = { ...row, workspaceId: targetWsId };
              }
            }
            set({ jobsByRun: mergedJobs });
            void get().hydrateRuns(targetWsId);
            void get().hydratePendingApprovals(targetWsId);
          }

          const activeWorkspace = get().workspaces.find((ws) => ws.id === get().activeWorkspaceId);
          const visibleChannelIds = new Set([
            ...(activeWorkspace?.channels?.map((channel) => channel.id) || []),
            ...(activeWorkspace?.categories.flatMap((category) => category.channels.map((channel) => channel.id)) || []),
          ]);
          const currentChannelId = get().activeChannelId;
          const hashChId = getHashChannelId();
          const hashWsId = getHashWorkspaceId();
          const storedChId = typeof localStorage !== 'undefined' ? localStorage.getItem('crowdos_active_channel') : null;
          const nextChannelId = (currentChannelId && visibleChannelIds.has(currentChannelId))
            ? currentChannelId
            : (hashChId && (!hashWsId || hashWsId === activeWorkspace?.id) && visibleChannelIds.has(hashChId))
              ? hashChId
              : (storedChId && visibleChannelIds.has(storedChId))
                ? storedChId
                : getFirstChannelId(activeWorkspace);

          if (nextChannelId) {
            await get().setActiveChannel(nextChannelId);
          } else if (currentChannelId) {
            set({ activeChannelId: null });
          }
        } catch (err) {
          console.error('Failed to connect to CrowdOS Live Backend.', err);
          if (!DEMO_FALLBACK) {
            get().clearTenantSlices();
            set({ isFetchingWorkspaces: false, workspaceError: err instanceof Error ? err.message : 'Backend unavailable. DEMO_FALLBACK is off' });
          } else {
            console.warn('DEMO_FALLBACK=true — using seeded demo data as fallback (honest demo mode)');
            set({ isFetchingWorkspaces: false });
          }
        } finally {
          set({ workspacesBootstrapped: true });
          try {
            performance.mark(`${markName}:end`);
            performance.measure('fetchWorkspaces', `${markName}:start`, `${markName}:end`);
          } catch {}
        }
      })();
      inFlightWorkspacesTargetId = targetForRun;
      inFlightWorkspacesFetch = run;
      try {
        return await run;
      } finally {
        if (inFlightWorkspacesFetch === run) {
          inFlightWorkspacesFetch = null;
          inFlightWorkspacesTargetId = null;
        }
      }
    },

    createWorkspace: async (name, dbUrl, icon) => {
      set({ isCreatingWorkspace: true, workspaceError: null });
      const parsedHost = (() => {
        if (!dbUrl) return undefined;
        try { return new URL(dbUrl).hostname; } catch { return undefined; }
      })();

      let createdDto: any = null;
      try {
        const trimmedDbUrl = (dbUrl ?? '').trim();
        const res = await fetch(resolveApiUrl('/api/workspaces'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...buildStoreAuthHeaders(get().activeWorkspaceId) },
          signal: AbortSignal.timeout(120_000),
          body: JSON.stringify(trimmedDbUrl
            ? { name, icon: icon || '💼', databaseUrl: trimmedDbUrl }
            : { name, icon: icon || '💼' }),
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          const errMsg = errData.message || 'Failed to create workspace';
          set({ workspaceError: errMsg, isCreatingWorkspace: false });
          throw new Error(errMsg);
        }
        createdDto = await res.json();
      } catch (err: any) {
        if (get().workspaceError) throw err;
        console.warn('Backend database proxy verification failed, offline mode active.');
        const newWS: Workspace = {
          id: `ws-${Date.now()}`,
          name,
          icon: icon || '💼',
          dbUrl: dbUrl || 'local://sandbox-env',
          database: dbUrl ? { configured: false, pendingSync: true, host: parsedHost } : undefined,
          categories: [],
          channels: [],
          createdAt: new Date().toISOString(),
        };
        const updatedWorkspaces = [...get().workspaces, newWS];
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem('crowdos_workspaces', JSON.stringify(updatedWorkspaces));
          localStorage.setItem('crowdos_active_workspace', newWS.id);
        }
        set({ workspaces: updatedWorkspaces, isCreatingWorkspace: false, activeWorkspaceId: newWS.id, activeChannelId: null });
        return;
      }

      const newWS: Workspace = {
        id: createdDto.id,
        name: createdDto.name,
        icon: createdDto.icon,
        database: createdDto.database,
        screenLockEnabled: createdDto.screenLockEnabled,
        categories: [],
        channels: [],
        createdAt: createdDto.createdAt,
        updatedAt: createdDto.updatedAt,
      };
      const updatedWorkspaces = [...get().workspaces.filter((w) => w.id !== newWS.id), newWS];
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('crowdos_workspaces', JSON.stringify(updatedWorkspaces));
        localStorage.setItem('crowdos_active_workspace', newWS.id);
      }
      set({ workspaces: updatedWorkspaces, isCreatingWorkspace: false, activeWorkspaceId: newWS.id });
      await get().fetchWorkspaces();
    },

    updateWorkspace: async (id, patch) => {
      set({ isUpdatingWorkspace: true, workspaceError: null });
      const parsedHost = (() => {
        if (!patch.databaseUrl) return undefined;
        try { return new URL(patch.databaseUrl).hostname; } catch { return undefined; }
      })();

      try {
        const res = await fetch(resolveApiUrl(`/api/workspaces/${encodeURIComponent(id)}`), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...buildStoreAuthHeaders(get().activeWorkspaceId) },
          body: JSON.stringify(patch),
        });
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          const errMsg = errData.message || 'Failed to update workspace';
          set({ workspaceError: errMsg, isUpdatingWorkspace: false });
          throw new Error(errMsg);
        }
        const updatedDto = await res.json();
        set((s) => ({
          isUpdatingWorkspace: false,
          workspaces: s.workspaces.map((w) =>
            w.id === id
              ? {
                  ...w,
                  name: updatedDto.name ?? w.name,
                  icon: updatedDto.icon ?? w.icon,
                  database: updatedDto.database ?? w.database,
                  storagePreference: updatedDto.storagePreference ?? w.storagePreference,
                  dbSync: updatedDto.dbSync ?? w.dbSync ?? null,
                }
              : w,
          ),
        }));
        await get().fetchDbSync(id).catch(() => {});
      } catch (err: any) {
        if (get().workspaceError) throw err;
        set((s) => ({
          isUpdatingWorkspace: false,
          workspaces: s.workspaces.map((w) =>
            w.id === id
              ? {
                  ...w,
                  name: patch.name ?? w.name,
                  icon: patch.icon ?? w.icon,
                  database: patch.databaseUrl ? { configured: false, pendingSync: true, host: parsedHost } : undefined,
                }
              : w,
          ),
        }));
      }
    },

    fetchDbSync: async (id) => {
      const targetId = id ?? get().activeWorkspaceId;
      if (!targetId) {
        set({ dbSyncStatus: null });
        return;
      }
      try {
        const status = await apiClient.getDbSync(targetId);
        set({ dbSyncStatus: status });
        set((s) => ({
          workspaces: s.workspaces.map((w) =>
            w.id === targetId
              ? { ...w, storagePreference: status.storagePreference, dbSync: status.dbSync as any }
              : w,
          ),
        }));
      } catch {}
    },

    setStoragePreference: async (id, preference) => {
      await get().updateWorkspace(id, { storagePreference: preference });
      await get().fetchDbSync(id).catch(() => {});
    },

    resolveDbConflict: async (id, choice) => {
      set({ isSyncing: true, workspaceError: null });
      try {
        const result = await apiClient.postDbSync(id, { action: 'resolve', choice });
        await get().fetchDbSync(id).catch(() => {});
        await get().fetchWorkspaces().catch(() => {});
        return result;
      } catch (err: any) {
        set({ workspaceError: err instanceof Error ? err.message : 'Failed to resolve sync conflict' });
        throw err;
      } finally {
        set({ isSyncing: false });
      }
    },

    syncNow: async (id) => {
      set({ isSyncing: true, workspaceError: null });
      try {
        const result = await apiClient.postDbSync(id, { action: 'sync-now' });
        await get().fetchDbSync(id).catch(() => {});
        return result;
      } catch (err: any) {
        set({ workspaceError: err instanceof Error ? err.message : 'Sync failed' });
        throw err;
      } finally {
        set({ isSyncing: false });
      }
    },

    rebuildRag: async (id) => {
      set({ isSyncing: true, workspaceError: null });
      try {
        const result = await apiClient.postDbSync(id, { action: 'rebuild-rag' });
        await get().fetchDbSync(id).catch(() => {});
        return result;
      } catch (err: any) {
        set({ workspaceError: err instanceof Error ? err.message : 'Index rebuild failed' });
        throw err;
      } finally {
        set({ isSyncing: false });
      }
    },

    deleteWorkspace: async (id, opts) => {
      try {
        const qs = opts?.flush ? '?flush=true' : '';
        await fetch(resolveApiUrl(`/api/workspaces/${encodeURIComponent(id)}${qs}`), {
          method: 'DELETE',
          headers: buildStoreAuthHeaders(get().activeWorkspaceId),
        });
      } catch {}

      const updatedWorkspaces = get().workspaces.filter((ws) => ws.id !== id);
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('crowdos_workspaces', JSON.stringify(updatedWorkspaces));
      }

      let nextActiveWorkspaceId = null;
      let nextActiveChannelId = null;
      if (updatedWorkspaces.length > 0) {
        nextActiveWorkspaceId = updatedWorkspaces[0].id;
        nextActiveChannelId = updatedWorkspaces[0].categories[0]?.channels[0]?.id || null;
      }

      set({
        workspaces: updatedWorkspaces,
        activeWorkspaceId: nextActiveWorkspaceId,
        activeChannelId: nextActiveChannelId,
      });

      if (typeof localStorage !== 'undefined') {
        if (nextActiveWorkspaceId) {
          localStorage.setItem('crowdos_active_workspace', nextActiveWorkspaceId);
          persistActiveChannel(nextActiveChannelId);
          if (nextActiveChannelId) pushChannelHistory(nextActiveWorkspaceId, nextActiveChannelId, true);
        } else {
          localStorage.removeItem('crowdos_active_workspace');
          localStorage.removeItem('crowdos_active_channel');
          if (typeof window !== 'undefined') {
            try { window.history.pushState({}, '', window.location.pathname); } catch {}
          }
        }
      }
    },

    clearTenantSlices: () => {
      stream.resetWorkspaceStreams();
      set({
        agents: [],
        messages: [],
        modelProfiles: [],
        instructionModules: [],
        modelModules: [],
        toolkitModules: [],
        constraintsModules: [],
        capabilitiesModules: [],
        archivedChannels: [],
        jobsByRun: {},
        runRuntimeByRun: {},
        lastResolvedRuntimeByChannel: {},
        approvalRequests: [],
        inboxDeferred: {},
      });
      if (typeof localStorage !== 'undefined') {
        for (const k of ['crowdos_agents', 'crowdos_messages', 'crowdos_model_profiles', 'crowdos_instruction_modules', 'crowdos_model_modules', 'crowdos_toolkit_modules', 'crowdos_constraints_modules', 'crowdos_capabilities_modules']) {
          try { localStorage.removeItem(k); } catch {}
        }
      }
    },

    enterWorkspace: async (id) => {
      const prevWs = get().activeWorkspaceId;
      const prevCh = get().activeChannelId;
      if (prevCh) emitChannelLeave(prevCh, prevWs);
      if (prevWs && prevWs !== id) emitWorkspaceLeave(prevWs);
      setActiveWorkspaceId(id);
      get().clearTenantSlices();
      const currentWS = get().workspaces.find((ws) => ws.id === id);
      const storedChannelId = typeof localStorage !== 'undefined' ? localStorage.getItem('crowdos_active_channel') : null;
      const hashChannelId = getHashChannelId();
      const hashWsId = getHashWorkspaceId();
      const validIds = new Set([
        ...(currentWS?.channels?.map((c) => c.id) || []),
        ...(currentWS?.categories.flatMap((c) => c.channels.map((ch) => ch.id)) || []),
      ]);
      let chId: string | null = null;
      if (hashChannelId && (!hashWsId || hashWsId === id) && validIds.has(hashChannelId)) chId = hashChannelId;
      else if (storedChannelId && validIds.has(storedChannelId)) chId = storedChannelId;
      else chId = currentWS?.categories[0]?.channels[0]?.id || getFirstChannelId(currentWS as Workspace | undefined);

      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('crowdos_active_workspace', id);
        persistActiveChannel(chId);
      }
      if (chId) pushChannelHistory(id, chId, false);

      set({
        activeWorkspaceId: id,
        activeChannelId: chId,
        workspaceError: null,
      });

      await get().fetchWorkspaces();
      await get().fetchDbSync(id).catch(() => {});
      get().resetOnChannelChange(chId ?? undefined);
      if (chId) void get().hydrateChannelPin(chId);
    },

    leaveWorkspace: () => {
      const prevWs = get().activeWorkspaceId;
      const prevCh = get().activeChannelId;
      if (prevCh) emitChannelLeave(prevCh, prevWs);
      if (prevWs) emitWorkspaceLeave(prevWs);
      setActiveWorkspaceId(null);
      get().clearTenantSlices();
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem('crowdos_active_workspace');
        localStorage.removeItem('crowdos_active_channel');
      }
      if (typeof window !== 'undefined') {
        try { window.history.pushState({}, '', window.location.pathname); } catch {}
      }
      set({
        activeWorkspaceId: null,
        activeChannelId: null,
        selectedAgentId: null,
        settingsModalOpen: false,
        agentProfileModalOpen: false,
        workspaceError: null,
      });
    },

    deleteCategory: async (categoryId) => {
      try {
        await fetchNoContentOrThrow(`/api/categories/${categoryId}`, { method: 'DELETE' }, 'Failed to delete category.');
        await get().fetchWorkspaces();
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to delete category.';
        console.error('Failed to delete category.', err);
        set({ workspaceError: message });
        throw err;
      }
    },

    createCategory: async (name) => {
      try {
        await fetchJsonOrThrow<Category>('/api/categories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            createdBy: 'user',
            position: get().workspaces.find((w) => w.id === get().activeWorkspaceId)?.categories.length || 0,
          }),
        }, 'Failed to create category.');
        await get().fetchWorkspaces();
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to create category.';
        console.error('Failed to create category.', err);
        set({ workspaceError: message });
        throw err;
      }
    },

    createChannel: async (categoryId, name, description) => {
      try {
        const activeWS = get().workspaces.find((w) => w.id === get().activeWorkspaceId);
        let position = 0;
        if (categoryId) {
          const cat = activeWS?.categories.find((c) => c.id === categoryId);
          position = cat?.channels.length || 0;
        } else {
          position = activeWS?.channels?.length || 0;
        }

        const created = await fetchJsonOrThrow<Channel>('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            categoryId,
            name,
            ...(description ? { description } : {}),
            createdBy: 'user',
            position,
          }),
        }, 'Failed to create channel.');
        await get().fetchWorkspaces();
        if (created?.id) {
          await get().setActiveChannel(created.id);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to create channel.';
        console.error('Failed to create channel.', err);
        set({ workspaceError: message });
        throw err;
      }
    },

    deleteChannel: async (channelId) => {
      try {
        await fetchNoContentOrThrow(`/api/channels/${channelId}`, { method: 'DELETE' }, 'Failed to delete channel.');
        await get().fetchWorkspaces();
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to delete channel.';
        console.error('Failed to delete channel.', err);
        set({ workspaceError: message });
        throw err;
      }
    },

    archiveChannel: async (channelId, archive) => {
      try {
        await fetchJsonOrThrow<Channel>(`/api/channels/${channelId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: archive ? 'archived' : 'standard' }),
        }, archive ? 'Failed to archive channel.' : 'Failed to restore channel.');
        await get().fetchWorkspaces();
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to archive channel.';
        console.error('Failed to archive channel.', err);
        set({ workspaceError: message });
        throw err;
      }
    },

    reorderCategory: async (categoryId, direction) => {
      const activeWS = get().workspaces.find((w) => w.id === get().activeWorkspaceId);
      if (!activeWS) return;
      const index = activeWS.categories.findIndex((c) => c.id === categoryId);
      if (index === -1) return;
      const targetIndex = direction === 'up' ? index - 1 : index + 1;
      if (targetIndex < 0 || targetIndex >= activeWS.categories.length) return;

      const updatedCategories = [...activeWS.categories];
      const [removed] = updatedCategories.splice(index, 1);
      updatedCategories.splice(targetIndex, 0, removed);

      const updatedWorkspaces = get().workspaces.map((ws) =>
        ws.id === get().activeWorkspaceId ? { ...ws, categories: updatedCategories } : ws,
      );
      set({ workspaces: updatedWorkspaces });

      try {
        await Promise.all(updatedCategories.map((category, position) =>
          fetchJsonOrThrow<Category>(`/api/categories/${category.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ position }),
          }, 'Failed to reorder category.'),
        ));
        await get().fetchWorkspaces();
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to reorder category.';
        console.error('Failed to reorder category.', err);
        set({ workspaceError: message });
        await get().fetchWorkspaces();
        throw err;
      }
    },

    reorderChannel: async (channelId, direction) => {
      const activeWS = get().workspaces.find((w) => w.id === get().activeWorkspaceId);
      if (!activeWS) return;

      let foundCatId: string | null = null;
      let foundIndex = -1;
      let channelList = activeWS.channels || [];

      const topLevelIndex = channelList.findIndex((ch) => ch.id === channelId);
      if (topLevelIndex !== -1) {
        foundIndex = topLevelIndex;
      }
      if (foundIndex === -1) {
        for (const cat of activeWS.categories) {
          const idx = cat.channels.findIndex((ch) => ch.id === channelId);
          if (idx !== -1) {
            foundCatId = cat.id;
            foundIndex = idx;
            channelList = cat.channels;
            break;
          }
        }
      }
      if (foundIndex === -1) return;

      const targetIndex = direction === 'up' ? foundIndex - 1 : foundIndex + 1;
      if (targetIndex < 0 || targetIndex >= channelList.length) return;

      const updatedChannels = [...channelList];
      const [removed] = updatedChannels.splice(foundIndex, 1);
      updatedChannels.splice(targetIndex, 0, removed);

      const updatedCategories = foundCatId
        ? activeWS.categories.map((c) => (c.id === foundCatId ? { ...c, channels: updatedChannels } : c))
        : activeWS.categories;

      const updatedWorkspaces = get().workspaces.map((ws) =>
        ws.id === get().activeWorkspaceId
          ? { ...ws, channels: foundCatId ? ws.channels : updatedChannels, categories: updatedCategories }
          : ws,
      );
      set({ workspaces: updatedWorkspaces });

      try {
        await Promise.all(updatedChannels.map((channel, position) =>
          fetchJsonOrThrow<Channel>(`/api/channels/${channel.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ position }),
          }, 'Failed to reorder channel.'),
        ));
        await get().fetchWorkspaces();
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to reorder channel.';
        console.error('Failed to reorder channel.', err);
        set({ workspaceError: message });
        await get().fetchWorkspaces();
        throw err;
      }
    },

    toggleCategoryCollapse: (categoryId) => {
      const updatedWorkspaces = get().workspaces.map((ws) => {
        if (ws.id === get().activeWorkspaceId) {
          return {
            ...ws,
            categories: ws.categories.map((cat) =>
              cat.id === categoryId ? { ...cat, collapsed: !cat.collapsed } : cat,
            ),
          };
        }
        return ws;
      });
      set({ workspaces: updatedWorkspaces });
    },
  };
}
