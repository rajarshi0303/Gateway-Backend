# 06 — Request Logs

## Purpose
Record one row per gateway request with tokens, cost, latency, status, and error
classification — the data behind billing and the analytics dashboard.
Optionally persist full request/response bodies for debugging/audit.

## Key files
- [src/logging/request-log.ts](../src/logging/request-log.ts) — `logRequest` / `logRequestInBackground`
- [src/routes/openai-proxy.route.ts](../src/routes/openai-proxy.route.ts) — terminal log sites (chat)
- [src/routes/openai-responses.route.ts](../src/routes/openai-responses.route.ts) — terminal log sites (responses)
- Migrations 004, 006, 007, 009, 010, 011, 012, 013, 014, 015

## Tables
**`request_logs`** — one row per request (lean, hot analytics table).
**`request_log_payloads`** — 1:1 with `request_logs` (PK = FK,
`on delete cascade`), written only when the org opted in. Kept separate so the
analytics table stays small and payloads can be purged independently.

## How it works
`logRequest(entry)`:
1. Computes `cost_usd` via `calculateCostUsd` (see [08-billing.md](08-billing.md))
   when `status="ok"` **or** there's billable usage (e.g. mid-stream error after
   tokens were counted). Pure failures (0 tokens) → `cost_usd = null`.
2. Inserts the `request_logs` row, `select("id")`.
3. If `requestBody`/`responseBody` are set (org opted in), inserts the payload
   row keyed by that id. Both inserts are **best-effort** — errors are logged to
   the console, never surfaced to the client.

`logRequestInBackground(entry)` wraps it in `runBackgroundTask` (fire-and-forget,
bounded, drained on shutdown — see [05-reliability.md](05-reliability.md)).

## `request_logs` column map
| Column | Source | Populated |
|---|---|---|
| `id` | DB `gen_random_uuid()` | always |
| `clerk_org_id` | `req.gateway.orgId` | always |
| `clerk_user_id` | `req.gateway.userId` | null for API-key auth |
| `provider` / `model` | resolved adapter / `ctx` / failover target | always |
| `input/output/total_tokens` | `NormalizedUsage` | success paths; `0` on errors |
| `cost_usd` | `pricing.ts` | conditional (null on pure failures) |
| `latency_ms` | `Date.now() - upstreamStartMs` | always (`0` pre-upstream) |
| `status` | `"ok"` / `"error"` | always (CHECK constraint) |
| `error_message` | per-path string | error paths only |
| `cached_input_tokens` / `reasoning_tokens` | `NormalizedUsage` | success paths; `0` else |
| `cache_creation_input_tokens` | `NormalizedUsage` (Anthropic 5m+1h cache-write buckets, summed) | Anthropic cache-warm requests; `0` else |
| `provider_request_id` | upstream `x-request-id`/`request-id` | when an HTTP response arrived |
| `metadata` | `pickMetadata(body)` — stores only `env`, `feature`, `customer_user_id`, `prompt_name`, `prompt_version` | when caller sent any of the supported tags |
| `started_at` | `t0` (handler entry) | always |
| `provider_status_code` | `upstream.status` | when HTTP response; deduped on resurfaced failure |
| `error_type` | `classifyUpstreamError` / literals | error paths; deduped |
| `rate_limit` | `extractRateLimitSnapshot` | when provider sent rate-limit headers; deduped |
| `requested_model` | the model the caller asked for (`"auto"` or concrete) | always |
| `routing_goal` | the applied policy goal, or `"input_token"` when a token rule pinned the model | `model: "auto"` requests only |
| `routing_reason` | human-readable why-this-model explanation | `model: "auto"` requests only |
| `budget_*` | Cost Governance decision (limit/usage%/policy/action) | orgs with budgets enabled ([16](16-cost-governance.md)) |
| `hallucination_confidence` | LLM-as-a-Judge score 0–100, HIGH = trustworthy | sampled + evaluated requests ([22](22-hallucination.md)) |
| `hallucination_risk` | `low` / `medium` / `high` (inverse of confidence) | sampled + evaluated requests |
| `hallucination_explanation` | short judge rationale | sampled + evaluated requests |
| `hallucination_evaluated_at` | when the verdict was written (async, post-response) | sampled + evaluated requests |
| `response_score` | per-response 0–100 quality score, HIGH = better ([23](23-response-score.md)) | delivered chat responses |
| `response_score_breakdown` | jsonb: component sub-scores + weights + coverage + raw inputs + version | delivered chat responses |
| `response_scored_at` | when the score was last written | delivered chat responses |

