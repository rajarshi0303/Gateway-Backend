import { Request, Response } from "express";
import { PASSTHROUGH_OPENAI_HEADERS } from "../providers/openai.adapter";
import type { OpenAIShapedRequest } from "../providers/types";

// 5 minutes. Reasoning models (o1/o3/o4-mini) regularly take 30–120s+ to
// produce a first token; 60s would cut long reasoning calls off mid-stream.
// o3-pro is expected to use OpenAI's background mode rather than this path.
export const UPSTREAM_TIMEOUT_MS = 300_000;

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

// Limits mirror OpenAI's own `metadata` constraints (16 pairs / 64-char keys /
// 512-char values). Extra pairs are dropped silently rather than rejecting the
// request — metadata is observability, not business logic.
const MAX_METADATA_KEYS = 16;
const MAX_METADATA_KEY_LEN = 64;
const MAX_METADATA_VALUE_LEN = 512;

export function pickMetadata(body: OpenAIShapedRequest): Record<string, string> | undefined {
  const raw = body.metadata;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;

  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_METADATA_KEYS) break;
    if (typeof k !== "string" || k.length === 0 || k.length > MAX_METADATA_KEY_LEN) continue;
    // Coerce primitives to string; drop objects/arrays/null/undefined.
    if (v == null) continue;
    let str: string;
    if (typeof v === "string") str = v;
    else if (typeof v === "number" || typeof v === "boolean") str = String(v);
    else continue;
    if (str.length > MAX_METADATA_VALUE_LEN) str = str.slice(0, MAX_METADATA_VALUE_LEN);
    out[k] = str;
    count++;
  }
  return count > 0 ? out : undefined;
}
