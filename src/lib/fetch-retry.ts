// HTTP fetch with retry on transient upstream failures (429 + 5xx) and
// transient network errors (connection reset / timeout / abort by the socket).
// Honors Retry-After when present; otherwise uses jittered exponential backoff.
// Respects the caller's AbortSignal so the retry loop is interrupted by the
// route's timeout and client-close handlers.

const DEFAULT_MAX_ATTEMPTS = 3;
const MAX_BACKOFF_MS = 8_000;
// Backoff before retry #1 then #2, per the documented policy. Beyond the
// sequence we grow geometrically (×2) and cap — only reached if maxAttempts
// is raised above the default 3.
const BACKOFF_SCHEDULE_MS = [500, 1_500];

// Node/undici socket-level errors that are safe to retry: the request never
// got a complete response, so re-sending creates no duplicate server-side
// RESOURCE — chat completions persist nothing upstream unless `store` is set.
// This is NOT cost-free, though: if the provider already processed the request
// before the socket dropped, a retry (or cross-provider fallback) can bill a
// second time. That duplicate-billing window is an accepted tradeoff for the
// reliability this layer buys. Distinct from an AbortError (caller cancelled).
const RETRYABLE_NETWORK_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "ECONNABORTED"]);

function isRetryableStatus(status: number): boolean {
  // 429: rate-limited. 5xx (except 501): transient upstream failures.
  // 501 Not Implemented is a permanent error; retrying won't help.
  return status === 429 || (status >= 500 && status !== 501);
}

function isRetryableNetworkError(err: unknown): boolean {
  // undici surfaces connection failures as `TypeError: fetch failed` with the
  // underlying socket error on `.cause`. Some errors carry `.code` directly.
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string" && RETRYABLE_NETWORK_CODES.has(code)) return true;
  const cause = (err as { cause?: unknown }).cause;
  if (typeof cause === "object" && cause !== null) {
    const causeCode = (cause as { code?: unknown }).code;
    if (typeof causeCode === "string" && RETRYABLE_NETWORK_CODES.has(causeCode)) return true;
  }
  return false;
}

function defaultBackoff(attempt: number): number {
  // attempt is 1-indexed (the attempt that just failed). Wait before the next:
  // #1 → 500ms, #2 → 1500ms, then ×2 growth capped at MAX_BACKOFF_MS.
  const last = BACKOFF_SCHEDULE_MS[BACKOFF_SCHEDULE_MS.length - 1];
  const base =
    attempt <= BACKOFF_SCHEDULE_MS.length
      ? BACKOFF_SCHEDULE_MS[attempt - 1]
      : Math.min(last * 2 ** (attempt - BACKOFF_SCHEDULE_MS.length), MAX_BACKOFF_MS);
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

// One element per retry that fired. Emitted via onRetry before the backoff
// sleep so the caller can collect retry history without altering control flow.
export interface RetryEvent {
  // 1-indexed: the attempt number that FAILED and triggered this retry.
  attempt: number;
  // HTTP status code of the failed response. Absent when the failure was a
  // network-level error (ECONNRESET, ETIMEDOUT, …) with no HTTP response.
  status?: number;
  // Actual backoff delay (base + jitter) applied before the next attempt, ms.
  delayMs: number;
}

export interface FetchWithRetryOptions {
  maxAttempts?: number;
  // Called synchronously before each retry backoff sleep. Use it to observe
  // retry events without changing the return type (fetchWithRetry always
  // resolves to the terminal Response or throws on the final failure).
  onRetry?: (event: RetryEvent) => void;
}

export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: FetchWithRetryOptions = {},
): Promise<Response> {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const { onRetry } = options;
  const signal = init.signal as AbortSignal | undefined;

  let attempt = 0;
  // Loop is bounded by maxAttempts; the early-return on success/non-retryable
  // covers the common case in one iteration.
  // eslint-disable-next-line no-constant-condition
  while (true) {
    attempt++;

    let response: Response;
    try {
      response = await fetch(url, init);
    } catch (err) {
      // An abort (caller's timeout or client disconnect) is terminal — never
      // retried; propagate so the route can classify it (504/499).
      if (signal?.aborted) throw err;
      // Transient socket failures are retried like 5xx; anything else (DNS,
      // ECONNREFUSED, TLS, bad input) is permanent for this URL — rethrow.
      if (!isRetryableNetworkError(err) || attempt >= maxAttempts) throw err;
      const delayMs = defaultBackoff(attempt);
      onRetry?.({ attempt, delayMs });
      if (signal) await sleepRespectingAbort(delayMs, signal);
      else await new Promise<void>((r) => setTimeout(r, delayMs));
      continue;
    }

    if (!isRetryableStatus(response.status) || attempt >= maxAttempts) {
      return response;
    }

    // Free the connection before backing off — we're discarding this response.
    await response.body?.cancel().catch(() => {});

    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    const delayMs = retryAfterMs ?? defaultBackoff(attempt);
    onRetry?.({ attempt, status: response.status, delayMs });

    if (signal) {
      await sleepRespectingAbort(delayMs, signal);
    } else {
      await new Promise<void>((r) => setTimeout(r, delayMs));
    }
  }
}
