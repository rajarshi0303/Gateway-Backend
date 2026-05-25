// HTTP fetch with retry on transient upstream failures (429 + 5xx).
// Honors Retry-After when present; otherwise uses jittered exponential backoff.
// Respects the caller's AbortSignal so the retry loop is interrupted by the
// route's timeout and client-close handlers.

const DEFAULT_MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 8_000;

function isRetryableStatus(status: number): boolean {
  // 429: rate-limited. 5xx (except 501): transient upstream failures.
  // 501 Not Implemented is a permanent error; retrying won't help.
  return status === 429 || (status >= 500 && status !== 501);
}

function defaultBackoff(attempt: number): number {
  // attempt is 1-indexed. Backoff: 500ms, 1s, 2s, 4s, 8s (capped).
  const base = Math.min(BASE_BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);
  // 0–30% jitter to avoid thundering herd on retry waves.
  return base + Math.random() * 0.3 * base;
}

function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  // RFC 7231: Retry-After is either delta-seconds or HTTP-date.
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

function sleepRespectingAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(
      new DOMException("Aborted during retry backoff", "AbortError"),
    );
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted during retry backoff", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface FetchWithRetryOptions {
  maxAttempts?: number;
}

export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: FetchWithRetryOptions = {},
): Promise<Response> {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const signal = init.signal as AbortSignal | undefined;

  let attempt = 0;
  // Loop is bounded by maxAttempts; the early-return on success/non-retryable
  // covers the common case in one iteration.
  // eslint-disable-next-line no-constant-condition
  while (true) {
    attempt++;
    const response = await fetch(url, init);

    if (!isRetryableStatus(response.status) || attempt >= maxAttempts) {
      return response;
    }

    // Free the connection before backing off — we're discarding this response.
    await response.body?.cancel().catch(() => {});

    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    const delayMs = retryAfterMs ?? defaultBackoff(attempt);

    if (signal) {
      await sleepRespectingAbort(delayMs, signal);
    } else {
      await new Promise<void>((r) => setTimeout(r, delayMs));
    }
  }
}
