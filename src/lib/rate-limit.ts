// Provider rate-limit intelligence (awareness, NOT enforcement).
//
// The gateway already forwards rate-limit headers to clients, retries 429 with
// backoff, and fails over on 429. This module adds the missing *visibility*:
// it normalizes the provider-specific rate-limit headers into one uniform
// snapshot and classifies upstream/gateway failures into a stable vocabulary,
// so request_logs can be queried/aggregated for dashboards without parsing
// free-text error strings. It never enforces limits and never throws — the
// provider remains the source of truth.

import type { ProviderId } from "../providers/types";

// Normalized error classification stored on request_logs.error_type. Open
// vocabulary (no DB CHECK); this union is the single source of truth so a typo
// is a compile error rather than a silent bad row. Null/absent on success.
export type ErrorType =
  | "rate_limit" // 429 from a true RPM/TPM/ITPM/OTPM limit
  | "quota_exceeded" // 429 from billing/quota exhaustion (OpenAI insufficient_quota)
  | "token_limit" // 400/413 — prompt/context exceeds the model's context window
  | "upstream_error" // 5xx (except 501) from the provider
  | "upstream_client_error" // other 4xx from the provider (401/403/404/400…)
  | "timeout" // global or per-attempt upstream timeout
  | "client_disconnect" // caller aborted before completion
  | "network_error" // socket/DNS/TLS failure, no HTTP response
  | "invalid_request" // ProviderValidationError / unknown model
  | "configuration" // missing provider key, etc.
  | "circuit_open"; // provider skipped — circuit breaker open (marked unhealthy)

// One limiter's state, normalized across providers. Fields are omitted when the
// corresponding header is absent. `resetAt` is always an absolute ISO timestamp.
export interface RateLimitWindow {
  limit?: number;
  remaining?: number;
  resetAt?: string;
}

// Normalized rate-limit snapshot captured from an upstream response's headers.
// `requests`/`tokens` cover OpenAI; Anthropic adds `inputTokens`/`outputTokens`
// (and reports `tokens` as the most-restrictive combined limit). All sub-objects
// are optional — only present limiters are included.
export interface RateLimitSnapshot {
  requests?: RateLimitWindow;
  tokens?: RateLimitWindow;
  inputTokens?: RateLimitWindow;
  outputTokens?: RateLimitWindow;
  // Seconds to wait before retrying, from the `retry-after` header (429 only,
  // and only when the provider sends it).
  retryAfterSeconds?: number;
}

function toFiniteNumber(value: string | null): number | undefined {
  if (value === null) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

// OpenAI reset headers are Go-style duration strings: "1s", "6m0s", "1.5s",
// "500ms", "1h30m". Parse to seconds; return undefined on an unrecognized
// format so the caller leaves resetAt unset rather than storing garbage.
function parseDurationToSeconds(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  // A bare number (no unit) is treated as seconds.
  const bare = Number(trimmed);
  if (Number.isFinite(bare)) return bare;

  const re = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
  let total = 0;
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed)) !== null) {
    matched = true;
    const value = Number(m[1]);
    if (!Number.isFinite(value)) return undefined;
    switch (m[2]) {
      case "ms":
        total += value / 1000;
        break;
      case "s":
        total += value;
        break;
      case "m":
        total += value * 60;
        break;
      case "h":
        total += value * 3600;
        break;
    }
  }
  return matched ? total : undefined;
}

// Resolve a window from limit/remaining/reset headers. OpenAI resets are
// durations from "now"; Anthropic resets are already absolute RFC 3339. Returns
// undefined when none of the three headers are present (so we don't store an
// empty object). `nowMs` is injected for testability/consistency within a call.
function buildWindow(
  upstream: globalThis.Response,
  limitHeader: string,
  remainingHeader: string,
  resetHeader: string,
  resetKind: "duration" | "timestamp",
  nowMs: number,
): RateLimitWindow | undefined {
  const limit = toFiniteNumber(upstream.headers.get(limitHeader));
  const remaining = toFiniteNumber(upstream.headers.get(remainingHeader));
  const resetRaw = upstream.headers.get(resetHeader);

  let resetAt: string | undefined;
  if (resetRaw) {
    if (resetKind === "duration") {
      const seconds = parseDurationToSeconds(resetRaw);
      if (seconds !== undefined) resetAt = new Date(nowMs + seconds * 1000).toISOString();
    } else {
      // RFC 3339 — pass through if parseable, else leave unset.
      const ms = Date.parse(resetRaw);
      if (Number.isFinite(ms)) resetAt = new Date(ms).toISOString();
    }
  }

  if (limit === undefined && remaining === undefined && resetAt === undefined) {
    return undefined;
  }
  const window: RateLimitWindow = {};
  if (limit !== undefined) window.limit = limit;
  if (remaining !== undefined) window.remaining = remaining;
  if (resetAt !== undefined) window.resetAt = resetAt;
  return window;
}

