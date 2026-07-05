# AI Cost Insights — Plain-Language Callouts

Companion to [Analytics](07-analytics.md), [Cost Forecast](17-cost-forecast.md),
and [Cost Anomaly Detection](20-cost-anomaly.md). The analytics dashboard shows
*charts*; Cost Insights turns the same `request_logs` data into short,
human-readable callouts — "gpt-5 usage increased 43% this week", "search requests
cost 3.0× more than chat", "Most expensive feature: customer-support-ai". It
answers "what changed and what should I look at?" without the user reading a chart.

**100% deterministic — no LLM.** SQL + a pure rule engine decide which insights
exist, their numbers, and severity; every title/body is rendered from a fixed
template. Identical input → identical output, fully unit-tested.

## Mental model

On demand (no cron, no snapshot table). When the Cost Analytics panel loads for a
range (24h/7d/30d/90d), the backend aggregates that window **and** the immediately
preceding equal-length window in one SQL call, then the rule engine emits a ranked,
capped list of insights. The panel reacts to the shared analytics range + filter
toolbar.

## The aggregation (SQL function `insights_scan`, migration `042`)

`insights_scan(p_org_id, p_from, p_to, p_provider, p_model, p_env, p_feature)`
returns one jsonb blob, aggregating over the `(clerk_org_id, started_at)` range scan
(same philosophy as [analytics](07-analytics.md) / [anomaly](20-cost-anomaly.md)):

- **`totals`** — requests / cost / tokens for the current window **and** the
  preceding equal-length window (for whole-window deltas).
- **`by_model` / `by_provider` / `by_feature`** — per-key `{ cost_cur, cost_prev,
  requests_cur, requests_prev }`, full-outer-joined so a key present in only one
  window still appears, ordered by current cost (top 15). This *per-dimension*
  current-vs-previous comparison is the piece `analytics_overview` doesn't provide.
- Optional `p_provider/p_model/p_env/p_feature` filters mirror the analytics toolbar
  (equality for provider/model, jsonb `@>` containment for the metadata env/feature
  tags). "feature" is the product's project-like dimension (`metadata.feature`).

Null `cost_usd` coalesces to 0 (matches the [billing](08-billing.md) rule). STABLE,
read-only — no writes anywhere.

## The rule engine (`src/services/insights.rules.ts`)

Pure, I/O-free `buildInsights(scan, range, anomalies)` → ranked `Insight[]`. Rules
(each thresholded to avoid noise on small orgs):

- **trend** (per model/provider/feature) — spend moved ≥ 20% and clears a $1 floor →
  "X usage increased/dropped N%". A ≥ 50% increase reads as `warning`.
- **comparison** — the top feature costs ≥ 2× the next → "A requests cost N× more
  than B".
- **top_spender** — most expensive feature this window (+ its share of total).
- **anomaly** — the org's recent `cost_anomalies` (via `listRecentAnomalies`),
  rendered as `warning`/`critical`. Reuses the anomaly detection output.
- **optimization** — spend concentrated (≥ 70%) in one model → a review hint (never
  a firm claim; no pricing lookup).

Insights are ranked by severity then absolute headline metric and capped at 8. The
untagged `(unset)` feature bucket is excluded from feature trends / top-spender.

## The service (`src/services/insights.service.ts`)

`getInsights(orgId, range, filters, signal)` computes the window from the range,
calls `insights_scan` via `supabase.rpc`, coerces the jsonb numerics, reads recent
anomalies **only in the unfiltered view** (they're org-day level), and returns
`buildInsights(...)`. Read conventions mirror the anomaly/forecast services.

## API + dashboard (frontend)

- `GET /insights` (backend, `requireOrg`, **all org members**) → `{ data: Insight[] }`.
  Query params: `range` (default `7d`), `provider`, `model`, `env`, `feature`.
  `orgId` always from the verified session.
- The frontend BFF `app/api/insights/route.ts` proxies it via `backend.get`; the
  `CostInsightsPanel` (`app/dashboard/cost-insights-panel.tsx`) fetches it with
  TanStack Query keyed on `["insights", range, filters]`, rendered as a new
  `AnalyticsSection` in the Cost Analytics view (sibling to Spend Insights).

## Environment

None — on-demand, deterministic. No feature flag, no cron, no new secrets.

## Edge cases

- **Low volume / no data** → empty list → friendly empty state on the panel.
- **No previous-window spend** → the delta is omitted (no divide-by-zero); a
  sub-threshold move produces no insight.
- **Un-priced models** → `cost_usd` null coalesces to 0 (contributes requests, not
  cost).
- **Untagged feature** (`metadata.feature` unset) → buckets under `(unset)` and is
  excluded from feature-scoped insights.
- **Filtered view** → org-day anomalies are omitted to avoid mismatched context.
