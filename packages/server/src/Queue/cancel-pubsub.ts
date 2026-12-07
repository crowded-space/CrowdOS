import { createRedisConnection, getQueueMode, getRedisConnection } from "./connection.js";

export const RUN_CANCEL_CHANNEL_PREFIX = "crowdos:cancel:";

export function cancelChannelForRun(runId: string): string {
  return `${RUN_CANCEL_CHANNEL_PREFIX}${runId}`;
}

export interface redisPublisherLike {
  publish: (channel: string, message: string) => Promise<unknown>;
}

export interface redisSubscriberLike {
  subscribe: (channel: string) => Promise<unknown>;
  unsubscribe?: (channel: string) => Promise<unknown>;
  on: (event: string, listener: (...args: any[]) => void) => unknown;
  off?: (event: string, listener: (...args: any[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: any[]) => void) => unknown;
  quit?: () => Promise<unknown>;
  disconnect?: () => void;
}

/**
 * Publish a cross-process cancellation signal for an in-flight BullMQ run.
 * No-op in inline mode (local-first invariant §5.12: zero Redis required).
 */
export async function publishRunCancel(
  runId: string,
  reason = "Run cancelled by user.",
  publisherOverride?: redisPublisherLike | null,
): Promise<boolean> {
  if (!runId || !runId.trim()) return false;
  if (!publisherOverride && getQueueMode() !== "bullmq") return false;

  const publisher = publisherOverride ?? (getRedisConnection() as unknown as redisPublisherLike | null);
  if (!publisher) return false;

  const channel = cancelChannelForRun(runId.trim());
  try {
    await publisher.publish(
      channel,
      JSON.stringify({ runId: runId.trim(), reason, ts: Date.now() }),
    );
    return true;
  } catch (err) {
    console.warn(`[queue:cancel] publish failed for ${runId}:`, err instanceof Error ? err.message : String(err));
    return false;
  }
}

/**
 * Subscribe a BullMQ worker job to `crowdos:cancel:<runId>` and invoke `onCancel`
 * when an API process cancels the run. Always returns an idempotent unsubscribe handle.
 */
export async function subscribeRunCancel(
  runId: string,
  onCancel: (reason: string) => void,
  subscriberFactory?: () => redisSubscriberLike | null,
): Promise<() => Promise<void>> {
  const noop = async () => {};
  if (!runId || !runId.trim()) return noop;
  if (!subscriberFactory && getQueueMode() !== "bullmq") return noop;

  const sub = subscriberFactory
    ? subscriberFactory()
    : (createRedisConnection() as unknown as redisSubscriberLike | null);
  if (!sub) return noop;

  const channel = cancelChannelForRun(runId.trim());
  let closed = false;

  const handleMessage = (incomingChannel: string, rawMessage: string) => {
    if (closed || incomingChannel !== channel) return;
    let reason = `Run ${runId} cancelled by user.`;
    try {
      const parsed = JSON.parse(rawMessage) as { reason?: unknown };
      if (typeof parsed?.reason === "string" && parsed.reason.trim()) {
        reason = parsed.reason.trim();
      }
    } catch {
      if (typeof rawMessage === "string" && rawMessage.trim()) {
        reason = rawMessage.trim();
      }
    }
    try {
      onCancel(reason);
    } catch {
      // Never throw inside Redis pub/sub listener
    }
  };

  sub.on("message", handleMessage);

  try {
    await sub.subscribe(channel);
  } catch (err) {
    console.warn(`[queue:cancel] subscribe failed for ${runId}:`, err instanceof Error ? err.message : String(err));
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
      await sub.unsubscribe?.(channel);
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
