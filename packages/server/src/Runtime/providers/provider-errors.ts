export class ProviderError extends Error {
  readonly provider?: string;

  constructor(message: string, provider?: string, cause?: unknown) {
    super(message);
    this.name = 'ProviderError';
    this.provider = provider;
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

export type ProviderTimeoutPhase = 'connect' | 'idle';

export class ProviderTimeoutError extends ProviderError {
  readonly phase: ProviderTimeoutPhase;
  readonly timeoutMs: number;

  constructor(phase: ProviderTimeoutPhase, timeoutMs: number, provider?: string) {
    super(
      `[Provider${provider ? `:${provider}` : ''}] ${phase === 'connect' ? 'Connect' : 'Streaming idle'} timeout after ${timeoutMs}ms.`,
      provider,
    );
    this.name = 'ProviderTimeoutError';
    this.phase = phase;
    this.timeoutMs = timeoutMs;
  }
}

export class ProviderAbortError extends ProviderError {
  constructor(message = 'Provider call aborted by caller signal.', provider?: string, cause?: unknown) {
    super(message, provider, cause);
    this.name = 'ProviderAbortError';
  }
}

export function isProviderError(err: unknown): err is ProviderError {
  return err instanceof ProviderError;
}

export const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504, 529]);

const CONTEXT_LENGTH_RE =
  /context_length_exceeded|maximum context length|prompt is too long|exceeds the maximum number of tokens|input token count exceeds|request_too_large|payload too large|request entity too large|token limit exceeded/i;

export function parseRetryAfterMs(header: string | null | undefined, maxMs = 30_000): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    return Number.isFinite(ms) ? Math.max(0, Math.min(maxMs, ms)) : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.min(maxMs, dateMs - Date.now()));
  }
  return undefined;
}

export class ProviderHttpError extends ProviderError {
  readonly status: number;
  readonly retryAfterMs?: number;
  readonly retryable: boolean;
  readonly bodyPreview: string;

  constructor(
    adapterName: string,
    provider: string,
    status: number,
    bodyText: string,
    retryAfterMs?: number,
    retryable = RETRYABLE_HTTP_STATUSES.has(status),
  ) {
    const bodyPreview = bodyText.slice(0, 1000);
    super(`[${adapterName}] API error ${status}: ${bodyPreview}`, provider);
    this.name = 'ProviderHttpError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.retryable = retryable;
    this.bodyPreview = bodyPreview;
  }
}

export class ProviderContextLengthError extends ProviderHttpError {
  constructor(adapterName: string, provider: string, status: number, bodyText: string) {
    super(adapterName, provider, status, bodyText, undefined, false);
    this.name = 'ProviderContextLengthError';
  }
}

export function isContextLengthError(err: unknown): err is ProviderContextLengthError {
  return err instanceof ProviderContextLengthError;
}

export function createProviderHttpError(
  adapterName: string,
  provider: string,
  status: number,
  bodyText: string,
  retryAfterHeader?: string | null,
): ProviderHttpError {
  if (
    status === 413 ||
    ((status === 400 || status === 422) && CONTEXT_LENGTH_RE.test(bodyText))
  ) {
    return new ProviderContextLengthError(adapterName, provider, status, bodyText);
  }
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
  return new ProviderHttpError(adapterName, provider, status, bodyText, retryAfterMs);
}
