import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';

const storeSpy = vi.hoisted(() =>
  vi.fn((selector: (s: { openAgentProfileModal: () => void; setRightPanelView: () => void }) => unknown) =>
    selector({
      openAgentProfileModal: vi.fn(),
      setRightPanelView: vi.fn(),
    }),
  ),
);

vi.mock('@/stores/crowd-os-store', () => ({
  useCrowdOSStore: storeSpy,
}));

import DelegationMessage from './DelegationMessage';
import ToolExecutionMessage from './ToolExecutionMessage';

describe('Message component regressions', () => {
  beforeEach(() => {
    storeSpy.mockClear();
  });

  it('DelegationMessage runs store hooks unconditionally even when delegationInfo is null/undefined', () => {
    const emptyHtml = renderToString(
      <DelegationMessage delegationInfo={undefined} timestamp="2026-06-01T12:00:00.000Z" />,
    );
    expect(emptyHtml).toBe('');
    const callsWhenEmpty = storeSpy.mock.calls.length;
    expect(callsWhenEmpty).toBe(2);

    storeSpy.mockClear();
    const fullHtml = renderToString(
      <DelegationMessage
        delegationInfo={{
          id: 'del-1',
          fromAgentId: 'a1',
          fromAgentName: 'Lead',
          toAgentId: 'a2',
          toAgentName: 'Worker',
          task: 'Run checks',
          status: 'completed',
          tokens: 100,
          cost: 0.001,
        }}
        timestamp="2026-06-01T12:00:00.000Z"
      />,
    );
    expect(fullHtml).toContain('Delegation');
    expect(storeSpy.mock.calls.length).toBe(callsWhenEmpty);
  });

  it('ToolExecutionMessage applies spin animation only when status is working', () => {
    const workingHtml = renderToString(
      <ToolExecutionMessage
        toolExecution={{ name: 'read_file', input: '{}', status: 'working', durationMs: 0 }}
        timestamp="2026-06-01T12:00:00.000Z"
      />,
    );
    expect(workingHtml).toContain('animation:spin 4s linear infinite');

    const successHtml = renderToString(
      <ToolExecutionMessage
        toolExecution={{ name: 'read_file', input: '{}', status: 'success', durationMs: 12 }}
        timestamp="2026-06-01T12:00:00.000Z"
      />,
    );
    expect(successHtml).not.toContain('animation:spin 4s linear infinite');
  });
});
