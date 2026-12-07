// Ephemeral vs durable event classification (§29).
// message:stream and tool:output_delta are ephemeral; all other channel-scoped events are durable.

import type { BrokerEventType } from "../EventBroker/event-broker-gate.js";

/** High-frequency, replay-worthless keys. Never written to the event log. */
export const EPHEMERAL_EVENT_TYPES: ReadonlySet<string> = new Set<string>([
  "message:stream",
  "tool:output_delta",
]);

/** True when the event type is never persisted. */
export function isEphemeralEventType(type: string): boolean {
  return EPHEMERAL_EVENT_TYPES.has(type);
}

/** Resolve channelId from top-level event or payload; returns null if neither carries one. */
export function resolveEventChannelId(event: { channelId?: string; payload?: unknown }): string | null {
  const top = typeof event.channelId === "string" ? event.channelId.trim() : "";
  if (top) return top;
  const payloadChannelId = (event.payload as { channelId?: unknown } | null | undefined)?.channelId;
  if (typeof payloadChannelId === "string" && payloadChannelId.trim()) return payloadChannelId.trim();
  return null;
}

/** Owning workspace when the payload tags one (§30 scoping audit). */
export function resolveEventWorkspaceId(payload: unknown): string | null {
  const ws = (payload as { workspaceId?: unknown } | null | undefined)?.workspaceId;
  return typeof ws === "string" && ws.trim() ? ws.trim() : null;
}

/** Payload `agentId` when present — the client's optional `agentId` field. */
export function resolveEventAgentId(payload: unknown): string | null {
  const agentId = (payload as { agentId?: unknown } | null | undefined)?.agentId;
  return typeof agentId === "string" && agentId.trim() ? agentId.trim() : null;
}

/** Pure predicate: true when a broker event should be appended to the channel log. */
export function shouldLogEvent(event: {
  type: BrokerEventType;
  channelId?: string;
  payload?: unknown;
}): boolean {
  if (isEphemeralEventType(event.type)) return false;
  return resolveEventChannelId(event) !== null;
}
