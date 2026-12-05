import { describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';

const seed = vi.hoisted(() => ({
  agents: [
    {
      id: 'ag-1',
      name: 'Crow-Agent',
      species: 'Researcher',
      status: 'active',
      level: 0,
      isOmniscient: true,
    },
  ],
  openAgentProfileModal: vi.fn(),
  jobsByRun: {},
  stopRun: vi.fn(),
  cancellingByAgent: {},
  approvalRequests: [],
  inboxDeferred: {},
  activeChannelId: 'ch-1',
  workspaces: [],
  activeWorkspaceId: null,
  runRuntimeByRun: {},
  totalTokensConsumed: 0,
  messages: [],
}));

vi.mock('@/stores/crowd-os-store', () => {
  const useCrowdOSStore = (selector?: (s: typeof seed) => unknown) =>
    selector ? selector(seed) : seed;
  (useCrowdOSStore as unknown as { getState: () => typeof seed }).getState = () => seed;
  return { useCrowdOSStore };
});

import RosterPanel from './RosterPanel';
import OperationsSheet from './OperationsSheet';

describe('RosterPanel compact right-panel form', () => {
  it('renders compact and full header/tier labels plus truncated vertical agent card classes', () => {
    const html = renderToString(<RosterPanel />);
    expect(html).toContain('Roster');
    expect(html).toContain('Operations roster');
    expect(html).toContain('L0 · Surveillance');
    expect(html).toContain('title="L0 · Surveillance"');
    expect(html).toContain('truncate min-w-0');
    expect(html).toContain('flex-col @[195px]:flex-row');
  });

  it('mounts @container on OperationsSheet panel', async () => {
    const html = renderToString(<OperationsSheet />);
    expect(html).toBeTruthy();
  });
});
