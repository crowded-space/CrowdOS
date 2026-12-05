import { beforeEach, describe, expect, it, vi } from 'vitest';

// Harness socket: the store registers listeners at module load; nothing here
// emits them, but the mock keeps store creation side-effect free.
vi.mock('../src/config/socket', () => ({
  socket: {
    on: () => {},
    emit: () => {},
    disconnect: () => {},
    connect: () => {},
  },
  emitChannelJoin: () => {},
  emitChannelLeave: () => {},
  emitWorkspaceLeave: () => {},
  refreshSocketPin: () => {},
}));

import { useCrowdOSStore } from './crowd-os-store';
import type { jobRow } from './crowd-os-store';

// Audit HIGH-3: `inboxItems` now merges two failure sources. A failed run
// already covered by a message-derived failure must not appear twice, and a
// cancelled message with no runId must keep working exactly as before.
function jobRow(runId: string, status: string): jobRow {
  return {
    runId,
    channelId: 'ch-1',
    agentIds: ['agent-1'],
    runtime: 'agentic',
    status,
    step: null,
    elapsedMs: null,
    tokens: null,
    cost: null,
    firstSeenAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z',
  };
}

describe('inboxItems failure sources (audit HIGH-3)', () => {
  beforeEach(() => {
    useCrowdOSStore.setState({
      messages: [],
      jobsByRun: {},
      approvalRequests: [],
      inboxDeferred: {},
      workspaces: [],
    } as any);
  });

  it('dedupes a job failure already covered by a message failure and keeps a run-less cancellation', () => {
    useCrowdOSStore.setState({
      messages: [
        {
          id: 'msg-failed',
          channelId: 'ch-1',
          content: 'boom',
          turnStatus: 'failed',
          metadata: { runId: 'run-1' },
        },
        {
          id: 'msg-cancelled',
          channelId: 'ch-1',
          content: 'Run cancelled by user.',
          turnStatus: 'cancelled',
          metadata: { cancelled: true },
        },
      ],
      jobsByRun: {
        'run-1': jobRow('run-1', 'failed'),
        'run-2': jobRow('run-2', 'failed'),
        'run-3': jobRow('run-3', 'cancelled'),
      },
    } as any);

    const failures = useCrowdOSStore.getState().inboxItems().filter((item) => item.kind === 'failure');

    expect(failures).toEqual([
      {
        id: 'failure:msg-failed',
        kind: 'failure',
        title: 'Run failed',
        detail: 'boom',
        channelId: 'ch-1',
        runId: 'run-1',
        approvalId: null,
      },
      {
        id: 'failure:msg-cancelled',
        kind: 'failure',
        title: 'Run cancelled',
        detail: 'Run cancelled by user.',
        channelId: 'ch-1',
        runId: null,
        approvalId: null,
      },
      {
        id: 'failure:run:run-2',
        kind: 'failure',
        title: 'Run failed',
        detail: 'agent-1',
        channelId: 'ch-1',
        runId: 'run-2',
        approvalId: null,
      },
    ]);
  });
});
