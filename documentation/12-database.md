# 12 — Database

## Purpose
Reference for the Postgres (Supabase) schema, migration conventions, indexes, and
seed data. This repo is the **single source of truth** for both migrations and seed.

## Conventions
- **Engine**: Supabase Postgres. The server connects with the **service-role
  key** (bypasses RLS — server-only, never exposed to clients).
- **Migrations**: raw SQL in `migrations/NNN_*.sql`, applied **manually in
  numeric order**. **Append-only** — never edit a shipped migration; add the next
  number. SQL functions can't be `ALTER`ed, so they're re-shipped via
  `create or replace` (see the analytics chain 016→021).
- **RLS** is enabled on every table; the service-role client is the only writer.
- `updated_at` is auto-maintained by a shared `set_updated_at()` trigger
  (defined in 001).
- Tenant key is `clerk_org_id` (text, Clerk's id) on every tenant-scoped table.

## Seed data
Comprehensive E2E test data for one tenant lives in this repo (moved here from the
frontend — this is now the only copy):

- `seed/seed.sql` — idempotent seed for org `org_3E8gh2R55tXz1luHBdAKWJG6pIL`.
  Wrapped in a single `begin/commit`; deletes that org's rows (children → parents,
  FK cascades do the rest) then re-inserts. Global catalog tables (`model_pricing`,
  `pricing_sync_logs`) use `on conflict`. Timestamps are `now() ± interval` so the
  data stays fresh for the analytics 24h/7d/30d/90d windows. Safe to run repeatedly.
- `seed/verify.sql` — standalone `psql` per-page row-count checks (uses `\set`).
- `scripts/seed.mjs` — the runner. `npm run seed` applies `seed.sql`, then always
  prints a row-count + analytics-window summary (seed + verify in one command).

**Connection**: the seed uses `pg` with `SUPABASE_DB_URL` — the Supabase
transaction pooler (port 6543), a **direct Postgres connection, not
PostgREST/supabase-js** — so it can run the raw DELETE/INSERT transaction. That env
var is used **only** by the seed, never at runtime, and isn't needed to boot the API.
The seed lives only in this repo; the frontend has no seed tooling.

## Tables
| Table | Migration | Purpose | Tenant FK |
|---|---|---|---|
| `users` | 001 | mirror of Clerk users | — |
| `organizations` | 002 | mirror of Clerk orgs + `log_payloads` | PK |
| `organization_members` | 002 | org membership + role | cascade |
| `provider_keys` | 003, 008 | BYOK encrypted provider keys | cascade |
| `request_logs` | 004, 006-007, 009-010, 013-016, 018, 020, 025, 028, 037, 040 | one row per request | cascade |
| `gateway_api_keys` | 005 | `ag_live_` keys (hashed) | cascade |
| `request_log_payloads` | 012 | 1:1 full bodies (opt-in) | via request_logs cascade |
| `feature_routing_policies` | 030 | one `model: "auto"` routing policy per feature (+ org default) | cascade |
| `model_pricing` | 021 | per-token rates synced from LiteLLM registry | — |
| `pricing_sync_logs` | 021 | audit log for each pricing sync run | — |
| `cost_forecasts` | 027 | daily spend-forecast snapshot per org | cascade |
| `routing_metrics` | 032, 039 | live latency/success/availability + quality per `(provider, model)` — global, not org-scoped | — |
| `org_budgets` | 024, 034 | per-org budget + anomaly-detection config (singleton) | PK |
| `budget_periods` | 024, 027 | per-org per-month spend + alert dedup | cascade |
| `budget_actions` | 024, 027, 034 | budget/forecast/anomaly audit trail | cascade |
| `cost_anomalies` | 034 | detected daily spend-spike per org (one per `anomaly_date`) | cascade |
| `org_hallucination_settings` | 036, 038 | per-org Hallucination Detection config (enabled + sample_rate 1–100, singleton) | PK |
| `org_quality_scores` | 041 | org-scoped rollup of `response_score` per dimension (org/model/provider/feature) x window (1/7/30d), the dashboard's primary AI-quality KPI | cascade |

## `request_logs` (current shape)
PK `id` uuid. Tenant `clerk_org_id` (FK cascade), `clerk_user_id` (FK set null).
`provider`, `model`, `input/output/total_tokens` (default 0),
`cached_input_tokens`, `reasoning_tokens`, `cache_creation_input_tokens`,
`cost_usd numeric(12,6)` (nullable), `latency_ms`, `status` (CHECK `ok|error`),
`error_message`, `provider_request_id`, `metadata jsonb`, `started_at`,
`provider_status_code`, `error_type`, `rate_limit jsonb`, routing + budget
columns, the async `hallucination_*` verdict columns (037), and the Response Score
columns `response_score`/`response_score_breakdown`/`response_scored_at` (040).
Column-by-column source in [06-request-logs.md](06-request-logs.md).

