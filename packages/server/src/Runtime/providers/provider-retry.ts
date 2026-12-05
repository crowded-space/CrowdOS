import {
  ProviderAbortError,
  ProviderHttpError,
  ProviderTimeoutError,
  isProviderError,
} from './provider-errors.js';

export interface ProviderRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitter?: boolean;
  signal?: AbortSignal;
  label?: string;
}

export function isPreStreamRetryableError(err: unknown): boolean {
  if (err instanceof ProviderAbortError) return false;
  if (err instanceof ProviderTimeoutError) return true;
  if (err instanceof ProviderHttpError) return err.retryable;
  if (isProviderError(err)) return false;
  const shape = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return /network error|fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN/i.test(shape);
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new ProviderAbortError('Provider retry aborted by caller signal.'));
  }
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer);
      reject(new ProviderAbortError('Provider retry aborted by caller signal.'));
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
  });
}

export async function callWithProviderRetry<T>(
  attempt: (markStreamStarted: () => void) => Promise<T>,
  opts: ProviderRetryOptions = {},
): Promise<T> {
  const maxRetries = opts.maxRetries ?? 2;
  const baseDelayMs = opts.baseDelayMs ?? 1000;
  const maxDelayMs = opts.maxDelayMs ?? 30_000;
  const jitter = opts.jitter ?? false;
  const label = opts.label ?? 'ProviderRetry';

  let streamStarted = false;

  for (let retry = 0; ; retry++) {
    if (opts.signal?.aborted) {
      throw new ProviderAbortError('Provider call aborted by caller signal.');
    }
    try {
      return await attempt(() => {
        streamStarted = true;
      });
    } catch (err) {
      if (streamStarted || opts.signal?.aborted || !isPreStreamRetryableError(err) || retry >= maxRetries) {
        throw err;
      }
      const rawDelay =
        err instanceof ProviderHttpError && err.retryAfterMs !== undefined
          ? Math.min(maxDelayMs, err.retryAfterMs)
          : Math.min(maxDelayMs, baseDelayMs * 2 ** retry);
      const delayMs = jitter ? Math.round(rawDelay * (0.75 + 0.5 * Math.random())) : rawDelay;
      console.warn(
        `[${label}] Pre-stream provider failure (${retry + 1}/${maxRetries}), retrying in ${delayMs}ms:`,
        err instanceof Error ? err.message : err,
      );
      await sleepWithSignal(delayMs, opts.signal);
    }
  }
}
