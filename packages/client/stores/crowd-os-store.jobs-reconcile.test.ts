import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const socketMocks = vi.hoisted(() => {
  const handlers: Record<string, (...args: any[]) => void> = {};
  return {
    handlers,
    socket: {
      on: vi.fn((ev: string, fn: (...args: any[]) => void) => {
        handlers[ev] = fn;
      }),
      off: vi.fn(),
      emit: vi.fn(),
      disconnect: vi.fn(),
      connect: vi.fn(),
    },
    emitChannelJoin: vi.fn(),
    emitChannelLeave: vi.fn(),
    emitWorkspaceLeave: vi.fn(),
    refreshSocketPin: vi.fn(),
  };
});

vi.mock('../src/config/socket', () => ({
  socket: socketMocks.socket,
  emitChannelJoin: socketMocks.emitChannelJoin,
  emitChannelLeave: socketMocks.emitChannelLeave,
  emitWorkspaceLeave: socketMocks.emitWorkspaceLeave,
  refreshSocketPin: socketMocks.refreshSocketPin,
}));

import { useCrowdOSStore } from './crowd-os-store';
import { setActiveWorkspaceId } from '../src/api/client';

function jsonRes(ok: boolean, status: number, body: unknown): Response {
  return {
    ok,
    status,
    clone() { return this; },
    json: async () => body,
  } as unknown as Response;
}

describe('jobsByRun workspace isolation and server reconciliation', () => {
  beforeEach(() => {
    setActiveWorkspaceId('ws-a');
    useCrowdOSStore.setState({
      activeWorkspaceId: 'ws-a',
      activeChannelId: 'ch-a',
      workspaces: [{
        id: 'ws-a',
        name: 'Workspace A',
        icon: '💼',
        categories: [],
        channels: [{ id: 'ch-a', name: 'general' }],
        createdAt: '2026-01-01T00:00:00.000Z',
      }],
      archivedChannels: [],
      agents: [{ id: 'ag-a', name: 'Alpha' }],
      jobsByRun: {},
      runRuntimeByRun: {},
    } as any);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    setActiveWorkspaceId(null);
  });

  it('drops foreign-workspace run.status_changed events and clears jobsByRun on clearTenantSlices', () => {
    const handler = socketMocks.handlers['run.status_changed'];
    expect(typeof handler).toBe('function');

    handler({
      eventId: 'ev-1',
      type: 'run.status_changed',
      seq: 1,
      payload: {
        runId: 'run-foreign',
        channelId: 'ch-b',
        agentId: 'ag-b',
        workspaceId: 'ws-b',
        status: 'resumable',
      },
    });
    expect(useCrowdOSStore.getState().jobsByRun['run-foreign']).toBeUndefined();

    handler({
      eventId: 'ev-2',
      type: 'run.status_changed',
      seq: 2,
      payload: {
        runId: 'run-local',
        channelId: 'ch-a',
        agentId: 'ag-a',
        workspaceId: 'ws-a',
        runtimeType: 'agentic',
        status: 'resumable',
      },
    });
    expect(useCrowdOSStore.getState().jobsByRun['run-local']?.status).toBe('resumable');
    expect(useCrowdOSStore.getState().jobsByRun['run-local']?.agentNames).toEqual({ 'ag-a': 'Alpha' });

    useCrowdOSStore.getState().clearTenantSlices();
    expect(useCrowdOSStore.getState().jobsByRun).toEqual({});
  });

  it('hydrateRuns prunes stale resumable rows in non-durable local mode and replaces mirror on durable mode', async () => {
    useCrowdOSStore.setState({
      jobsByRun: {
        'run-stale': {
          runId: 'run-stale',
          channelId: 'ch-a',
          agentIds: ['ag-a'],
          workspaceId: 'ws-a',
          runtime: 'agentic',
          status: 'resumable',
          firstSeenAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    } as any);

    vi.stubGlobal('fetch', vi.fn(async () => jsonRes(true, 200, { runs: [], durable: false })));
    await useCrowdOSStore.getState().hydrateRuns('ws-a');
    expect(useCrowdOSStore.getState().jobsByRun['run-stale']).toBeUndefined();

    vi.stubGlobal('fetch', vi.fn(async () => jsonRes(true, 200, {
      runs: [{
        id: 'run-db-1',
        agentId: 'ag-a',
        channelId: 'ch-a',
        workspaceId: 'ws-a',
        runtimeType: 'coding',
        status: 'resumable',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:01:00.000Z',
      }],
      durable: true,
    })));
    await useCrowdOSStore.getState().hydrateRuns('ws-a');
    expect(useCrowdOSStore.getState().jobsByRun['run-db-1']?.status).toBe('resumable');
    expect(useCrowdOSStore.getState().jobsByRun['run-db-1']?.elapsedMs).toBe(60_000);
  });

  it('retryRun reconciles 400 run-not-resumable via GET /api/runs/:id and evicts 404/403 rows', async () => {
    useCrowdOSStore.setState({
      jobsByRun: {
        'run-1': {
          runId: 'run-1',
          channelId: 'ch-a',
          agentIds: ['ag-a'],
          workspaceId: 'ws-a',
          runtime: 'agentic',
          status: 'resumable',
          firstSeenAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        'run-gone': {
          runId: 'run-gone',
          channelId: 'ch-a',
          agentIds: ['ag-a'],
          workspaceId: 'ws-a',
          runtime: 'agentic',
          status: 'resumable',
          firstSeenAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    } as any);

    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = typeof input === 'string' ? input : String((input as Request).url);
      if (url.endsWith('/api/runs/run-1/resume')) return jsonRes(false, 400, { error: 'run not resumable' });
      if (url.endsWith('/api/runs/run-1')) {
        return jsonRes(true, 200, {
          run: {
            id: 'run-1',
            agentId: 'ag-a',
            channelId: 'ch-a',
            workspaceId: 'ws-a',
            runtimeType: 'agentic',
            status: 'completed',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:02:00.000Z',
          },
          compensations: [],
        });
      }
      if (url.endsWith('/api/runs/run-gone/resume')) return jsonRes(false, 400, { error: 'run not resumable' });
      if (url.endsWith('/api/runs/run-gone')) return jsonRes(false, 404, { error: 'run not found' });
      return jsonRes(true, 200, {});
    }));

    await expect(useCrowdOSStore.getState().retryRun('run-1')).rejects.toThrow('Run is completed and cannot be resumed.');
    expect(useCrowdOSStore.getState().jobsByRun['run-1']?.status).toBe('completed');

    await expect(useCrowdOSStore.getState().retryRun('run-gone')).rejects.toThrow('Run no longer exists in this workspace');
    expect(useCrowdOSStore.getState().jobsByRun['run-gone']).toBeUndefined();
  });

  it('retryRun throws when server returns 200 with delivery: failed', async () => {
    useCrowdOSStore.setState({
      jobsByRun: {
        'run-fail': {
          runId: 'run-fail',
          channelId: 'ch-a',
          agentIds: ['ag-a'],
          workspaceId: 'ws-a',
          runtime: 'agentic',
          status: 'resumable',
          firstSeenAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    } as any);

    vi.stubGlobal('fetch', vi.fn(async () => jsonRes(true, 200, {
      runId: 'run-fail',
      status: 'failed',
      delivery: 'failed',
      deliveryDetail: 'agent not found: ag-a',
    })));

    await expect(useCrowdOSStore.getState().retryRun('run-fail')).rejects.toThrow('agent not found: ag-a');
    expect(useCrowdOSStore.getState().jobsByRun['run-fail']?.status).toBe('failed');
  });
});