### Notable schema history
- 010 **dropped `feature`** (never written; replaced by `metadata.feature`).
- 013 renamed `created_at`→`completed_at` + added `started_at`; 014 **dropped
  `completed_at`** — system keeps only `started_at` + `latency_ms`.
- 015 added rate-limit intelligence columns (`provider_status_code`,
  `error_type`, `rate_limit`). `error_type` has **no CHECK** — it's an open
  observability dimension enforced by the TS union in `rate-limit.ts`.
- 016 added `cache_creation_input_tokens` (Anthropic cache-write tokens, summed
  across TTL buckets; default 0). Billed at a premium over input — see
  [08-billing.md](08-billing.md).
- 018 added `retry_count` + `retry_events jsonb` (HTTP-level retry detail).
- 020 added `requested_model`, `routing_goal`, `routing_reason` (intelligent
  routing decisions; null on non-`auto` requests) — see [14-routing.md](14-routing.md).

## `routing_metrics` (migrations 032, 039)
Live performance signals for the routing engine, aggregated from `request_logs`.
**Global, not org-scoped** — latency/reliability/quality are properties of the
upstream provider/model, so one row serves all orgs. `unique (provider, model)`
gives the sweep upsert semantics (one row per model, overwritten each run;
`computed_at` shows freshness). Columns: `average_latency_ms int` (**nullable** —
null when no `ok` rows in the window), `success_rate`/`error_rate`/`availability
numeric(5,4)` (0–1; availability = fraction of UTC hours in the window with ≥1
successful request), `request_count int`, `window_hours int`, `computed_at
timestamptz`.

Migration 039 adds the **live quality signal** (aggregated over the window's
*evaluated* rows only — `request_logs.hallucination_confidence IS NOT NULL`):
`average_confidence numeric(5,2)` (**nullable**), `evaluation_count int not null
default 0`, `live_quality_score numeric(5,2)` (**nullable** — the engine's quality
input, derived in `refresh_routing_metrics`; today = avg confidence),
`quality_computed_at timestamptz` (**nullable** — set only when ≥1 row was
evaluated). All defaulted/nullable, so existing rows stay valid with no backfill.

Read via `getRoutingMetrics()` (30s cache) and written by the sweep — see
[14-routing.md](14-routing.md).

## `org_quality_scores` (migration 041)
Org-scoped rollup of `request_logs.response_score` (the existing
[Response Score](23-response-score.md)) — **not** the same as `routing_metrics`
above, which is global and derived from `hallucination_confidence` instead. One
row per `(clerk_org_id, dimension_type, dimension_value, window_days)`:
`dimension_type` is `org`/`model`/`provider`/`feature`, `dimension_value` is
`''` (sentinel) for the `org` row else the model/provider/feature-tag value,
`window_days` is `1` (rolling 24h)/`7`/`30`. `quality_score numeric(5,2)`
(nullable — null when `scored_count = 0`), `scored_count`/`sample_count int`
(current-period scored rows / all rows), `prev_quality_score
numeric(5,2)`/`prev_scored_count int` (same metrics, immediately preceding
equal-length period), `computed_at timestamptz`. `unique (clerk_org_id,
dimension_type, dimension_value, window_days)` backs the sweep's upsert. Written
by the daily sweep (`refresh_org_quality_scores`, see below); read by `GET
/quality` — see [24-org-quality-score.md](24-org-quality-score.md).

## `model_pricing` (migration 021)
PK `model_name` text (LiteLLM registry key, e.g. `gpt-4o`, `claude-sonnet-4-6`).
`provider` text (`openai` | `anthropic`), `mode` text (default `chat`).
Cost columns (all nullable, per-token): `input_cost_per_token`, `output_cost_per_token`,
`cache_creation_input_token_cost`, `cache_read_input_token_cost`,
`output_cost_per_reasoning_token`. Context window: `max_input_tokens`, `max_output_tokens`.
Capability flags: `supports_prompt_caching`, `supports_reasoning`.
`last_synced_at` updated on each sync upsert. `updated_at` maintained by trigger.

## `pricing_sync_logs` (migration 021)
One row per sync run. `status`: `running` → `completed` | `failed`.
`changes` JSONB: all models whose cost changed (`[{ model, field, old_value, new_value, change_pct }]`).
`high_changes` JSONB: subset of `changes` where `change_pct > PRICING_CHANGE_ALERT_THRESHOLD_PCT`.
Both are null when no changes were detected.

