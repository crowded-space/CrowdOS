// Pure helper for user-facing channel labels (audit LOW-9). Run-completion
// notifications must name the channel, never leak its raw UUID. Mirrors the
// top-level + categorized channel traversal of the inbox mention projector in
// crowdOsStore.ts, but has no store/socket/clock access so it is unit-testable
// without jsdom.
import type { Channel, Workspace } from '../types/crowd-os';

export function resolveChannelLabel(
  channelId: string,
  workspaces: Workspace[],
  archivedChannels?: Channel[],
  snapshotName?: string | null,
  fallback = '#unknown',
): string {
  for (const ws of workspaces) {
    for (const ch of ws.channels || []) {
      if (ch.id === channelId && ch.name) return '#' + ch.name;
    }
    for (const cat of ws.categories || []) {
      for (const ch of cat.channels || []) {
        if (ch.id === channelId && ch.name) return '#' + ch.name;
      }
    }
  }
  if (Array.isArray(archivedChannels)) {
    for (const ch of archivedChannels) {
      if (ch.id === channelId && ch.name) return '#' + ch.name;
    }
  }
  if (typeof snapshotName === 'string' && snapshotName.trim() !== '') {
    const clean = snapshotName.trim();
    return clean.startsWith('#') ? clean : '#' + clean;
  }
  // Unknown/stale/deleted channel: stay honest and friendly, never render a
  // raw UUID in user-facing copy (the click deep-link still uses the real id).
  return fallback;
}

export function hasKnownChannel(
  channelId: string,
  workspaces: Workspace[],
  archivedChannels?: Channel[],
): boolean {
  for (const ws of workspaces) {
    for (const ch of ws.channels || []) {
      if (ch.id === channelId) return true;
    }
    for (const cat of ws.categories || []) {
      for (const ch of cat.channels || []) {
        if (ch.id === channelId) return true;
      }
    }
  }
  if (Array.isArray(archivedChannels)) {
    for (const ch of archivedChannels) {
      if (ch.id === channelId) return true;
    }
  }
  return false;
}
