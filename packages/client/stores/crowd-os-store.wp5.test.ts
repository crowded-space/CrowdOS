import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/config/socket', () => ({
  socket: {
    on: () => {},
    off: () => {},
    emit: () => {},
    connect: () => {},
    disconnect: () => ({ connect: () => {} }),
  },
  emitChannelJoin: () => {},
  emitChannelLeave: () => {},
  emitWorkspaceLeave: () => {},
  refreshSocketPin: () => {},
  setSocketBackendUrl: () => {},
}));

import { useCrowdOSStore } from './crowd-os-store';
import { apiClient } from '../src/api/client';

describe('crowdOsStore WP-5 regressions', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    useCrowdOSStore.setState({
      workspaces: [
        {
          id: 'ws-1',
          name: 'WS',
          icon: '💼',
          categories: [
            {
              id: 'cat-1',
              name: 'General',
              channels: [
                { id: 'ch-1', name: 'one', type: 'text', unreadCount: 0 },
                { id: 'ch-2', name: 'two', type: 'text', unreadCount: 0 },
              ],
            },
          ],
          channels: [],
          timestamp: '2026-01-01T00:00:00.000Z',
        },
      ],
      activeWorkspaceId: 'ws-1',
      activeChannelId: null,
      messages: [],
      channelCursors: {},
      approvalRequests: [],
      pinnedModeByChannel: {},
      isPinned: false,
      selectedMode: 'auto',
    } as any);
  });

  it('ignores stale setActiveChannel message fetch when user switches channels mid-flight', async () => {
    let resolveCh1!: (value: Response) => void;
    const ch1Promise = new Promise<Response>((res) => {
      resolveCh1 = res;
    });

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/channels/ch-1/messages')) return ch1Promise;
        if (url.includes('/api/channels/ch-2/messages')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                messages: [
                  {
                    id: 'msg-ch2',
                    channelId: 'ch-2',
                    authorType: 'human',
                    authorId: 'u1',
                    authorName: 'User',
                    content: 'from ch-2',
                    timestamp: '2026-01-01T00:00:00.000Z',
                  },
                ],
                cursor: null,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
      }),
    );

    const p1 = useCrowdOSStore.getState().setActiveChannel('ch-1');
    const p2 = useCrowdOSStore.getState().setActiveChannel('ch-2');
    await p2;

    resolveCh1(
      new Response(
        JSON.stringify({
          messages: [
            {
              id: 'msg-ch1-stale',
              channelId: 'ch-1',
              authorType: 'human',
              authorId: 'u1',
              authorName: 'User',
              content: 'stale from ch-1',
              timestamp: '2026-01-01T00:00:00.000Z',
            },
          ],
          cursor: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await p1;

    const state = useCrowdOSStore.getState();
    expect(state.activeChannelId).toBe('ch-2');
    expect(state.messages.map((m) => m.id)).toEqual(['msg-ch2']);
  });

  it('rolls back optimistic approvalRequests status when decideApproval fails', async () => {
    useCrowdOSStore.setState({
      approvalRequests: [
        {
          id: 'apr-1',
          runId: 'run-1',
          channelId: 'ch-1',
          tool: 'execute_bash',
          riskClass: 'destructive',
          argsPreview: { cmd: 'rm -rf /tmp/x' },
          status: 'pending',
          expiresAt: null,
        },
      ],
    } as any);

    vi.spyOn(apiClient, 'decideApproval').mockRejectedValueOnce(new Error('Network error'));

    await expect(useCrowdOSStore.getState().decideApproval('apr-1', 'approved', null)).rejects.toThrow('Network error');
    expect(useCrowdOSStore.getState().approvalRequests[0]?.status).toBe('pending');
  });

  it('preserves channel pinned runtime on resetOnChannelChange even when draft exists', () => {
    useCrowdOSStore.setState({
      pinnedModeByChannel: { 'ch-pinned': 'agentic' },
      draftByChannel: {
        'ch-pinned': {
          text: 'hello',
          mentionIds: [],
          runtime: 'chat',
          mountSnapshot: null,
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
      selectedMode: 'chat',
      isPinned: false,
    } as any);

    useCrowdOSStore.getState().resetOnChannelChange('ch-pinned');
    const state = useCrowdOSStore.getState();
    expect(state.isPinned).toBe(true);
    expect(state.selectedMode).toBe('agentic');
  });
});
