import { Request, Response } from "express";
import { PASSTHROUGH_OPENAI_HEADERS } from "../providers/openai.adapter";
import type { OpenAIShapedRequest } from "../providers/types";
import type { Violation } from "../guardrails/types";

// Whole-request (global) timeout — the absolute ceiling covering the primary +
// every fallback attempt + every internal retry. Caller-configurable on the
// chat/responses routes via `timeout.totalMs`; clamped to [MIN, MAX]. Defaults
// to 5 minutes: reasoning models (o1/o3/o4-mini) regularly take 30–120s+ to
// produce a first token, so a shorter ceiling would cut long calls off.
// UPSTREAM_TIMEOUT_MS doubles as the FIXED timeout for body-less routes (e.g.
// GET /v1/models) that have nothing for a caller to configure.
export const DEFAULT_TOTAL_TIMEOUT_MS = 300_000; // 5 min
export const MIN_TOTAL_TIMEOUT_MS = 1_000;
export const MAX_TOTAL_TIMEOUT_MS = 600_000; // 10 min hard cap
export const UPSTREAM_TIMEOUT_MS = DEFAULT_TOTAL_TIMEOUT_MS;

// Resolve the caller's `timeout.totalMs`: default when unset/invalid, else
// clamped into [MIN, MAX]. Mirrors clampMaxAttempts.
export function resolveTotalTimeoutMs(n: number | undefined): number {
  if (typeof n !== "number" || !Number.isFinite(n)) return DEFAULT_TOTAL_TIMEOUT_MS;
  return Math.min(MAX_TOTAL_TIMEOUT_MS, Math.max(MIN_TOTAL_TIMEOUT_MS, Math.floor(n)));
}

// Per-attempt (per-provider) timeout: a tighter budget applied to each upstream
// attempt independently, so a slow/hanging primary can't consume the whole
// global budget and starve fallback targets. Caller-configurable via the
// request body's `timeout.perAttemptMs`. The implicit default (when the caller
// doesn't set one) is half the default global ceiling — but ONLY when a
// fallback chain is active; see resolvePerAttemptTimeoutMs.
export const DEFAULT_PER_ATTEMPT_TIMEOUT_MS = 150_000;
export const MIN_PER_ATTEMPT_TIMEOUT_MS = 1_000;

// Resolve the caller's `timeout.perAttemptMs`, clamped into [MIN, totalMs]. The
// upper bound is the resolved whole-request budget — a per-attempt limit larger
// than the total is meaningless (the global deadline would fire first), and MIN
// guards against a footgun tiny value that would time out every attempt.
//
// When the caller doesn't specify a per-attempt limit, the default depends on
// whether a fallback chain is active:
//   - fallback active → DEFAULT_PER_ATTEMPT_TIMEOUT_MS, so a slow/hanging
//     primary can't eat the whole global budget and starve fallback targets.
//   - lone attempt (no fallback) → totalMs, i.e. NO extra tightening. The single
//     attempt keeps the full whole-request ceiling. A fixed sub-total default
//     here would silently cut off slow non-streaming reasoning models (o1/o3),
//     whose headers — and thus fetch resolution — only arrive once the full
//     completion is ready, well within the intended 300s ceiling.
export function resolvePerAttemptTimeoutMs(
  n: number | undefined,
  totalMs: number,
  fallbackActive: boolean,
): number {
  const base =
    typeof n === "number" && Number.isFinite(n)
      ? Math.floor(n)
      : fallbackActive
      ? DEFAULT_PER_ATTEMPT_TIMEOUT_MS
      : totalMs;
  return Math.min(totalMs, Math.max(MIN_PER_ATTEMPT_TIMEOUT_MS, base));
}

// Thrown when the LAST upstream attempt exceeds its per-attempt deadline (no
// fallback target left to try). Distinct from a global timeout (which aborts the
// shared controller) and from a client disconnect. The route maps it to 504.
export class PerAttemptTimeoutError extends Error {
  readonly provider: string;
  readonly model: string;
  readonly perAttemptMs: number;
  constructor(provider: string, model: string, perAttemptMs: number) {
    super(`Per-attempt upstream timeout after ${perAttemptMs}ms`);
    this.name = "PerAttemptTimeoutError";
    this.provider = provider;
    this.model = model;
    this.perAttemptMs = perAttemptMs;
  }
}

// A per-attempt deadline bound to a child AbortController. The child is linked
// to a `parent` signal (the request's global timeout / client-disconnect) so a
// parent abort propagates down — this keeps the winning attempt's streaming
// body, which fetch ties to the child signal, under the global deadline even
// after the per-attempt timer has been cleared.
export interface AttemptDeadline {
  signal: AbortSignal;
  // True iff THIS attempt's per-attempt timer fired (vs. a parent/global abort).
  timedOut(): boolean;
  // Stop the per-attempt timer. Call once response headers arrive: the long
  // streaming body read is then governed only by the parent (global) deadline.
  clearTimer(): void;
  // Clear the timer AND unlink from the parent. Call when discarding this
  // attempt (fail-over) so listeners don't accumulate on the parent signal.
  dispose(): void;
}

