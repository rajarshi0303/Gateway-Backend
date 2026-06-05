# 07 — Analytics

## Purpose
Power the dashboard's usage/cost/error views **entirely inside Postgres** so the
browser never pulls raw `request_logs` rows — it receives one compact JSON shape
regardless of how large the table grows. All aggregation (KPIs, time series,
breakdowns, rate-limit intelligence, facets) happens in a single STABLE SQL
function in **one round trip / one index scan**.

## Key files
- Migrations **016 → 021** — the `analytics_overview` function, evolved by
  repeated `create or replace`. **021 is the current definition.**
- There is **no analytics HTTP route in this backend.** The function is called
  via Supabase RPC from the frontend (`app/api/analytics/route.ts`, per the
  migration comments), which supplies `p_org_id` from the verified Clerk session.

## The function
```sql
analytics_overview(
  p_org_id   text,          -- from verified session; NEVER client-supplied
  p_from     timestamptz,   -- half-open [from, to) window, UTC
  p_to       timestamptz,
  p_bucket   text,          -- date_trunc unit: 'hour' (24h) or 'day' (7/30/90d)
  p_provider text default null,   -- optional filters (NULL = no filter)
  p_model    text default null,
  p_env      text default null,   -- metadata->>'env'  (jsonb containment)
  p_feature  text default null    -- metadata->>'feature'
) returns jsonb
```
Only row filter is `(clerk_org_id, started_at range)`, served by
`request_logs_org_started_idx` as a bounded range scan. Every breakdown runs over
that already-filtered set.

## Two row sets (since migration 019)
- **`ranged`** — org + date range only → drives `facets` (the values each filter
  dropdown can offer), so dropdowns stay populated while a filter is active.
- **`logs`** — `ranged` + active provider/model/env/feature filters → drives
  every aggregate. Provider/model use equality; env/feature use jsonb containment
  (`@>`) so the metadata GIN index can help.

## Returned JSON shape (as of 021)
- **`summary`** — total_requests, total_cost, avg_latency, total_tokens,
  error_count, total_input_tokens, cached_tokens (→ client computes cache-hit
  rate), **p50/p95/p99_latency** (successful calls only, `percentile_cont`),
  failed_cost, failed_input_tokens.
- **`summary_prev`** — same headline metrics over the **immediately preceding
  equal-length window**, for "↑18% vs previous period" deltas (honours filters).
- **`status_codes`** — `{ rate_limited(429), client_4xx, server_5xx,
  no_response }`. `no_response` = error with NULL `provider_status_code`
  (timeout/network) — which a plain status-code count would silently drop.
- **`timeseries`** — **dense** (since 021): a `generate_series` spine over the
  whole window left-joined to per-bucket aggregates, so quiet buckets appear as
  zeros. `avg_latency` stays **NULL** on empty buckets so the latency line breaks
  over idle periods instead of dropping to a phantom 0 ms. Each bucket carries
  requests/cost/avg_latency/tokens/errors/rate_limited.
- **`providers`** / **`models`** — grouped, ordered by cost; `models` top-10 and
  includes per-model `errors`.
- **`model_errors`** (since 021) — failure attribution per model ordered by
  **absolute failures** (not cost), so a cheap/low-volume but high-failure model
  still surfaces. Only models with ≥1 error; client derives error rate.
- **`errors`** — counts grouped by normalized `error_type` (status='error').
- **`by_env`** / **`by_feature`** — requests/cost/tokens grouped by metadata tags;
  untagged rows bucket under `'(unset)'` (volume isn't silently dropped).
- **`expensive`** — the 10 priciest single requests (runaway-prompt debugging).
- **`rate_limited`** — `{ total, by_provider:[{provider,count}] }` over the range.
- **`headroom`** — latest rate-limit header snapshot **per provider**, **NOT
  range-scoped**: it's "current state", so it ignores `p_from/p_to` and looks only
  at the last hour (older TPM/RPM windows are stale). Carries `captured_at` +
  `reset_at` so the UI shows freshness rather than implying a live meter. Honours
  only provider/model filters.
- **`facets`** — distinct providers/models/envs/features in `ranged`.

## Migration evolution (why so many)
SQL functions can't be `ALTER`ed in place, so each addition is a full
`create or replace`. 016 base → 017 token/env/feature breakdowns → 018
rate-limit views + headroom → 019 dashboard-wide filters (signature went 4→8
args, so the old 4-arg version is `drop`ped first) → 020 percentiles, deltas,
status codes, expensive → 021 dense timeseries + model_errors.

## Business rules / edge cases
- `p_org_id` is the tenant boundary — supplied server-side, never trusted from
  the client.
- Null `cost_usd` (un-priced models) coalesces to `0` everywhere — matches the
  "not calculated" semantics of [08-billing.md](08-billing.md).
- The function is `STABLE` and read-only; no row caps beyond the documented
  top-10s (models, by_feature, expensive, model_errors, rate_limited).
- Performance scales with the **range**, not table size — it's a range scan on
  `(clerk_org_id, started_at)`.

## Dependencies
Every analytics column comes from `request_logs` (see [06-request-logs.md](06-request-logs.md)
and [12-database.md](12-database.md)) — especially `started_at`,
`provider_status_code`, `error_type`, `rate_limit`, and `metadata`.