// Extract a normalized rate-limit snapshot from an upstream response's headers.
// Returns null when no recognized rate-limit headers are present (most non-error
// responses still carry them, but some endpoints/providers don't). Never throws.
//
// `nowMs` defaults to the current time; injectable for deterministic tests.
export function extractRateLimitSnapshot(
  upstream: globalThis.Response,
  provider: ProviderId,
  nowMs: number = Date.now(),
): RateLimitSnapshot | null {
  const snapshot: RateLimitSnapshot = {};

  if (provider === "anthropic") {
    const requests = buildWindow(
      upstream,
      "anthropic-ratelimit-requests-limit",
      "anthropic-ratelimit-requests-remaining",
      "anthropic-ratelimit-requests-reset",
      "timestamp",
      nowMs,
    );
    const tokens = buildWindow(
      upstream,
      "anthropic-ratelimit-tokens-limit",
      "anthropic-ratelimit-tokens-remaining",
      "anthropic-ratelimit-tokens-reset",
      "timestamp",
      nowMs,
    );
    const inputTokens = buildWindow(
      upstream,
      "anthropic-ratelimit-input-tokens-limit",
      "anthropic-ratelimit-input-tokens-remaining",
      "anthropic-ratelimit-input-tokens-reset",
      "timestamp",
      nowMs,
    );
    const outputTokens = buildWindow(
      upstream,
      "anthropic-ratelimit-output-tokens-limit",
      "anthropic-ratelimit-output-tokens-remaining",
      "anthropic-ratelimit-output-tokens-reset",
      "timestamp",
      nowMs,
    );
    if (requests) snapshot.requests = requests;
    if (tokens) snapshot.tokens = tokens;
    if (inputTokens) snapshot.inputTokens = inputTokens;
    if (outputTokens) snapshot.outputTokens = outputTokens;
  } else {
    // OpenAI (and any other provider using the OpenAI header family).
    const requests = buildWindow(
      upstream,
      "x-ratelimit-limit-requests",
      "x-ratelimit-remaining-requests",
      "x-ratelimit-reset-requests",
      "duration",
      nowMs,
    );
    const tokens = buildWindow(
      upstream,
      "x-ratelimit-limit-tokens",
      "x-ratelimit-remaining-tokens",
      "x-ratelimit-reset-tokens",
      "duration",
      nowMs,
    );
    if (requests) snapshot.requests = requests;
    if (tokens) snapshot.tokens = tokens;
  }

  // retry-after is universal (seconds). Present mainly on 429s.
  const retryAfterSeconds = toFiniteNumber(upstream.headers.get("retry-after"));
  if (retryAfterSeconds !== undefined) snapshot.retryAfterSeconds = retryAfterSeconds;

  return Object.keys(snapshot).length > 0 ? snapshot : null;
}

// Flatten a snapshot into scalar log fields for the `[rate-limit]` trace line.
// Only the operationally useful numbers (the most-restrictive remaining/limit
// per family + retry-after) — never the full nested object (the logger takes
// scalars only). Returns {} for a null/empty snapshot so the caller can spread
// it unconditionally.
export function rateLimitLogFields(
  snapshot: RateLimitSnapshot | null,
): Record<string, number> {
  if (!snapshot) return {};
  const fields: Record<string, number> = {};
  if (snapshot.retryAfterSeconds !== undefined)
    fields.retryAfterSeconds = snapshot.retryAfterSeconds;
  if (snapshot.requests?.remaining !== undefined)
    fields.requestsRemaining = snapshot.requests.remaining;
  if (snapshot.requests?.limit !== undefined)
    fields.requestsLimit = snapshot.requests.limit;
  if (snapshot.tokens?.remaining !== undefined)
    fields.tokensRemaining = snapshot.tokens.remaining;
  if (snapshot.tokens?.limit !== undefined)
    fields.tokensLimit = snapshot.tokens.limit;
  return fields;
}

// Detect a context-window / prompt-too-long error from a provider's 400/413 body.
// Best-effort: matches OpenAI's `context_length_exceeded` code and the common
// free-text phrasings from OpenAI ("maximum context length") and Anthropic
// ("prompt is too long"). Returns false on non-JSON / unrecognized bodies so the
// caller falls back to the generic 4xx classification. Never throws.
function isContextLengthError(body: string): boolean {
  let code: unknown;
  let message: unknown;
  try {
    const parsed = JSON.parse(body) as {
      error?: { code?: unknown; type?: unknown; message?: unknown };
    };
    code = parsed?.error?.code;
    message = parsed?.error?.message;
    if (code === "context_length_exceeded") return true;
  } catch {
    // Non-JSON body — still allow a substring match against the raw text below.
  }
  const text = (typeof message === "string" ? message : body).toLowerCase();
  return (
    text.includes("context length") ||
    text.includes("context_length") ||
    text.includes("maximum context") ||
    text.includes("reduce the length") ||
    text.includes("prompt is too long") ||
    text.includes("too many tokens")
  );
}

// Classify an upstream HTTP error into the normalized vocabulary. The body is
// inspected only to split otherwise-ambiguous statuses: OpenAI's two distinct
// 429s (true rate limit vs `insufficient_quota` billing), and context-window
// overflows on 400/413 (`token_limit`) vs a generic client error. Anthropic
// acceleration / fast-mode 429s stay `rate_limit` for v1. Never throws — body
// parsing is best-effort.
export function classifyUpstreamError(status: number, body?: string): ErrorType {
  if (status === 429) {
    if (body) {
      try {
        const parsed = JSON.parse(body) as { error?: { code?: unknown; type?: unknown } };
        const code = parsed?.error?.code;
        const type = parsed?.error?.type;
        if (code === "insufficient_quota" || type === "insufficient_quota") {
          return "quota_exceeded";
        }
      } catch {
        // Non-JSON body — fall through to rate_limit.
      }
    }
    return "rate_limit";
  }
  // Context-window overflow surfaces as a 400 (OpenAI) or 413 (payload too large);
  // split it out from the generic client-error bucket so it clusters on its own.
  if ((status === 400 || status === 413) && body && isContextLengthError(body)) {
    return "token_limit";
  }
  if (status >= 500 && status !== 501) return "upstream_error";
  return "upstream_client_error";
}
