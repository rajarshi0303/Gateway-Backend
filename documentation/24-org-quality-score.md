# 24 — Organization AI Quality Score

The platform's primary AI-quality KPI: an **org-scoped 0–100 rollup** of the
existing [Response Score](23-response-score.md), shown on the dashboard with
drilldowns by model, provider, and feature-tag, and Today / 7-Day / 30-Day trend.

**Not** the same as [Live Quality Score](14-routing.md) (`routing_metrics`,
migrations 032/039), which is a **global, non-org-scoped** aggregate of
`hallucination_confidence` per `(provider, model)` feeding the routing engine's
model-selection heuristic. This feature is org-scoped, derived from
`response_score`, and feeds the dashboard KPI — complementary, separate concerns.

## What it aggregates

No new signal, no new LLM calls, no new per-response computation. This purely
rolls up `request_logs.response_score` (migration 040) — the score is already
computed on every delivered chat completion by
[`computeResponseScore`](../src/scoring/response-score.ts).

## Where it's stored

`org_quality_scores` (migration 041), one row per `(clerk_org_id, dimension_type,
dimension_value, window_days)`:

| Column | Meaning |
|---|---|
| `dimension_type` | `org` \| `model` \| `provider` \| `feature` |
| `dimension_value` | the model/provider/feature-tag value; `''` sentinel for `org` rows (see below) |
| `window_days` | `1` (Today, rolling 24h), `7`, or `30` |
| `quality_score` | `avg(response_score)` over the window, null when `scored_count = 0` |
| `scored_count` | rows with `response_score is not null` in the window |
| `sample_count` | all rows in the window (coverage denominator, e.g. "340 of 512 scored") |
| `prev_quality_score` / `prev_scored_count` | same metrics over the immediately preceding equal-length period |
| `computed_at` | when this row was last written |

`dimension_value` is `NOT NULL` with an empty-string sentinel for the `org` row,
rather than nullable + two partial unique indexes — this keeps the upsert a
single `INSERT ... ON CONFLICT` statement (Postgres needs one arbiter index per
statement; a nullable column would need two). The sentinel is an internal storage
detail only — `org-quality.service.ts` never surfaces it; the org-level response
has no `dimensionValue` field.

**"Today" is a rolling trailing 24h**, not the UTC-calendar-day-so-far — chosen so
all three windows are consistently "trailing N days from now" and "Today" never
reads as a near-empty partial day right after UTC midnight. This deliberately
differs from [Cost Anomaly Detection](20-cost-anomaly.md)'s "complete previous UTC
day" convention.

**Sample-size gating is a read-time decision, not baked into the table.** The
sweep always stores the true `scored_count`; the read layer
(`getOrgQualityScores`) flags `insufficientData: true` when `scored_count` is
below `env.ORG_QUALITY_MIN_SCORED_COUNT` (default 20) — mirrors how
`evaluation_count` gates `routing_metrics.live_quality_score` for its consumer
(the routing engine) rather than being enforced in SQL. Any future consumer of
`org_quality_scores` must apply this gate itself.

## Derivation seam

`quality_score` is a single derivation seam (same pattern as
`live_quality_score`, migration 039): today it's `avg(response_score)` alone,
computed in `refresh_org_quality_scores`. Future quality signals (explicit
thumbs-up/down, task-completion detection, etc.) blend into that one SQL
expression without a schema change.

## Aggregation

`refresh_org_quality_scores(p_window_days int)` (migration 041) aggregates one
window width across every org/model/provider/feature in a single
`GROUP BY GROUPING SETS ((clerk_org_id), (clerk_org_id, model), (clerk_org_id,
provider), (clerk_org_id, metadata->>'feature'))` pass over `request_logs` —
mirroring how `refresh_routing_metrics` computes every `(provider, model)` pair
in one query. Current and previous period are computed in the same scan via two
disjoint `FILTER` predicates on `started_at`. Rows with no `metadata.feature` are
excluded from the `feature` dimension only (still counted in `org`/`model`/`provider`).

Supported by a new index, `request_logs_started_at_idx (started_at desc)` — the
existing `request_logs_org_started_idx (clerk_org_id, started_at desc)` doesn't
help here since this scan filters by time only, across every org at once.

## Sweep

[`src/jobs/org-quality-cron.ts`](../src/jobs/org-quality-cron.ts) — daily
in-process `node-cron`, disabled unless `ORG_QUALITY_SWEEP_ENABLED=true`, default
schedule `0 5 * * *` (05:00 UTC, ahead of the forecast/anomaly sweeps). Same
in-flight guard / single-instance-only shape as the other sweeps. One tick calls
[`runQualitySweep`](../src/services/org-quality.service.ts), which invokes
`refresh_org_quality_scores` three times (`p_window_days` = 1, 7, 30).

## Read path

`GET /quality` (`src/routes/org-quality.route.ts`, `requireOrg`) returns the org
KPI plus all three drilldowns and all three windows in one response — no query
params, since this is a small pre-aggregated read, not an expensive on-demand
simulation like [What-If](21-whatif-calculator.md):

```jsonc
{
  "data": {
    "org": {
      "today":     { "score": 82.4, "scoredCount": 340, "sampleCount": 512, "prevScore": 79.1, "delta": 3.3, "insufficientData": false },
      "sevenDay":  { "...": "..." },
      "thirtyDay": { "...": "..." }
    },
    "byModel":    [ { "dimensionValue": "gpt-4o", "today": {}, "sevenDay": {}, "thirtyDay": {} } ],
    "byProvider": [ "..." ],
    "byFeature":  [ "..." ],
    "computedAt": "2026-07-04T05:00:00Z"
  }
}
```

`getOrgQualityScores` has **no in-memory cache** — unlike `routing_metrics` (read
on every auto-route request, a genuine hot path), this route is read on dashboard
load only, so a plain indexed `where clerk_org_id = $1` select is cheap enough on
its own. It fails open on DB error: returns the same "no data" shape a brand-new
org would see, never throws — a DB hiccup degrades the dashboard instead of
erroring it.

## Invariants

- **Zero request-path impact.** No code here runs during `/openai/*` request
  handling — purely a daily cron + a dashboard-only read route.
- **No duplicate scoring.** Reuses `response_score` as-is; never re-evaluates a
  response or calls an LLM.
- **Fail-open.** Sweep failures leave stale-but-present data; read failures
  return an empty/"no data" shape, never a 500 from a DB hiccup.
- **Backward compatible.** New table, no changes to `request_logs` or existing
  aggregations (`routing_metrics` is untouched).
