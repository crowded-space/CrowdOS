/**
 * Audit LOW-11 (2026-11-18): per-row "Stopping..." scoping for the operations
 * roster. `cancellingByAgent` is keyed `${channelId}:${agentId}`, with a
 * `${channelId}:*` wildcard for unknown/multi-agent cancellations. A per-agent
 * row claims "Stopping..." only for its OWN key (or the channel wildcard) — a
 * sibling agent cancelling in the same channel must never freeze this row or
 * disable its Stop. This is deliberately different from the channel-wide
 * header Stop in MainChatArea.tsx, which cancels the whole active channel via
 * `cancelRun(activeChannelId)` and so correctly reports channel-wide stopping.
 * Key presence is what matters here: the store writes `true` and deletes the
 * key to unset it.
 */
export function isAgentStopping(
  cancellingByAgent: Record<string, unknown>,
  channelId: string,
  agentId: string,
): boolean {
  const ownKey = `${channelId}:${agentId}`;
  const wildcardKey = `${channelId}:*`;
  return Object.prototype.hasOwnProperty.call(cancellingByAgent, ownKey)
    || Object.prototype.hasOwnProperty.call(cancellingByAgent, wildcardKey);
}
