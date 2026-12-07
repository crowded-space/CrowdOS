import { apiClient } from '../../src/api/client';
import { jobFailureItems } from '../inbox-projection';
import type { Category, Channel, Message, Workspace } from '../../types/crowd-os';
import {
  isForeignWorkspacePayload,
  unwrapEnvelope,
  type ApprovalRequest,
  type CrowdOSState,
  type StoreGet,
  type StoreSet,
  type inboxItem,
  type jobRow,
} from './store-types';

export type ApprovalsSlice = Pick<
  CrowdOSState,
  | 'approvalRequests'
  | 'inboxDeferred'
  | 'decideApproval'
  | 'hydratePendingApprovals'
  | 'deferLater'
  | 'undeferInbox'
  | 'inboxItems'
>;

export function createApprovalsSlice(set: StoreSet, get: StoreGet): ApprovalsSlice {
  return {
    approvalRequests: [] as ApprovalRequest[],
    inboxDeferred: {},

    decideApproval: async (approvalId, decision, scope) => {
      const prevEntry = get().approvalRequests.find((r: ApprovalRequest) => r.id === approvalId);
      set((state) => ({
        approvalRequests: state.approvalRequests.map((r: ApprovalRequest) =>
          r.id === approvalId ? { ...r, status: decision } : r
        ),
      }));
      try {
        await apiClient.decideApproval(approvalId, decision, scope ?? null);
      } catch (err) {
        if (prevEntry) {
          set((state) => ({
            approvalRequests: state.approvalRequests.map((r: ApprovalRequest) =>
              r.id === approvalId ? prevEntry : r
            ),
          }));
        }
        console.error('[store] decideApproval failed', err);
        throw err;
      }
    },

    hydratePendingApprovals: async (workspaceId) => {
      const targetWsId = workspaceId ?? get().activeWorkspaceId;
      if (!targetWsId) return;
      let res: Awaited<ReturnType<typeof apiClient.listPendingApprovals>> | null = null;
      try {
        res = await apiClient.listPendingApprovals();
      } catch {
        return;
      }
      if (!res || !Array.isArray(res.approvals)) return;
      if (get().activeWorkspaceId !== targetWsId) return;

      const serverPending: ApprovalRequest[] = res.approvals
        .filter((row) => !row.workspaceId || row.workspaceId === targetWsId)
        .map((row) => ({
          id: row.id,
          runId: row.runId,
          tool: row.toolName || 'unknown',
          argsPreview: (row.argsPreview as Record<string, unknown> | null) ?? null,
          riskClass: row.riskClass || 'general',
          status: 'pending' as const,
          channelId: row.channelId ?? null,
          scope: row.scope ?? null,
          expiresAt: row.expiresAt ?? null,
          requestedBy: row.requestedBy ?? null,
        }));

      const serverIds = new Set(serverPending.map((r) => r.id));
      set((state) => {
        const prev = (state.approvalRequests as ApprovalRequest[]) || [];
        const decidedKept = prev.filter((r) => r.status !== 'pending' && !serverIds.has(r.id));
        const mergedPending = serverPending.map((srv) => {
          const existing = prev.find((p) => p.id === srv.id);
          if (existing && existing.status !== 'pending') return existing;
          return { ...srv, channelId: srv.channelId ?? existing?.channelId ?? null };
        });
        return { approvalRequests: [...decidedKept, ...mergedPending] };
      });
    },

    deferLater: (approvalId) => {
      if (!approvalId) return;
      set((state) => ({
        inboxDeferred: { ...state.inboxDeferred, [approvalId]: true as const },
      }));
    },

    undeferInbox: (approvalId) => {
      if (!approvalId) return;
      set((state) => {
        if (!state.inboxDeferred[approvalId]) return state;
        const next = { ...state.inboxDeferred };
        delete next[approvalId];
        return { inboxDeferred: next };
      });
    },

    inboxItems: () => {
      const state = get();
      const deferred = state.inboxDeferred as Record<string, true>;
      const out: inboxItem[] = [];
      const messageFailureRunIds = new Set<string>();
      for (const req of state.approvalRequests as ApprovalRequest[]) {
        if (req.status !== 'pending') continue;
        if (deferred[req.id]) continue;
        out.push({
          id: 'approval:' + req.id,
          kind: 'approval',
          title: req.tool + ' approval requested',
          detail: req.riskClass,
          channelId: req.channelId ?? null,
          runId: req.runId,
          approvalId: req.id,
        });
      }
      for (const msg of state.messages as Message[]) {
        const st = (msg as Message).turnStatus;
        if (st !== 'failed' && st !== 'cancelled') continue;
        const msgRunId = (msg.metadata as any)?.runId ?? null;
        if (msgRunId) messageFailureRunIds.add(msgRunId);
        out.push({
          id: 'failure:' + msg.id,
          kind: 'failure',
          title: st === 'failed' ? 'Run failed' : 'Run cancelled',
          detail: msg.content ? msg.content.slice(0, 120) : null,
          channelId: msg.channelId,
          runId: msgRunId,
          approvalId: null,
        });
      }
      for (const item of jobFailureItems(state.jobsByRun as Record<string, jobRow>)) {
        if (item.runId && messageFailureRunIds.has(item.runId)) continue;
        out.push(item);
      }
      for (const ws of state.workspaces as Workspace[]) {
        const top = (ws.channels || []) as Channel[];
        const cats = (ws.categories || []).flatMap((c: Category) => c.channels || []) as Channel[];
        for (const ch of [...top, ...cats]) {
          if (!ch.hasMention) continue;
          out.push({
            id: 'mention:' + ch.id,
            kind: 'mention',
            title: 'Mention in #' + ch.name,
            detail: null,
            channelId: ch.id,
            runId: null,
            approvalId: null,
          });
        }
      }
      return out;
    },
  };
}

