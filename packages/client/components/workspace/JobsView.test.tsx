import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';

// JobsView reads the store through useCrowdOSStore(useShallow(...)). Under
// SSR (renderToString) zustand v5 serves getInitialState() as the server
// snapshot, so a setState-seeded real store would render empty; the test
// therefore binds the component to a plain seeded store module — the
// component under test and its wiring are unchanged.
const seed = vi.hoisted(() => ({
  jobsByRun: {
    'run-1': {
      runId: 'run-1',
      channelId: 'ch-1',
      agentIds: ['agent-1'],
      runtime: 'agentic',
      step: '2/5',
      elapsedMs: 65000,
      tokens: 1234,
      cost: 0.002,
      status: 'resumable',
      firstSeenAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:01:05.000Z',
    },
  } as Record<string, any>,
  agents: [{ id: 'agent-1', name: 'Ridder' }],
  workspaces: [{
    id: 'ws-1',
    name: 'WS',
    icon: '💼',
    categories: [],
    channels: [{ id: 'ch-1', name: 'general' }],
    createdAt: '2026-01-01T00:00:00.000Z',
  }],
  archivedChannels: [] as any[],
  activeWorkspaceId: 'ws-1' as string | null,
  activeChannelId: 'ch-1',
  cancellingByAgent: {} as Record<string, unknown>,
  stopRun: vi.fn(),
  retryRun: vi.fn(() => Promise.resolve()),
  fetchArtifacts: vi.fn(),
  setActiveChannel: vi.fn(),
}));

const defaultJobsByRun = seed.jobsByRun;
const defaultCancellingByAgent = seed.cancellingByAgent;
const defaultAgents = seed.agents;

vi.mock('../../stores/crowd-os-store', () => ({
  useCrowdOSStore: (selector: (s: typeof seed) => unknown) => selector(seed),
}));

import JobsView from './JobsView';

// UI audit §2.11 (major #10): the jobs panel was a 9-column table with
// min-w-[560px] inside a 260px panel — unreadable by default with raw
// UUID fallbacks — plus a literal "resumable · resumable" status badge
// duplication and a "No Pause: the server exposes no pause endpoint…"
// dev-speak footer. The fix renders stacked job cards (same fields, same
// actions) at panel width, shows the status once, and rewords the footer
// in user language.

beforeEach(() => {
  // Restore the module-seeded defaults so job/cancelling overrides in one
  // test never leak into the next (the hoisted seed is shared).
  seed.jobsByRun = defaultJobsByRun;
  seed.cancellingByAgent = defaultCancellingByAgent;
  seed.agents = defaultAgents;
  seed.archivedChannels = [];
  seed.activeWorkspaceId = 'ws-1';
  seed.stopRun.mockClear();
  seed.retryRun.mockClear();
  seed.fetchArtifacts.mockClear();
  seed.setActiveChannel.mockClear();
});

function renderJobs(): string {
  // React SSR separates adjacent text interpolations with <!-- --> comment
  // markers (e.g. "Step <!-- -->2/5"); strip them so substring assertions
  // see the rendered text the user reads.
  return renderToString(<JobsView />).replace(/<!-- -->/g, '');
}

function buttonTag(html: string, ariaLabel: string): string {
  return html.match(new RegExp('<button[^>]*aria-label="' + ariaLabel + '"[^>]*>'))?.[0] ?? '';
}

describe('JobsView readability (UI audit §2.11)', () => {
  it('renders stacked job cards instead of a min-width table', () => {
    const html = renderJobs();
    expect(html).toContain('<li');
    expect(html).not.toContain('<table');
    expect(html).not.toContain('min-w-[560px]');
  });

  it('shows the resumable status exactly once (no duplicated suffix)', () => {
    const html = renderJobs();
    expect(html).not.toContain('resumable · resumable');
    expect(html).toMatch(/>resumable<\/span>/);
  });

  it('rewords the run-action footer in user language (no dev-speak)', () => {
    const html = renderJobs();
    expect(html).not.toContain('No Pause');
    expect(html).toContain('Stop and Retry are the only run actions');
    expect(html).toContain('pause is not supported');
  });

  it('keeps every field and action the table used to carry', () => {
    const html = renderJobs();
    expect(html).toContain('#general');
    expect(html).toContain('Ridder');
    expect(html).toContain('agentic');
    expect(html).toContain('Step 2/5');
    expect(html).toContain('1m 5s');
    expect(html).toContain('1,234 tok');
    expect(html).toContain('$0.0020');
    for (const label of ['Stop run run-1', 'Retry run run-1', 'Jump to channel for run run-1', 'Open diffs for run run-1', 'Open logs for run run-1']) {
      expect(html).toContain(label);
    }
  });
});