export function createAttemptDeadline(
  parent: AbortSignal,
  perAttemptMs: number,
): AttemptDeadline {
  const child = new AbortController();
  let didTimeout = false;
  const onParentAbort = () => child.abort();
  if (parent.aborted) child.abort();
  else parent.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    didTimeout = true;
    child.abort();
  }, perAttemptMs);
  return {
    signal: child.signal,
    timedOut: () => didTimeout,
    clearTimer: () => clearTimeout(timer),
    dispose: () => {
      clearTimeout(timer);
      parent.removeEventListener("abort", onParentAbort);
    },
  };
}

// Upper bound on the streamed response text accumulated for opt-in payload
// logging. Past this we stop accumulating and flag the stored payload
// `truncated`, so a pathologically long stream can't grow process memory or
// produce an oversized request_log_payloads.response_body row without bound.
// Request bodies are already bounded by the 25mb express.json limit (index.ts).
export const MAX_PAYLOAD_CAPTURE_CHARS = 2_000_000;

// Rate-limit and retry-timing headers that SDKs rely on for adaptive
// concurrency. Forward them verbatim from any upstream that emits them.
//   * retry-after — universal, used by both OpenAI and Anthropic
//   * x-ratelimit-*           — OpenAI family
//   * anthropic-ratelimit-*   — Anthropic family (requests / tokens /
//                               input-tokens / output-tokens)
export const RATE_LIMIT_HEADERS = [
  "retry-after",
  // OpenAI
  "x-ratelimit-limit-requests",
  "x-ratelimit-limit-tokens",
  "x-ratelimit-remaining-requests",
  "x-ratelimit-remaining-tokens",
  "x-ratelimit-reset-requests",
  "x-ratelimit-reset-tokens",
  // Anthropic
  "anthropic-ratelimit-requests-limit",
  "anthropic-ratelimit-requests-remaining",
  "anthropic-ratelimit-requests-reset",
  "anthropic-ratelimit-tokens-limit",
  "anthropic-ratelimit-tokens-remaining",
  "anthropic-ratelimit-tokens-reset",
  "anthropic-ratelimit-input-tokens-limit",
  "anthropic-ratelimit-input-tokens-remaining",
  "anthropic-ratelimit-input-tokens-reset",
  "anthropic-ratelimit-output-tokens-limit",
  "anthropic-ratelimit-output-tokens-remaining",
  "anthropic-ratelimit-output-tokens-reset",
];

export function forwardObservabilityHeaders(
  upstream: globalThis.Response,
  res: Response,
): string | undefined {
  // OpenAI returns the upstream request id as `x-request-id`; Anthropic returns
  // it as `request-id` (e.g. `req_011...`). Check both so provider_request_id is
  // captured for every provider, not just OpenAI.
  const requestId =
    upstream.headers.get("x-request-id") ??
    upstream.headers.get("request-id") ??
    undefined;
  if (requestId) res.setHeader("X-Request-ID", requestId);
  for (const name of RATE_LIMIT_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) res.setHeader(name, value);
  }
  return requestId;
}

export function pickForwardedHeaders(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of PASSTHROUGH_OPENAI_HEADERS) {
    const value = req.headers[name];
    if (typeof value === "string" && value.length > 0) {
      // Express lowercases header names. Forward with canonical casing.
      out[name.replace(/(^|-)([a-z])/g, (_m, sep, c) => sep + c.toUpperCase())] = value;
    }
  }
  return out;
}

// Per-value length cap, mirroring OpenAI's own `metadata` constraint (512-char
// values). Longer values are truncated rather than rejecting the request —
// metadata is observability, not business logic.
const MAX_METADATA_VALUE_LEN = 512;

// We accept any OpenAI-style metadata object (clients may send arbitrary keys
// and the request never fails), but officially persist only these keys.
// This is a deliberate product decision — keeps the schema, analytics, and
// dashboard simple. All other keys are accepted but ignored for storage.
//
// `prompt_name` / `prompt_version` are platform-only prompt-analytics tags: like
// the others they are persisted to request_logs and stripped from the body before
// it is forwarded upstream, so they are never sent to a provider.
export const SUPPORTED_METADATA_KEYS = [
  "env",
  "feature",
  "customer_user_id",
  "prompt_name",
  "prompt_version",
] as const;

// ---- Guardrail helpers (shared by the chat + responses routes) ----------

