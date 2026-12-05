import { describe, expect, it } from 'vitest';
import { projectJobStatusEvent, projectServerRunRow } from './job-projection';
import type { jobRow } from './crowd-os-store';

// Pure unit tests for the shared jobs-slice projection: the SAME row model
// live socket ingestion and reconnect gap replay must build through (never a
// second run model). No jsdom — the module has no store, socket, or clock
// access.
const NOW = '2026-01-01T12:00:00.000Z';

function baseRow(overrides: Partial<jobRow> = {}): jobRow {
  return {
    runId: 'run-1',
    channelId: 'ch-1',
    agentIds: ['agent-1'],
    runtime: 'agentic',
    status: 'running',
    step: null,
    elapsedMs: null,
    tokens: null,
    cost: null,
    firstSeenAt: '2026-01-01T11:59:00.000Z',
    updatedAt: '2026-01-01T11:59:00.000Z',
    ...overrides,
  };
}

describe('projectJobStatusEvent', () => {
  it('creates a row from the first event: raw status, elapsedMs 0, agentIds union, runtime from payload', () => {
    // Arrange
    const nowIso = NOW;
    // Act
    const row = projectJobStatusEvent(undefined, {
      runId: 'run-1',
      channelId: 'ch-1',
      agentId: 'agent-1',
      runtimeType: 'coding',
      status: 'Running',
    }, null, nowIso);
    // Assert
    expect(row).toEqual({
      runId: 'run-1',
      channelId: 'ch-1',
      agentIds: ['agent-1'],
      runtime: 'coding',
      status: 'Running', // raw, never lowercased
      step: null,
      elapsedMs: 0,
      tokens: null,
      cost: null,
      firstSeenAt: nowIso,
      updatedAt: nowIso,
    });
  });

  it('merges a second event: sticky firstSeenAt, agentIds union, recomputed elapsedMs, preserved step/tokens/cost', () => {
    // Arrange
    const prev = baseRow({ step: '2/5', tokens: 1234, cost: 0.5, elapsedMs: 1000 });
    // Act
    const row = projectJobStatusEvent(prev, {
      runId: 'run-1',
      channelId: 'ch-1',
      agentId: 'agent-2',
      status: 'completed',
    }, 'swarm', NOW);
    // Assert
    expect(row).toEqual({
      runId: 'run-1',
      channelId: 'ch-1',
      agentIds: ['agent-1', 'agent-2'],
      runtime: 'swarm', // no runtimeType in payload → fallback wins
      status: 'completed',
      step: '2/5',
      elapsedMs: 60_000, // NOW - prev.firstSeenAt (11:59:00 → 12:00:00)
      tokens: 1234,
      cost: 0.5,
      firstSeenAt: '2026-01-01T11:59:00.000Z',
      updatedAt: NOW,
    });
  });

  it('does not duplicate an agentId the row already carries', () => {
    // Arrange
    const prev = baseRow({ agentIds: ['agent-1', 'agent-2'] });
    // Act
    const row = projectJobStatusEvent(prev, {
      runId: 'run-1', channelId: 'ch-1', agentId: 'agent-2', status: 'running',
    }, null, NOW);
    // Assert
    expect(row?.agentIds).toEqual(['agent-1', 'agent-2']);
  });

  it.each([
    ['runId missing', { channelId: 'ch-1', status: 'running' }],
    ['runId empty', { runId: '', channelId: 'ch-1', status: 'running' }],
    ['channelId missing', { runId: 'run-1', status: 'running' }],
    ['channelId empty', { runId: 'run-1', channelId: '', status: 'running' }],
    ['status missing', { runId: 'run-1', channelId: 'ch-1' }],
    ['status empty', { runId: 'run-1', channelId: 'ch-1', status: '' }],
  ])('returns null when %s (even with a prev row)', (_label, payload) => {
    // Arrange
    const prev = baseRow();
    // Act
    const row = projectJobStatusEvent(prev, payload, 'agentic', NOW);
    // Assert
    expect(row).toBeNull();
  });

  it('resolves runtime: payload runtimeType wins, else fallbackRuntime, else null', () => {
    // Arrange: nothing beyond the three calls below.
    // Act + Assert
    expect(projectJobStatusEvent(undefined, {
      runId: 'run-1', channelId: 'ch-1', status: 'running', runtimeType: 'coding',
    }, 'swarm', NOW)?.runtime).toBe('coding');
    expect(projectJobStatusEvent(undefined, {
      runId: 'run-1', channelId: 'ch-1', status: 'running',
    }, 'swarm', NOW)?.runtime).toBe('swarm');
    expect(projectJobStatusEvent(undefined, {
      runId: 'run-1', channelId: 'ch-1', status: 'running',
    }, null, NOW)?.runtime).toBeNull();
  });

  it('never stores a non-string runtimeType: null, non-string, and empty string all fall back', () => {
    // Arrange: fallbacks exercised with no prev row.
    // Act + Assert
    expect(projectJobStatusEvent(undefined, {
      runId: 'run-1', channelId: 'ch-1', status: 'running', runtimeType: null,
    }, 'agentic', NOW)?.runtime).toBe('agentic');
    expect(projectJobStatusEvent(undefined, {
      runId: 'run-1', channelId: 'ch-1', status: 'running', runtimeType: 42,
    }, null, NOW)?.runtime).toBeNull();
    expect(projectJobStatusEvent(undefined, {
      runId: 'run-1', channelId: 'ch-1', status: 'running', runtimeType: '',
    }, 'swarm', NOW)?.runtime).toBe('swarm');
  });

  it('stores null elapsedMs when firstSeenAt is unparseable', () => {
    // Arrange
    const prev = baseRow({ firstSeenAt: 'not-a-date' });
    // Act
    const row = projectJobStatusEvent(prev, {
      runId: 'run-1', channelId: 'ch-1', status: 'running',
    }, null, NOW);
    // Assert
    expect(row?.elapsedMs).toBeNull();
    expect(row?.firstSeenAt).toBe('not-a-date'); // sticky regardless of parseability
  });

  it('records optional workspaceId, agentNames, and channelName snapshots when provided', () => {
    const row = projectJobStatusEvent(undefined, {
      runId: 'run-1',
      channelId: 'ch-1',
      agentId: 'agent-1',
      workspaceId: 'ws-1',
      agentName: 'Writer',
      channelName: '#general',
      runtimeType: 'agentic',
      status: 'resumable',
    }, null, NOW);
    expect(row?.workspaceId).toBe('ws-1');
    expect(row?.agentNames).toEqual({ 'agent-1': 'Writer' });
    expect(row?.channelName).toBe('#general');
  });

  it('projectServerRunRow computes honest duration and returns null when createdAt === updatedAt', () => {
    const zeroDur = projectServerRunRow({
      id: 'run-zero',
      agentId: 'ag-1',
      channelId: 'ch-1',
      workspaceId: 'ws-1',
      runtimeType: 'agentic',
      status: 'resumable',
      createdAt: '2026-01-01T12:00:00.000Z',
      updatedAt: '2026-01-01T12:00:00.000Z',
    }, undefined, { agentName: 'Ridder', channelName: '#ops' });
    expect(zeroDur.elapsedMs).toBeNull();
    expect(zeroDur.agentNames).toEqual({ 'ag-1': 'Ridder' });
    expect(zeroDur.channelName).toBe('#ops');
    expect(zeroDur.workspaceId).toBe('ws-1');

    const positiveDur = projectServerRunRow({
      id: 'run-pos',
      agentId: 'ag-1',
      channelId: 'ch-1',
      workspaceId: 'ws-1',
      runtimeType: 'coding',
      status: 'completed',
      createdAt: '2026-01-01T12:00:00.000Z',
      updatedAt: '2026-01-01T12:01:05.000Z',
    });
    expect(positiveDur.elapsedMs).toBe(65_000);
  });
});
