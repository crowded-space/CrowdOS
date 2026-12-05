// Pure helper for user-facing channel labels (audit LOW-9). Run-completion
// notifications must name the channel, never leak its raw UUID. Mirrors the
// top-level + categorized channel traversal of the inbox mention projector in
// crowdOsStore.ts, but has no store/socket/clock access so it is unit-testable
// without jsdom.
import type { Workspace } from '../types/crowd-os';

export function resolveChannelLabel(channelId: string, workspaces: Workspace[]): string {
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
  // Unknown/stale/deleted channel: stay honest and friendly, never render a
  // raw UUID in user-facing copy (the click deep-link still uses the real id).
  return '#unknown';
}