## Indexes
| Index | Table | Purpose |
|---|---|---|
| `request_logs_org_started_idx` (org, started_at desc) | request_logs | recent-requests listing **and** the analytics range scan |
| `request_logs_org_model_idx` (org, model) | request_logs | per-model lookups |
| `request_logs_provider_request_id_idx` (partial, not null) | request_logs | support debugging by upstream request id |
| `request_logs_metadata_idx` GIN (partial) | request_logs | `metadata @> …` containment (env/feature filters) |
| `request_logs_org_rate_limited_idx` (partial, status=429) | request_logs | 429 dashboards |
| `request_logs_org_error_type_idx` (partial, not null) | request_logs | error-type breakdowns |
| `provider_keys_org_idx`, `gateway_api_keys_org_time_idx` | keys | org-scoped listing |
| `organizations_slug_idx`, `users_username_idx` | — | lookups |
| `model_pricing_provider_idx` (provider) | model_pricing | filter by provider during sync |
| `routing_metrics_provider_model_idx` (provider, model) | routing_metrics | engine lookups + the unique-constraint upsert |
| `request_logs_started_at_idx` (started_at desc) | request_logs | the org-quality sweep's all-org, time-bounded scan |
| `org_quality_scores_org_idx` (clerk_org_id) | org_quality_scores | dashboard read — all rows for one org in one query |

Most analytics-supporting indexes are **partial** — the filtered column (429,
error_type, metadata, provider_request_id) is null/absent on most rows, so a full
index would mostly store nulls.

## Functions
- `set_updated_at()` — trigger fn (001).
- `analytics_overview(...)` — the dashboard aggregation RPC (016→021); see
  [07-analytics.md](07-analytics.md).
- `cost_forecast(p_org_id, p_period_start, p_lookback_days)` — STABLE,
  read-only month-end spend projection (run-rate + regression), migration 026.
  The forecast sweep persists snapshots to `cost_forecasts` and dedups its alerts
  via `budget_periods.forecast_alerts_sent` (027); see
  [17-cost-forecast.md](17-cost-forecast.md).
- `cost_anomaly_scan(p_org_id, p_target_date, p_lookback_days)` — STABLE,
  read-only. Aggregates a target UTC day's spend and its dense trailing calendar-day
  baseline from `request_logs`, returning `{ spend_usd, baseline_avg_usd, ratio,
  days_with_data, by_provider, by_model }` (migration 034). The anomaly sweep
  applies the threshold/guards and persists to `cost_anomalies`; see
  [20-cost-anomaly.md](20-cost-anomaly.md).
- `whatif_token_sums(p_org_id, p_feature, p_model, p_from, p_to)` — STABLE,
  read-only. Sums the baseline spend + billed token buckets for one
  `(feature, model)` slice of `request_logs` over a `[from, to)` UTC window
  (`status = 'ok'`, `metadata @> {"feature": …}`, served by
  `request_logs_metadata_idx`). Returns `{ baseline_cost_usd, request_count,
  input_tokens, cached_input_tokens, output_tokens,
  cache_creation_input_tokens }` (migration 035). The What-If service prices
  those sums against the target model with `calculateCostUsd`; see
  [21-whatif-calculator.md](21-whatif-calculator.md).
- `whatif_facets(p_org_id, p_from, p_to)` — STABLE, read-only. Distinct
  `(feature, models[])` pairs present in the window (migration 035), driving the
  What-If dropdowns.
- `refresh_routing_metrics(p_window_hours int default 24)` — VOLATILE, migrations
  032 + 039. Single-pass aggregation of `request_logs` over the trailing window,
  upserted into `routing_metrics` (`on conflict (provider, model)`); returns the
  number of rows upserted. Migration 039 re-creates it to also aggregate the live
  quality signal (avg/count of `hallucination_confidence` over evaluated rows →
  `live_quality_score`). Uses `date_trunc('hour', …)` + `FILTER (WHERE …)` +
  `ON CONFLICT`, which PostgREST can't express — invoked via `supabase.rpc`.
  See [14-routing.md](14-routing.md).
- `refresh_org_quality_scores(p_window_days int)` — VOLATILE, migration 041.
  Single-pass `GROUPING SETS` aggregation of `request_logs.response_score` across
  every org/model/provider/feature for one window width, computing the current AND
  immediately-preceding period in the same scan via disjoint `FILTER` predicates;
  upserted into `org_quality_scores` (`on conflict (clerk_org_id, dimension_type,
  dimension_value, window_days)`). Called 3x per sweep (`p_window_days` = 1, 7, 30).
  See [24-org-quality-score.md](24-org-quality-score.md).

## Referential integrity highlights
- `organizations.created_by` → `users` **restrict** (can't delete a founding
  user).
- `request_logs.clerk_user_id` → `users` **set null** (logs outlive users).
- `request_log_payloads.request_log_id` → `request_logs` **cascade** (PK=FK).
- Most org-scoped children → `organizations` **cascade** on org delete.

## Gotchas
- No migration runner / ORM — migrations are applied by hand. Verify columns
  before changing behavior (`npm run build` is the only automated check).
- `request_log_payloads` rows can be large (base64 vision images, raw SSE) — kept
  in a separate table so the analytics scan stays lean.
