# Cost Forecast — Spend Prediction

Forward-looking companion to [Cost Governance](16-cost-governance.md). Where
budgets *react* to spend already booked, the forecast *predicts* an org's
month-end spend, compares it to the **Cost Governance budget target**, and alerts
when the org is **projected** to cross a threshold before month-end.
Org-level headline with a provider/model drill-down.

**Shared with Cost Governance.** The forecast reuses the org's `org_budgets`
settings — `monthly_limit_usd` as the comparison target and `alert_thresholds`
for proactive alerts. No separate config table is needed; configure the target on
the Cost Governance page.

## Mental model

A daily sweep computes, per org, a projected month-end spend from `request_logs`
history and persists one **snapshot** per day to `cost_forecasts`. The dashboard
reads the latest snapshot (a cheap single-row lookup) — it never recomputes. For
orgs with an enabled budget, the sweep also fires a one-time-per-period alert
the first time the org is projected to cross each budget threshold.

## The model (no ML — SQL function `cost_forecast`, migration `026`)

`cost_forecast(p_org_id, p_period_start, p_lookback_days default 30)` returns one
jsonb blob, aggregating over the `(clerk_org_id, started_at)` range scan (same
philosophy as [analytics](07-analytics.md)). Two projections:

- **run-rate** (floor): `(spend_to_date / days_elapsed) * days_in_month`.
- **trend**: least-squares regression (`regr_slope`/`regr_intercept`/`regr_r2`)
  over a **dense** trailing daily-spend series (gap days = $0), extrapolated across
  the remaining days of the month, clamped ≥ spend so far.

`confidence` = `high` (≥14 days with data and r² ≥ 0.5), `medium` (≥7 days), else
`low`. `method`/`projected_chosen` = trend when confidence ≥ medium and a slope was
fitted; otherwise run-rate. Provider/model breakdowns distribute the chosen org
projection proportionally to each group's spend-to-date, so parts sum to the whole.
The function is **target-agnostic** — target comparison and alerting live in the
sweep, keeping it reusable.

Null `cost_usd` coalesces to 0 (matches the [billing](08-billing.md) rule).

## Settings

Shared with Cost Governance — read via `getBudgetSettings` from `budget.service.ts`:
- **`monthly_limit_usd`** — the spend target the projection is compared against.
- **`alert_thresholds`** (int[], default `{80,90,100}`) — thresholds for proactive
  forecast alerts.
- **`enabled`** — master toggle; if false (or no budget configured), snapshots still
  persist but no alerts fire.

Configure these on the **Cost Governance** page (`/dashboard/cost-governance`).

## Persistence (migration `027`)

- **`cost_forecasts`** — `(clerk_org_id, snapshot_date)` PK. Stores spend-to-date,
  the three projections, `method`/`confidence`, the target-relative fields
  (`monthly_limit_usd`, `projected_pct_of_budget`, `projected_overage_usd`, all null
  when no budget is configured), `forecast_cross_dates`
  (`{ "80": "YYYY-MM-DD" }`), and `breakdown` (`{ by_provider, by_model }`). Upserted
  per UTC day (idempotent re-runs); retained as history.
- **`budget_actions.action`** gains `forecast_alert` (shares the audit trail /
  "Recent Alerts" widget).
- **`budget_periods.forecast_alerts_sent`** (jsonb int[]) — per-period dedup so each
  projected threshold alerts at most once a month. Keyed by `(org, period_start)`.
  Sibling to `alerts_sent`.

## The sweep (`src/services/cost-forecast.service.ts`)

`runForecastSweep()` — iterates `organizations`; per org calls the `cost_forecast`
RPC, skips orgs with no current-period spend, reads **budget settings**
(`getBudgetSettings`), computes the target-relative fields + threshold cross-dates,
and **upserts** the snapshot. When the budget is enabled it determines
projected-crossed thresholds (`projected_pct ≥ T`) not yet in `forecast_alerts_sent`,
records a `forecast_alert` per new threshold (`recordBudgetAction`), and emails admins
once (`getOrgAdminEmails` + `sendBudgetAlertEmail`, reusing the budget alert path).
Best-effort throughout — one org's failure never aborts the sweep, and email never
blocks persistence.

## Scheduling (`src/jobs/forecast-cron.ts`)

In-process **node-cron**, started in `src/index.ts` after the pricing cache loads
and stopped on shutdown. Disabled unless `FORECAST_SWEEP_ENABLED=true`. An in-flight
guard prevents overlapping runs.

⚠️ **Single-instance only.** `forecast_alerts_sent` dedup is a read-modify-write,
**not** cross-instance atomic like `increment_org_spend`. Under multiple instances
the sweep would run on each → duplicate alert emails (snapshots stay idempotent via
upsert). Enable the sweep on exactly one instance. If multi-instance is ever needed,
add a `claim_forecast_alerts` RPC mirroring `increment_org_spend`.

## API + dashboard (frontend)

- `GET /api/budgets/forecast` (Next route, `org:admin`) — reads the latest
  `cost_forecasts` row directly via the service-role client, mirroring
  `GET /api/budgets/periods`. Never computes.
- `app/dashboard/forecast/` — a **dedicated Cost Forecast page**
  (`/dashboard/forecast`, admin-only, its own sidebar entry). `page.tsx` renders
  `forecast-panel.tsx` (projected month-end vs budget target, confidence/method note,
  threshold cross-date callout, per-provider + per-model breakdowns, with explicit
  loading / empty / error states). Budget target and thresholds are configured on the
  Cost Governance page.

## Environment

- `FORECAST_SWEEP_ENABLED` (default `false`), `FORECAST_SWEEP_CRON`
  (default `0 6 * * *`, UTC), `FORECAST_LOOKBACK_DAYS` (default 30).

## Edge cases

- **No / thin history** → `low` confidence + run-rate; surfaced honestly, never
  presented as precise.
- **`days_elapsed = 1`** → run-rate only (no slope to fit).
- **Org with no budget** → snapshot still records the spend projection; budget
  fields are null and no alert fires.
- **Missed run** → yesterday's snapshot remains; the next run supersedes it.