// Map a blocking guardrail violation to an HTTP error response. Safety/policy
// blocks (PII, prompt-injection, keyword) → 403; usage-limit blocks (max input
// tokens) → 400. Reuses the gateway's standard error envelope. The violation
// `reason` is already redacted, so it's safe to surface.
export function guardrailBlockResponse(v: Violation): {
  status: number;
  body: { error: { message: string; type: string; code: string } };
} {
  const isLimit = v.guardrailType === "max_input_tokens";
  return {
    status: isLimit ? 400 : 403,
    body: {
      error: {
        message: isLimit
          ? `Request exceeds organization guardrail limit (${v.guardrailType}): ${v.reason}`
          : `Request blocked by organization guardrail: ${v.guardrailType}`,
        type: isLimit ? "guardrail_limit_exceeded" : "guardrail_blocked",
        code: v.guardrailType,
      },
    },
  };
}

// The blocking violation is the last one accumulated (the engine returns at the
// first guardrail that blocks, pushing its violation last).
export function blockingViolation(violations: Violation[]): Violation | undefined {
  return violations.length > 0 ? violations[violations.length - 1] : undefined;
}

// Extract the assistant text from an assembled OpenAI-shaped SSE stream, by
// concatenating each chunk's choices[].delta.content. Non-JSON lines (e.g. the
// gateway_metadata event, [DONE]) are skipped. Used for detect-only output
// guardrails on streaming responses.
export function extractStreamedAssistantText(sse: string): string {
  const parts: string[] = [];
  for (const block of sse.split("\n\n")) {
    for (const rawLine of block.split("\n")) {
      const line = rawLine.replace(/\r$/, "");
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).replace(/^ /, "");
      if (data === "[DONE]" || data.length === 0) continue;
      try {
        const json = JSON.parse(data) as { choices?: unknown };
        if (!Array.isArray(json.choices)) continue;
        for (const c of json.choices) {
          const content = (c as { delta?: { content?: unknown } })?.delta?.content;
          if (typeof content === "string") parts.push(content);
        }
      } catch {
        // Not a JSON data chunk (e.g. gateway_metadata) — ignore.
      }
    }
  }
  return parts.join("");
}

// Extract the supported metadata keys for persistence. Clients may send any
// OpenAI-style metadata object — we read only the keys in SUPPORTED_METADATA_KEYS
// (env, feature, customer_user_id, prompt_name, prompt_version) and ignore
// everything else.
// The original, full metadata is still forwarded upstream; this only governs
// what we store. Returns undefined when no supported key is present, preserving
// the `metadata ?? null` insert behavior in logRequest.
export function pickMetadata(body: OpenAIShapedRequest): Record<string, string> | undefined {
  const raw = body.metadata;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;

  const out: Record<string, string> = {};
  for (const k of SUPPORTED_METADATA_KEYS) {
    const v = source[k];
    // Coerce primitives to string; drop objects/arrays/null/undefined.
    if (v == null) continue;
    let str: string;
    if (typeof v === "string") str = v;
    else if (typeof v === "number" || typeof v === "boolean") str = String(v);
    else continue;
    if (str.length > MAX_METADATA_VALUE_LEN) str = str.slice(0, MAX_METADATA_VALUE_LEN);
    out[k] = str;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// Remove the gateway-only metadata keys (SUPPORTED_METADATA_KEYS: env, feature,
// customer_user_id, prompt_name, prompt_version) from the body before it's
// forwarded upstream. These are consumed by the gateway for
// its own observability — persisted to request_logs via pickMetadata — and are
// never sent to a provider. Stripping them keeps OpenAI's Chat Completions API
// from rejecting the request ("The 'metadata' parameter is only allowed when
// 'store' is enabled") while still honoring any user-defined metadata keys the
// caller wants forwarded (they remain on the body; the caller is responsible for
// also setting `store: true` if the provider requires it — the gateway never
// sets it implicitly).
//
// Returns a new body (and a new metadata object) so the caller's original body —
// audited verbatim in request_logs payloads — is left untouched. When no
// user-defined keys remain, the `metadata` field is dropped entirely. A
// non-object metadata value (string/array/null) is forwarded as-is; pickMetadata
// already ignores it for persistence and the provider will reject it on its own.
export function stripGatewayMetadata(body: OpenAIShapedRequest): OpenAIShapedRequest {
  const raw = body.metadata;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return body;
  const source = raw as Record<string, unknown>;

  const forwarded: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(source)) {
    if ((SUPPORTED_METADATA_KEYS as readonly string[]).includes(k)) continue;
    forwarded[k] = v;
  }

  const next: OpenAIShapedRequest = { ...body };
  if (Object.keys(forwarded).length > 0) {
    next.metadata = forwarded;
  } else {
    delete next.metadata;
  }
  return next;
}