// 2026-11-18 audit MEDIUM-4 / LOW-11: created/queued runs wait in the queue,
// not in the in-process registry that socket user:cancel aborts (see
// run-stoppability.ts), so JobsView must disable Stop honestly instead of
// offering a dead control; and channel-wide "Stopping..." feedback must not
// freeze a single-agent row because a SIBLING agent is cancelling.
describe('JobsView stop affordances (audit MEDIUM-4 / LOW-11)', () => {
  it('keeps Stop disabled for a queued run and explains the wait', () => {
    seed.jobsByRun = {
      'run-2': {
        runId: 'run-2',
        channelId: 'ch-1',
        agentIds: ['agent-1'],
        runtime: 'agentic',
        step: null,
        elapsedMs: null,
        tokens: null,
        cost: null,
        status: 'queued',
        firstSeenAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:05.000Z',
      },
    };
    const html = renderJobs();
    const stop = buttonTag(html, 'Stop run run-2');
    expect(stop).toContain('disabled=""');
    expect(stop).toContain('title="Waiting for a worker \u2014 Stop becomes available once the run starts."');
    // Not resumable: the resume route only accepts parked runs.
    expect(buttonTag(html, 'Retry run run-2')).toContain('disabled=""');
  });

  it('does not leak Stopping feedback from another agent onto a single-agent row', () => {
    seed.jobsByRun = {
      'run-3': {
        runId: 'run-3',
        channelId: 'ch-1',
        agentIds: ['agent-1'],
        runtime: 'agentic',
        step: '1/3',
        elapsedMs: 12000,
        tokens: 10,
        cost: 0.0001,
        status: 'running',
        firstSeenAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:12.000Z',
      },
    };
    seed.cancellingByAgent = { 'ch-1:agent-2': true };
    const html = renderJobs();
    expect(html).not.toContain('Stopping...');
    const stop = buttonTag(html, 'Stop run run-3');
    expect(stop).not.toContain('disabled=""');
    expect(stop).toContain('title="Stop this run"');
  });

  it('keeps the channel-wide fallback for a multi-agent row', () => {
    seed.jobsByRun = {
      'run-4': {
        runId: 'run-4',
        channelId: 'ch-1',
        agentIds: ['agent-1', 'agent-2'],
        runtime: 'swarm',
        step: '1/3',
        elapsedMs: 12000,
        tokens: 10,
        cost: 0.0001,
        status: 'running',
        firstSeenAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:12.000Z',
      },
    };
    seed.cancellingByAgent = { 'ch-1:agent-2': true };
    const html = renderJobs();
    expect(html).toContain('Stopping...');
    expect(buttonTag(html, 'Stop run run-4')).toContain('disabled=""');
  });
});

// 2026-11-18 audit LOW-12: a job can outlive the agent that ran it. The agent
// label must fall back to friendly copy, never the raw UUID.
describe('JobsView agent labels (audit LOW-12)', () => {
  it('renders "Unknown agent" instead of a raw id when no roster entry matches', () => {
    const unknownId = '00000000-0000-4000-8000-000000000000';
    seed.jobsByRun = {
      'run-5': {
        runId: 'run-5',
        channelId: 'ch-1',
        agentIds: [unknownId],
        runtime: 'agentic',
        step: null,
        elapsedMs: null,
        tokens: null,
        cost: null,
        status: 'completed',
        firstSeenAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:05.000Z',
      },
    };

    const html = renderJobs();

    expect(html).toContain('Unknown agent');
    expect(html).not.toContain(unknownId);
  });
});

describe('JobsView badge typography, friendly channel labels, elapsed honesty, and workspace isolation', () => {
  it('renders a compact mono status badge and never leaks raw channel UUIDs', () => {
    const deadChannelId = '1e48c2a7-cdad-444b-9aa3-b267b5359f94';
    seed.jobsByRun = {
      'run-uuid': {
        runId: 'run-uuid',
        channelId: deadChannelId,
        agentIds: ['agent-1'],
        runtime: 'agentic',
        step: null,
        elapsedMs: 0,
        tokens: null,
        cost: null,
        status: 'resumable',
        firstSeenAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    };
    const html = renderJobs();
    expect(html).toContain('text-[10px] font-mono');
    expect(html).toContain('Deleted channel');
    const visibleText = html.replace(/<[^>]+>/g, ' ');
    expect(visibleText).not.toContain(deadChannelId);
    expect(html).not.toContain(`title="${deadChannelId}"`);
    expect(html).toContain('>Deleted channel</option>');
    expect(html).not.toContain('>0s<');
    expect(buttonTag(html, 'Jump to channel for run run-uuid')).toContain('disabled=""');
  });

  it('resolves archived channels and hides foreign-workspace jobs', () => {
    seed.archivedChannels = [{ id: 'ch-arch', name: 'archived-ops' }];
    seed.jobsByRun = {
      'run-arch': {
        runId: 'run-arch',
        channelId: 'ch-arch',
        agentIds: ['agent-1'],
        workspaceId: 'ws-1',
        runtime: 'agentic',
        status: 'completed',
        firstSeenAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:01:00.000Z',
      },
      'run-foreign': {
        runId: 'run-foreign',
        channelId: 'ch-other',
        agentIds: ['agent-other'],
        workspaceId: 'ws-other',
        runtime: 'agentic',
        status: 'resumable',
        firstSeenAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:02:00.000Z',
      },
    };
    const html = renderJobs();
    expect(html).toContain('#archived-ops');
    expect(html).not.toContain('run-foreign');
  });
});
