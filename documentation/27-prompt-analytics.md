# Prompt Analytics — Per-Prompt Performance

Companion to [Analytics](07-analytics.md), [AI Cost Insights](25-cost-insights.md),
and [Response Score](23-response-score.md). Requests can carry platform-only tags
`metadata.prompt_name` / `metadata.prompt_version` (see [Request Logs](06-request-logs.md)).
Prompt Analytics groups the same `request_logs` data by `prompt_name` to answer
"which prompts are used most / cost most / are slowest / fail most / score best?" —
instead of reading raw request logs, the user sees one row per prompt: usage, avg
cost, avg latency, quality score, success/failure rate, hallucination rate, and a
usage trend, plus a per-version drilldown.

**100% deterministic — no LLM.** SQL aggregates the raw numbers; a pure rule engine
computes rates, deltas, and leaderboards. Identical input → identical output, fully
unit-tested.

## Mental model

On demand (no cron, no snapshot table). When the Prompt Analytics dashboard loads for
a range (24h/7d/30d/90d), the backend aggregates that window **and** the immediately
preceding equal-length window in one SQL call, grouped by `prompt_name`; the rule
engine turns those aggregates into per-prompt metrics + ranked leaderboards. Rows with
no `prompt_name` tag are not a prompt — they're excluded from the per-prompt rollup but
counted in totals so the UI can show tag coverage.

## The aggregation (SQL function `prompt_analytics_scan`, migration `044`)

`prompt_analytics_scan(p_org_id, p_from, p_to, p_provider, p_model, p_env, p_feature,
p_prompt_name)` returns one jsonb blob, aggregating over the `(clerk_org_id,
started_at)` range scan (same philosophy as [Cost Insights](25-cost-insights.md)):

- **`totals`** — `requests_cur` / `requests_prev`, plus `tagged_cur` / `untagged_cur`
  (prompt-tag coverage).
- **`by_prompt`** — per `metadata->>'prompt_name'` (tagged rows only), full-outer-joined
  current vs previous so a prompt in only one window still appears, ranked by current
  usage (top 50). Each row carries **raw aggregates** — `requests_cur/prev`, `cost_sum`
  + `cost_count`, `latency_sum` + `latency_count`, `score_sum` + `score_count`,
  `ok_count`, `error_count`, `halluc_high`, `halluc_evaluated`. Rates/averages are
  computed in the rule engine, keeping SQL to pure sums/counts.
- **`by_version`** — same metric set grouped by `metadata->>'prompt_version'` (missing
  version → `'(unversioned)'`), **populated only when `p_prompt_name` is supplied** (the
  version-comparison drilldown). Empty otherwise, so the default payload stays bounded.
- Optional `p_provider/p_model/p_env/p_feature` filters mirror the analytics toolbar
  (equality for provider/model, jsonb `@>` containment for env/feature).

Null `cost_usd` coalesces to 0 for the sum, and `cost_count` counts only priced rows,
so `avg_cost` is the average over priced rows (matches the [billing](08-billing.md)
"not calculated" rule). STABLE, read-only — no writes anywhere, no new columns/indexes.

## The rule engine (`src/services/prompt-analytics.rules.ts`)

Pure, I/O-free `buildPromptAnalytics(scan, range)` → `PromptAnalytics`. Per prompt:

- `usage` = current requests; `trend` (`up`/`down`/`flat`/`new`) + `trend_pct` from
  usage vs the previous window (`new` when there was no prior baseline).
- `avg_cost` = `cost_sum / cost_count` (null when nothing priced); `total_cost`.
- `avg_latency_ms` = `latency_sum / latency_count`.
- `quality_score` = `avg(response_score)`, 0–100 (null when unscored). At the prompt
  grain this **is** the AI Quality Score — surfaced as one metric, not duplicated.
- `success_rate` / `failure_rate` = ok/error over requests (%).
- `hallucination_rate` = `halluc_high / halluc_evaluated` (%); denominator is
  **evaluated** rows, since hallucination is only judged on sampled successes (null when
  none evaluated).

Leaderboards are convenience slices of the same list: `top_prompts` (by usage, no
floor), `slowest_prompts`, `most_expensive_prompts`, `highest_failure_prompts`,
`highest_hallucination_prompts`. The rate/latency/cost boards require ≥ 5 requests
(`MIN_REQUESTS_FOR_RATE_RANK`) so a single slow/failed request can't top them; each is
capped at 5. `versions` is populated only in the drilldown.

## The service (`src/services/prompt-analytics.service.ts`)

`getPromptAnalytics(orgId, range, filters, signal)` computes the window from the range,
calls `prompt_analytics_scan` via `supabase.rpc`, coerces the jsonb numerics, and
returns `buildPromptAnalytics(...)`. Read conventions mirror the insights service
(abortSignal passthrough, throw-on-error). No caching, no anomalies.

## API + dashboard (frontend)

- `GET /prompt-analytics` (backend, `requireOrg`, **all org members**) →
  `{ data: PromptAnalytics }`. Query params: `range` (default `7d`), `provider`,
  `model`, `env`, `feature`, and `prompt_name` (drilldown → per-version breakdown).
  `orgId` always from the verified session.
- The frontend BFF `app/api/prompt-analytics/route.ts` proxies it via `backend.get`;
  the dashboard panel fetches it with TanStack Query keyed on `["prompt-analytics",
  range, filters]`, rendering the KPI header (+ tag coverage), the prompt table, the
  five leaderboards, and the version-comparison drilldown.

## Environment

None — on-demand, deterministic. No feature flag, no cron, no new secrets.

## Edge cases

- **No prompt tags** → `by_prompt` empty; `totals.untagged` explains why → friendly
  empty state (not an error).
- **Prompt with only errored requests** → `avg_cost` / `quality_score` null (shown
  N/A); `failure_rate` = 100%.
- **Hallucination disabled / unsampled** → no evaluated rows → `hallucination_rate`
  null.
- **New prompt** (no previous-window usage) → `trend` = `new`, no divide-by-zero.
- **`prompt_version` without `prompt_name`** → excluded (can't attribute to a prompt).
- **Low-volume prompts** → excluded from the rate/latency/cost leaderboards (still in
  the full table and usage board).
- **Filtered view** → filters combine with the grouping (e.g. prompts within one
  `feature`).
