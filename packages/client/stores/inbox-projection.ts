// Inbox failures derive from the authoritative projected run model
// (`jobsByRun`), not from message `turnStatus`: the server never sets that
// field, so message-level failures are only the locally synthesized
// cancelled turns (audit HIGH-3). Only `failed` runs qualify here —
// `cancelled` is user-initiated, and `resumable`/`orphaned` runs are parked
// for the Jobs Retry path, not inbox failures. Pure by design (no store,
// socket, or clock access) so tests run without jsdom.
import type { inboxItem, jobRow } from './crowd-os-store';

export function jobFailureItems(jobsByRun: Record<string, jobRow>): inboxItem[] {
  return Object.values(jobsByRun)
    .filter((job) => job.status.toLowerCase() === 'failed')
    .sort((a, b) => {
      if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
      return a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0;
    })
    .map((job) => ({
      id: 'failure:run:' + job.runId,
      kind: 'failure' as const,
      title: 'Run failed',
      detail: job.agentIds.length > 0 ? job.agentIds.join(', ') : null,
      channelId: job.channelId,
      runId: job.runId,
      approvalId: null,
    }));
}
