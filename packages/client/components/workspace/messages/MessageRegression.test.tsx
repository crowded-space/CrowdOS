import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';

const storeSpy = vi.hoisted(() => {
  const defaultState = {
    openAgentProfileModal: vi.fn(),
    setRightPanelView: vi.fn(),
    activeChannelId: 'ch-1',
    cancellingByAgent: {} as Record<string, boolean>,
    cancelRun: vi.fn(),
    regenerate: vi.fn(),
    retryRun: vi.fn(),
    agents: [] as Array<{ id: string; name: string }>,
  };
  return vi.fn((selector?: (s: typeof defaultState) => unknown) =>
    typeof selector === 'function' ? selector(defaultState) : defaultState,
  );
});

vi.mock('@/stores/crowd-os-store', () => ({
  useCrowdOSStore: storeSpy,
}));

import AgentMessage from './AgentMessage';
import DelegationMessage from './DelegationMessage';
import ToolExecutionMessage from './ToolExecutionMessage';
import ModeSelector from '../ModeSelector';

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

  it('ToolExecutionMessage renders live stdout/stderr tail while status is working', () => {
    const liveHtml = renderToString(
      <ToolExecutionMessage
        toolExecution={{
          callId: 'call-bash-1',
          name: 'execute_bash',
          input: '{"command":"npm test"}',
          output: 'PASS src/app.test.ts\nAll 4 tests passed',
          liveStream: 'stdout',
          status: 'working',
          durationMs: 0,
        }}
        timestamp="2026-06-01T12:00:00.000Z"
      />,
    );
    expect(liveHtml).toContain('LIVE');
    expect(liveHtml).toContain('PASS src/app.test.ts');
    expect(liveHtml).not.toContain('Executing in virtual sandbox container...');

    const stderrHtml = renderToString(
      <ToolExecutionMessage
        toolExecution={{
          callId: 'call-bash-2',
          name: 'execute_bash',
          input: '{"command":"npm test"}',
          output: 'warn: deprecated',
          liveStream: 'stderr',
          status: 'working',
          durationMs: 0,
        }}
        timestamp="2026-06-01T12:00:00.000Z"
      />,
    );
    expect(stderrHtml).toContain('LIVE stderr');
    expect(stderrHtml).toContain('warn: deprecated');
  });

  it('AgentMessage renders honest rolledBackFrom badge and streams monologue via StreamingMention', () => {
    const html = renderToString(
      <AgentMessage
        id="stream-agent-1"
        authorId="agent-1"
        authorName="Scout"
        content="Checking files..."
        timestamp="2026-06-01T12:00:00.000Z"
        metadata={{
          runtimeType: 'agentic',
          rolledBackFrom: 'research',
          monologue: 'Step 1: inspect files\n\nStep 2: summarize',
          streamTurnId: 'turn-stable-1',
        }}
      />,
    );
    expect(html).toContain('Rolled back from');
    expect(html).toContain('Research');
    expect(html).toContain('Agentic');
    expect(html).toContain('Step 1: inspect files');
    expect(html).toContain('stream-caret');
  });

  it('ModeSelector renders autoResolvedTo hint and honest rolledBackFrom pill (Invariant #9)', () => {
    const html = renderToString(
      <ModeSelector
        value="auto"
        onChange={() => {}}
        isPinned={false}
        onTogglePin={() => {}}
        autoResolvedTo="agentic"
        rolledBackFrom="swarm"
      />,
    );
    expect(html).toContain('data-rollback-pill="swarm"');
    expect(html).toContain('Rolled back:');
    expect(html).toContain('Swarm');
    expect(html).toContain('Agentic');
  });
});
