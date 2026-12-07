import { createRedisConnection, getQueueMode, getRedisConnection } from "./connection.js";
import type { redisPublisherLike, redisSubscriberLike } from "./cancel-pubsub.js";

export const WORKER_BROKER_EVENTS_CHANNEL = "crowdos:worker:events";
const MAX_FORWARDED_EVENT_BYTES = 256 * 1024;

export interface forwardedWorkerEvent {
  type: string;
  channelId?: string;
  payload: unknown;
}

/**
 * Forward a worker-process EventBroker event to the API process over Redis pub/sub
 * so live sockets and the single-writer §29 local event log receive worker turns
 * without multi-process file-mutex contention. No-op in inline mode (zero Redis).
 */
export async function publishWorkerBrokerEvent(
  event: forwardedWorkerEvent,
  publisherOverride?: redisPublisherLike | null,
): Promise<boolean> {
  if (!event || typeof event.type !== "string" || !event.type.trim()) return false;
  if (!publisherOverride && getQueueMode() !== "bullmq") return false;

  const publisher = publisherOverride ?? (getRedisConnection() as unknown as redisPublisherLike | null);
  if (!publisher) return false;

  let serialized: string;
  try {
    serialized = JSON.stringify({
      type: event.type,
      ...(typeof event.channelId === "string" && event.channelId ? { channelId: event.channelId } : {}),
      payload: event.payload,
    });
  } catch {
    return false;
  }

  if (Buffer.byteLength(serialized, "utf8") > MAX_FORWARDED_EVENT_BYTES) {
    console.warn(`[queue:events] dropped oversized worker event "${event.type}" (>256KB)`);
    return false;
  }

  try {
    await publisher.publish(WORKER_BROKER_EVENTS_CHANNEL, serialized);
    return true;
  } catch (err) {
    console.warn(`[queue:events] publish failed for "${event.type}":`, err instanceof Error ? err.message : String(err));
    return false;
  }
}

/**
 * Subscribe the API process to worker-forwarded broker events on Redis pub/sub.
 * Returns an idempotent unsubscribe handle. No-op in inline mode (zero Redis).
 */
export async function subscribeWorkerBrokerEvents(
  onEvent: (event: forwardedWorkerEvent) => void,
  subscriberFactory?: () => redisSubscriberLike | null,
): Promise<() => Promise<void>> {
  const noop = async () => {};
  if (!subscriberFactory && getQueueMode() !== "bullmq") return noop;

  const sub = subscriberFactory
    ? subscriberFactory()
    : (createRedisConnection() as unknown as redisSubscriberLike | null);
  if (!sub) return noop;

  let closed = false;
  const handleMessage = (incomingChannel: string, rawMessage: string) => {
    if (closed || incomingChannel !== WORKER_BROKER_EVENTS_CHANNEL) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawMessage);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const record = parsed as Record<string, unknown>;
    if (typeof record.type !== "string" || !record.type.trim()) return;
    try {
      onEvent({
        type: record.type,
        channelId: typeof record.channelId === "string" && record.channelId ? record.channelId : undefined,
        payload: record.payload,
      });
    } catch {
      // Never throw inside Redis pub/sub listener
    }
  };

  sub.on("message", handleMessage);

  try {
    await sub.subscribe(WORKER_BROKER_EVENTS_CHANNEL);
  } catch (err) {
    console.warn("[queue:events] subscribe failed:", err instanceof Error ? err.message : String(err));
    try {
      sub.off?.("message", handleMessage);
      sub.removeListener?.("message", handleMessage);
      if (!subscriberFactory) {
        await sub.quit?.().catch(() => sub.disconnect?.());
      }
    } catch {}
    return noop;
  }

  return async () => {
    if (closed) return;
    closed = true;
    try {
      sub.off?.("message", handleMessage);
      sub.removeListener?.("message", handleMessage);
    } catch {}
    try {
      await sub.unsubscribe?.(WORKER_BROKER_EVENTS_CHANNEL);
    } catch {}
    if (!subscriberFactory) {
      try {
        await sub.quit?.();
      } catch {
        try {
          sub.disconnect?.();
        } catch {}
      }
    }
  };
}
