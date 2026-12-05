import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';

// OperationsInbox reads the store through useCrowdOSStore(useShallow(...)).
// Under SSR (renderToString) zustand v5 serves getInitialState() as the
// server snapshot, so a setState-seeded real store would render empty; the
// test therefore binds the component to a plain seeded store module — the
// component under test and its wiring are unchanged. The seeded inboxItems
// output stands in for the store projector; jobFailureItems itself is
// covered by its own unit test.
const seed = vi.hoisted(() => {
  const state: Record<string, any> = {
    items: [] as any[],
    jobsByRun: {} as Record<string, any>,
    approvalRequests: [],
    inboxDeferred: {},
    decideApproval: vi.fn(),
    deferLater: vi.fn(),
    undeferInbox: vi.fn(),
    setActiveChannel: vi.fn(),
    retryRun: vi.fn(() => Promise.resolve()),
    activeChannelId: 'ch-1',
    agents: [] as any[],
    workspaces: [{
      id: 'ws-1',
      name: 'WS',
      icon: '💼',
      categories: [],
      channels: [{ id: 'ch-1', name: 'general' }],
      createdAt: '2026-01-01T00:00:00.000Z',
    }],
  };
  state.inboxItems = () => state.items;
  return state;
});

vi.mock('../../stores/crowd-os-store', () => ({
  useCrowdOSStore: (selector: (s: typeof seed) => unknown) => selector(seed),
}));

import { OperationsInbox } from './OperationsInbox';

// Audit HIGH-3: the server never sets message turnStatus, so real failed runs
// reach the inbox through the jobs-derived failure projection. Retry must
// only be enabled for a linked run the server still reports as `resumable`;
// every other state would 400 at POST /api/runs/:id/resume.
function failureItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'failure:run:run-1',
    kind: 'failure',
    title: 'Run failed',
    detail: 'agent-1',
    channelId: 'ch-1',
    runId: 'run-1',
    approvalId: null,
    ...overrides,
  };
}

function jobRow(status: string) {
  return {
    runId: 'run-1',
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

function renderInbox(): string {
  return renderToString(<OperationsInbox />).replace(/<!-- -->/g, '');
}

function retryButton(html: string, itemId: string): string {
  const match = html.match(new RegExp('<button[^>]*aria-label="Retry ' + itemId + '"[^>]*>'));
  if (!match) throw new Error('retry button not found for ' + itemId);
  return match[0];
}

beforeEach(() => {
  seed.items = [];
  seed.jobsByRun = {};
  seed.agents = [];
});

describe('OperationsInbox failure retry gating (audit HIGH-3)', () => {
  it('disables Retry for a failed run and says why instead of promising a dead end', () => {
    seed.items = [failureItem()];
    seed.jobsByRun = { 'run-1': jobRow('failed') };

    const html = renderInbox();
    const button = retryButton(html, 'failure:run:run-1');

    expect(button).toContain('disabled=""');
    expect(button).toContain('title="Only resumable (parked) runs can be retried — this run is failed"');
  });

  it('enables Retry only when the linked run is resumable', () => {
    seed.items = [failureItem()];
    seed.jobsByRun = { 'run-1': jobRow('resumable') };

    const html = renderInbox();
    const button = retryButton(html, 'failure:run:run-1');

    expect(button).not.toContain('disabled=""');
    expect(button).toContain('title="Retry this run (resume from checkpoint)"');
  });

  it('disables Retry for a failure with no linked run', () => {
    seed.items = [failureItem({ id: 'failure:cancelled-1', title: 'Run cancelled', runId: null })];
    seed.jobsByRun = {};

    const html = renderInbox();
    const button = retryButton(html, 'failure:cancelled-1');

    expect(button).toContain('disabled=""');
    expect(button).toContain('title="No run linked, retry unavailable"');
  });

  it('says the linked run state when it is not resumable but is still tracked', () => {
    seed.items = [failureItem()];
    seed.jobsByRun = { 'run-1': jobRow('cancelled') };

    const html = renderInbox();
    const button = retryButton(html, 'failure:run:run-1');

    expect(button).toContain('disabled=""');
    expect(button).toContain('title="Only resumable (parked) runs can be retried — this run is cancelled"');
  });
});

// 2026-11-18 audit LOW-12: failure rows projected from jobsByRun carry raw
// agent ids in `detail`. The inbox must resolve those through the store roster
// (the same agentNameById pattern JobsView uses) and show a friendly fallback
// for an unknown id — never a bare UUID. Message-level failure detail (free
// text) must stay untouched.
describe('OperationsInbox failure detail agent labels (audit LOW-12)', () => {
  it('resolves known agent ids to names instead of rendering raw ids', () => {
    seed.agents = [
      { id: 'agent-1', name: 'Writer' },
      { id: 'agent-2', name: 'Reviewer' },
    ];
    seed.items = [failureItem({ detail: 'agent-1, agent-2' })];
    seed.jobsByRun = { 'run-1': { ...jobRow('failed'), agentIds: ['agent-1', 'agent-2'] } };

    const html = renderInbox();

    expect(html).toContain('Writer, Reviewer');
    expect(html).not.toContain('agent-1');
    expect(html).not.toContain('agent-2');
  });

  it('uses a friendly label for an agent id with no roster entry', () => {
    seed.agents = [{ id: 'agent-1', name: 'Writer' }];
    seed.items = [failureItem({ detail: 'agent-1, agent-unknown' })];
    seed.jobsByRun = {
      'run-1': { ...jobRow('failed'), agentIds: ['agent-1', 'agent-unknown'] },
    };

    const html = renderInbox();

    expect(html).toContain('Writer, Unknown agent');
    expect(html).not.toContain('agent-unknown');
  });

  it('leaves message-level failure detail (free text) untouched', () => {
    seed.agents = [{ id: 'agent-1', name: 'Writer' }];
    seed.items = [failureItem({
      id: 'failure:msg-cancelled',
      title: 'Run cancelled',
      detail: 'Run cancelled by user.',
      runId: null,
    })];
    seed.jobsByRun = {};

    const html = renderInbox();

    expect(html).toContain('Run cancelled by user.');
    expect(html).not.toContain('Unknown agent');
  });
});
