import { describe, expect, it } from 'vitest';
import { isAgentStopping } from './roster-stoppability';

// Audit LOW-11 (2026-11-18): cancellingByAgent is keyed `${channelId}:${agentId}`
// with a `${channelId}:*` wildcard for unknown/multi-agent cancellations. A
// roster row must claim "Stopping..." only for its OWN agent (or the wildcard),
// never because a sibling agent in the same channel is cancelling. Key presence
// is what matters: the store writes `true` and deletes the key to unset it.

describe('isAgentStopping', () => {
  it('returns true for the agent own channel key', () => {
    expect(isAgentStopping({ 'ch-1:agent-1': true }, 'ch-1', 'agent-1')).toBe(true);
  });

  it('returns false when only a sibling agent in the same channel is cancelling', () => {
    expect(isAgentStopping({ 'ch-1:agent-2': true }, 'ch-1', 'agent-1')).toBe(false);
  });

  it('returns true for the channel wildcard (unknown/multi-agent cancellation)', () => {
    expect(isAgentStopping({ 'ch-1:*': true }, 'ch-1', 'agent-1')).toBe(true);
  });

  it('returns false for the same agent key in a different channel', () => {
    expect(isAgentStopping({ 'ch-2:agent-1': true }, 'ch-1', 'agent-1')).toBe(false);
  });

  it('returns false for an empty map', () => {
    expect(isAgentStopping({}, 'ch-1', 'agent-1')).toBe(false);
  });

  it('depends on key presence, not on the stored value', () => {
    expect(isAgentStopping({ 'ch-1:agent-1': false }, 'ch-1', 'agent-1')).toBe(true);
    expect(isAgentStopping({ 'ch-1:*': null }, 'ch-1', 'agent-1')).toBe(true);
    expect(isAgentStopping({ 'ch-1:agent-2': false }, 'ch-1', 'agent-1')).toBe(false);
  });
});
