# 13 — Rate-Limit Intelligence

## Purpose
**Awareness, not enforcement.** This backend does **not** enforce inbound rate
limits. This module gives *visibility*: it normalizes provider-specific
rate-limit headers into one uniform snapshot and classifies upstream/gateway
failures into a stable vocabulary, so `request_logs` can be queried/aggregated
for dashboards without parsing free-text error strings.

## Key files
- [src/lib/rate-limit.ts](../src/lib/rate-limit.ts) — normalization + classification
- [src/routes/proxy-shared.ts](../src/routes/proxy-shared.ts) — `RATE_LIMIT_HEADERS` (forwarded to clients)
- Migration 015 (`provider_status_code`, `error_type`, `rate_limit` columns)
- Consumed by [07-analytics.md](07-analytics.md) (`rate_limited`, `headroom`, `status_codes`)

## What the gateway already does with limits
- **Forwards** rate-limit + `retry-after` headers verbatim to the client
  (`RATE_LIMIT_HEADERS`) so SDKs can self-throttle.
- **Retries** 429 with backoff, honouring `Retry-After`
  ([05-reliability.md](05-reliability.md)).
- **Fails over** on 429 to the next provider when configured.
The provider remains the source of truth; this module only observes.

## `error_type` vocabulary (TS union — single source of truth)
`rate_limit`, `quota_exceeded`, `token_limit`, `upstream_error`,
`upstream_client_error`, `timeout`, `client_disconnect`, `network_error`,
`invalid_request`, `configuration`, `circuit_open`. A typo is a **compile error**,
not a bad DB row. Stored on `request_logs.error_type` with **no DB CHECK** so the
vocabulary can evolve without a migration. Null on success.

### `classifyUpstreamError(status, body)`
- **429** → inspects the body to split a true rate limit (`rate_limit`) from
  billing exhaustion (`quota_exceeded`, OpenAI `insufficient_quota`). Anthropic
  acceleration/fast-mode 429s stay `rate_limit` for v1.
- **400 / 413** → inspects the body for a context-window overflow (OpenAI
  `context_length_exceeded` code, or messages like "maximum context length" /
  "prompt is too long") → `token_limit`; otherwise the generic client-error
  bucket. This split lets AI Failure Intelligence surface a dedicated Token Limit
  cluster ([26-failure-intelligence.md](26-failure-intelligence.md)).
- **5xx (≠501)** → `upstream_error`. Other 4xx → `upstream_client_error`. Never
  throws (body parse is best-effort).
Gateway-level types (`timeout`/`client_disconnect`/`network_error`/
`invalid_request`/`configuration`) are set by the route, not this function.

## `extractRateLimitSnapshot(upstream, provider)`
Returns a normalized `RateLimitSnapshot` (or null if no recognized headers):
- **OpenAI**: `x-ratelimit-*` for requests/tokens. Reset headers are Go-style
  duration strings (`"6m0s"`, `"500ms"`) → parsed to seconds → converted to an
  **absolute ISO `resetAt`**.
- **Anthropic**: `anthropic-ratelimit-*` for requests/tokens/input-tokens/
  output-tokens. Resets are already RFC 3339 timestamps → passed through.
- `retry-after` (seconds) captured as `retryAfterSeconds` (mainly on 429s).
Empty sub-objects are omitted (no garbage rows). Never throws. `nowMs` is
injectable for deterministic tests.

## Where it lands
- Stored on `request_logs.rate_limit` (jsonb) for the terminal/failover attempt.
- Powers analytics: `timeseries[].rate_limited` (429/bucket), `rate_limited`
  (`{total, by_provider}`), `status_codes`, and **`headroom`** — the latest
  snapshot per provider in the last hour (current state, range-independent),
  driving "Remaining TPM: 5%" pre-limit warnings.

## Business rules / edge cases
- **No enforcement** — the gateway will fire a request even when it knows
  `remaining: 0`, and eat the 429. (Identified as a reliability gap.)
- `headroom` deliberately ignores the analytics date range (TPM/RPM windows reset
  per minute; older snapshots are stale).
- Snapshot/classification are **omitted on resurfaced failover terminal rows**
  (`alreadyLoggedTerminalFailure`) to avoid double-counting — they live on the
  intermediate row instead.

## Dependencies
Reads upstream `Response` headers; consumed by the proxy routes,
`request-log.ts`, and the analytics RPC.