> Hallucination columns (migration 037) are written by a **background** job
> *after* the response is returned — an `UPDATE` keyed on `gateway_request_id`.
> All null unless the org enabled detection and the request was sampled and
> successfully judged. See [22-hallucination.md](22-hallucination.md).

> Response Score columns (migration 040) are written on the terminal **insert**
> for a delivered chat response (base: reliability + latency), then re-written by
> the async hallucination job with trustworthiness folded in for sampled requests.
> All null on errored/blocked/unscored rows. See [23-response-score.md](23-response-score.md).

> Routing columns (migration 020) capture intelligent-routing decisions
> ([14-routing.md](14-routing.md)). The **resolved** provider/model live in the
> existing `provider`/`model` columns; `requested_model` is the original request.
> All null on non-`auto` requests.

`request_log_payloads`: `request_log_id` (FK), `request_body` (original client
body), `response_body`, `created_at`. Streaming responses stored as
`{ stream:true, body:"<raw SSE>", truncated?:true }`; errors as `{ error }`.

## `latency_ms` semantics (important)
Measures **AI/upstream time only** — from just before the provider fetch, not
total gateway time. It's `0` on pre-upstream failures (unknown model, missing
key). `started_at` is handler entry; there is **no completion timestamp** column
(dropped in migration 014 — `started_at` + `latency_ms` are all the system keeps).

## Terminal log sites (chat route)
1. **Intermediate failover** — one row per skipped/failed attempt (zero tokens,
   `status:"error"`). Request body deliberately NOT attached (identical across
   attempts; would duplicate up to 25 MB).
2. **Preflight** — unknown model / missing key (400).
3. **Upstream error** — non-2xx; status-code/error-type/rate-limit omitted if
   `alreadyLoggedTerminalFailure` (avoids double-count).
4. **Streaming success/partial** — usage from the final chunk; `clientGone` →
   `client_disconnect`, mid-stream error → `upstream_error`.
5. **Non-streaming success**.
6. **Catch block** — timeout/disconnect/network/validation; no HTTP response so
   `provider_status_code` stays null.

## Responses route log sites
The `POST /v1/responses` create path logs the same columns as the chat route,
including `provider_status_code`, `error_type` (`classifyUpstreamError`), and
`rate_limit` (`extractRateLimitSnapshot`) — at parity with chat (it has no
fallback chain, so no intermediate-failover rows).

The stateful sub-resources (`GET`/`POST .../cancel`/`DELETE /v1/responses/:id`)
log **observability-only** rows: real `status`/`error_type`/`provider_status_code`/
`rate_limit`/`latency_ms`, but **0 tokens and null cost**. They are not billing
events — a retrieve of a completed background response echoes its `usage`, and
clients poll repeatedly, so counting it would double-count. Token cost for
background-mode responses is therefore not captured (see [03-gateway.md](03-gateway.md)).

## Business rules / edge cases
- Logging **never fails the request** — the single hard exception to the repo's
  "never swallow errors" rule.
- Under DB backpressure, rows may be **dropped** (background cap) — see
  reliability gaps; risky if these rows drive billing.
- `reasoning_tokens` is stored but **not** added to cost (it's already a subset
  of `output_tokens`, billed at the output rate).
- `cache_creation_input_tokens` (Anthropic cache writes) **is** added to cost at a
  premium over input (1.25× for 5m TTL, 2× for 1h) — unlike `cached_input_tokens`
  (cache reads), it is not a subset of `input_tokens`. See [08-billing.md](08-billing.md).
- `cached`/`reasoning`/`cache_creation` tokens default to `0`, never null → "0"
  and "unknown" are indistinguishable.
- The dropped `feature` column (migration 010) was replaced by
  `metadata: { feature: "…" }`.

## Dependencies
`pricing.ts` (cost), `rate-limit.ts` (classification + snapshot), the background
runner, and the org `log_payloads` flag (`org-settings.service.ts`).
