import { describe, expect, it } from 'vitest';
import { jobFailureItems } from './inbox-projection';
import type { jobRow } from './crowd-os-store';

// Unit tests for the inbox failure projection (audit HIGH-3): failures must
// come from the authoritative projected run model because the server never
// sets message `turnStatus`. No jsdom — the module has no store access.
function baseRow(overrides: Partial<jobRow> = {}): jobRow {
  return {
    runId: 'run-1',
    channelId: 'ch-1',
    agentIds: ['agent-1'],
    runtime: 'agentic',
    status: 'failed',
    step: null,
    elapsedMs: null,
    tokens: null,
    cost: null,
    firstSeenAt: '2026-01-01T11:59:00.000Z',
    updatedAt: '2026-01-01T11:59:00.000Z',
    ...overrides,
  };
}

describe('jobFailureItems', () => {
  it('projects a failed run into a full inbox item', () => {
    const items = jobFailureItems({
      'run-1': baseRow({ agentIds: ['agent-1', 'agent-2'], channelId: 'ch-9' }),
    });

    expect(items).toEqual([
      {
        id: 'failure:run:run-1',
        kind: 'failure',
        title: 'Run failed',
        detail: 'agent-1, agent-2',
        channelId: 'ch-9',
        runId: 'run-1',
        approvalId: null,
      },
    ]);
  });

  it('keeps only failed runs — cancelled, resumable, orphaned, completed, and running never qualify', () => {
    const rows: Record<string, jobRow> = {
      failed: baseRow({ runId: 'run-failed', status: 'failed' }),
      'failed-uppercase': baseRow({ runId: 'run-failed-uppercase', status: 'FAILED' }),
      cancelled: baseRow({ runId: 'run-cancelled', status: 'cancelled' }),
      resumable: baseRow({ runId: 'run-resumable', status: 'resumable' }),
      orphaned: baseRow({ runId: 'run-orphaned', status: 'orphaned' }),
      completed: baseRow({ runId: 'run-completed', status: 'completed' }),
      running: baseRow({ runId: 'run-running', status: 'running' }),
    };

    const items = jobFailureItems(rows);

    expect(items.map((item) => item.runId)).toEqual(['run-failed', 'run-failed-uppercase']);
  });

  it('orders newest first by updatedAt, then runId for a stable tie', () => {
    const items = jobFailureItems({
      older: baseRow({ runId: 'run-older', updatedAt: '2026-01-01T10:00:00.000Z' }),
      'tie-b': baseRow({ runId: 'run-tie-b', updatedAt: '2026-01-01T12:00:00.000Z' }),
      'tie-a': baseRow({ runId: 'run-tie-a', updatedAt: '2026-01-01T12:00:00.000Z' }),
      newest: baseRow({ runId: 'run-newest', updatedAt: '2026-01-01T13:00:00.000Z' }),
    });

    expect(items.map((item) => item.runId)).toEqual([
      'run-newest',
      'run-tie-a',
      'run-tie-b',
      'run-older',
    ]);
  });

  it('sets detail to null when the run carries no agents', () => {
    const items = jobFailureItems({ 'run-1': baseRow({ agentIds: [] }) });

    expect(items[0].detail).toBeNull();
  });

  it('returns an empty list when nothing failed', () => {
    expect(jobFailureItems({})).toEqual([]);
  });
});