export function createApprovalSocketHandlers(
  set: StoreSet,
  get: StoreGet,
  persistSeq: (channelId: string, seq: number) => void,
) {
  function handleApprovalRequested(raw: any) {
    const { payload, seq } = unwrapEnvelope(raw);
    const data = payload ?? raw;
    if (!data || isForeignWorkspacePayload(data, get().activeWorkspaceId)) return;
    if (typeof seq === 'number' && data.channelId) persistSeq(data.channelId, seq);
    const approvalId = data.approvalId || data.id;
    const runId = data.runId;
    const tool = data.tool || data.toolName || 'unknown';
    if (!approvalId || !runId) return;
    const channelId = (data.channelId as string) || get().activeChannelId;
    const req: ApprovalRequest = {
      id: approvalId,
      runId,
      tool,
      argsPreview: (data.argsPreview as Record<string, unknown> | null) ?? null,
      riskClass: (data.riskClass as string) || 'general',
      status: 'pending',
      channelId: channelId || null,
      scope: (data.scope as string | null) ?? null,
      expiresAt: (data.expiresAt as string | null) ?? null,
      requestedBy: (data.requestedBy as string | null) ?? null,
    };
    set((state) => {
      if (state.approvalRequests.some((r: ApprovalRequest) => r.id === req.id)) return state;
      return { approvalRequests: [...state.approvalRequests, req] };
    });
  }

  function handleApprovalDecided(raw: any) {
    const { payload, seq } = unwrapEnvelope(raw);
    const data = payload ?? raw;
    if (!data || isForeignWorkspacePayload(data, get().activeWorkspaceId)) return;
    if (typeof seq === 'number' && data.channelId) persistSeq(data.channelId, seq);
    const approvalId = data.approvalId || data.id;
    const decision = (data.decision as string) || 'approved';
    if (!approvalId) return;
    set((state) => ({
      approvalRequests: state.approvalRequests.map((r: ApprovalRequest) =>
        r.id === approvalId ? { ...r, status: decision as ApprovalRequest['status'] } : r
      ),
    }));
  }

  function handleArtifactCreated(raw: any) {
    const { payload, seq } = unwrapEnvelope(raw);
    const data = payload ?? raw;
    if (!data || isForeignWorkspacePayload(data, get().activeWorkspaceId)) return;
    if (typeof seq === 'number' && (data.channelId as string)) persistSeq(data.channelId as string, seq);
    const runId = (data.runId as string) || (data.artifact as any)?.runId;
    if (runId) {
      void get().fetchArtifacts(runId);
    }
  }

  return {
    handleApprovalRequested,
    handleApprovalDecided,
    handleArtifactCreated,
  };
}
