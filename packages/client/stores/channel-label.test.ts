import { describe, expect, it } from 'vitest';
import { resolveChannelLabel } from './channel-label';
import type { Workspace } from '../types/crowd-os';

// Audit LOW-9: run-completion notification copy must name the channel, never
// leak its raw UUID. The helper is pure (no store/socket/clock) so it is the
// jsdom-free regression test for the notification body composition.
function workspace(channels: any[] = [], categories: any[] = []): Workspace {
  return {
    id: 'ws-1',
    name: 'WS',
    icon: '💼',
    channels,
    categories,
    createdAt: '2026-01-01T00:00:00.000Z',
  } as Workspace;
}

describe('resolveChannelLabel (audit LOW-9)', () => {
  it('names a top-level channel', () => {
    expect(resolveChannelLabel('ch-1', [workspace([{ id: 'ch-1', name: 'general' }])])).toBe('#general');
  });

  it('names a categorized channel', () => {
    expect(resolveChannelLabel('ch-2', [workspace([], [{ id: 'cat-1', channels: [{ id: 'ch-2', name: 'incidents' }] }])])).toBe('#incidents');
  });

  it('searches every workspace, not just the first', () => {
    const workspaces = [workspace([{ id: 'ch-1', name: 'general' }]), workspace([{ id: 'ch-2', name: 'ops' }])];
    expect(resolveChannelLabel('ch-2', workspaces)).toBe('#ops');
  });

  it('falls back to a friendly label (never the raw id) for an unknown channel', () => {
    expect(resolveChannelLabel('00000000-0000-4000-8000-000000000000', [workspace([{ id: 'ch-1', name: 'general' }])])).toBe('#unknown');
    expect(resolveChannelLabel('ch-1', [])).toBe('#unknown');
  });

  it('resolves archived channels, snapshot names, and custom fallback', () => {
    expect(resolveChannelLabel('ch-arch', [], [{ id: 'ch-arch', name: 'old-ops' } as any])).toBe('#old-ops');
    expect(resolveChannelLabel('ch-dead', [], [], 'legacy-room')).toBe('#legacy-room');
    expect(resolveChannelLabel('ch-dead', [], [], null, 'Deleted channel')).toBe('Deleted channel');
  });
});
