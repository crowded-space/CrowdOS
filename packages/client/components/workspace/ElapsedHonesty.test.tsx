import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';

// Audit LOW-8 (2026-11-18): an unknown/unparsable run start must never render
// a fabricated "0s". These are SSR (node env) renders of the real components;
// the store-backed components are bound to a plain seeded store module so the
// component under test and its wiring are unchanged (same pattern as
// JobsView.test.tsx).
const FIXED_NOW = new Date('2026-06-01T12:00:00.000Z');
const START_5S_AGO = new Date(FIXED_NOW.getTime() - 5000).toISOString();

const seed = vi.hoisted(() => ({
  jobsByRun: {} as Record<string, any>,
  artifactsByRun: {} as Record<string, any>,
  stopRun: vi.fn(),
  cancellingByAgent: {} as Record<string, unknown>,
  setRightPanelView: vi.fn(),
}));
vi.mock('../../stores/crowd-os-store', () => ({
  useCrowdOSStore: (selector: (s: typeof seed) => unknown) => selector(seed),
}));

import { RunHeader } from './RunHeader';
import { RunCard } from './RunCard';
import StatusStrip from './StatusStrip';
import { AgentRow } from './AgentRow';

function baseJob(patch: Record<string, unknown>) {
  return {
    runId: 'run-1', channelId: 'ch-1', agentIds: ['a1'], runtime: 'agentic',
    status: 'running', step: '1/2', tokens: 10, cost: null,
    firstSeenAt: START_5S_AGO, updatedAt: FIXED_NOW.toISOString(),
    elapsedMs: null, ...patch,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(FIXED_NOW);
  seed.jobsByRun = {};
  seed.artifactsByRun = {};
  seed.cancellingByAgent = {};
});
afterEach(() => {
  vi.useRealTimers();
});

describe('RunHeader elapsed honesty (LOW-8)', () => {
  it('renders a dash, not "0s", when firstSeenAt is unparsable and the static elapsed is 0', () => {
    seed.jobsByRun = { 'run-1': baseJob({ firstSeenAt: 'not-a-date', elapsedMs: 0 }) };
    const html = renderToString(<RunHeader runId="run-1" />);
    expect(html).not.toContain('0s');
    expect(html).toContain('\u2014');
  });

  it('ticks a real value from a valid firstSeenAt', () => {
    seed.jobsByRun = { 'run-1': baseJob({ firstSeenAt: START_5S_AGO, elapsedMs: 0 }) };
    expect(renderToString(<RunHeader runId="run-1" />)).toContain('5s');
  });
});

describe('StatusStrip elapsed honesty (LOW-8)', () => {
  it('hides the elapsed segment when runStartedAt is unparsable and elapsedMs is 0', () => {
    const html = renderToString(
      <StatusStrip runtime="agentic" pinned={false} mount={null} elapsedMs={0} runStartedAt="not-a-date" />,
    );
    expect(html).not.toContain('Elapsed 0s');
    expect(html).not.toContain('aria-label="Elapsed');
  });

  it('ticks a real value from a valid runStartedAt', () => {
    const html = renderToString(
      <StatusStrip runtime="agentic" pinned={false} mount={null} elapsedMs={0} runStartedAt={START_5S_AGO} />,
    );
    expect(html).toContain('Elapsed 5s');
  });
});

describe('AgentRow elapsed honesty (LOW-8)', () => {
  it('renders a dash, not "0s", when liveSince is unparsable and the static elapsed is 0', () => {
    const html = renderToString(
      <AgentRow id="a1" name="A" species="s" status="online" level={0} onOpen={() => {}}
        runId="run-1" elapsedMs={0} liveSince="not-a-date" live={true} />,
    );
    expect(html).not.toContain('Run time 0s');
    expect(html).toContain('Run time \u2014');
  });

  it('ticks a real value from a valid liveSince', () => {
    const html = renderToString(
      <AgentRow id="a1" name="A" species="s" status="online" level={0} onOpen={() => {}}
        runId="run-1" elapsedMs={0} liveSince={START_5S_AGO} live={true} />,
    );
    expect(html).toContain('Run time 5s');
  });

  it('keeps an honest static elapsed for a non-ticking row with a valid start', () => {
    const html = renderToString(
      <AgentRow id="a1" name="A" species="s" status="offline" level={0} onOpen={() => {}}
        runId="run-1" elapsedMs={7000} liveSince={START_5S_AGO} live={false} />,
    );
    expect(html).toContain('Run time 7s');
  });
});

describe('RunCard elapsed honesty (LOW-8)', () => {
  it('renders a dash instead of "0s" when elapsedMs is 0 on a non-live run', () => {
    seed.jobsByRun = { 'run-1': baseJob({ status: 'resumable', elapsedMs: 0 }) };
    // RunCard collapsed by default; expand is client state, so verify the
    // non-live zero-elapsed guard doesn't leak 0s anywhere in initial render.
    const html = renderToString(<RunCard runId="run-1" />);
    expect(html).not.toContain('0s');
  });
});
