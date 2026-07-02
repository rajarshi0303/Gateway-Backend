# Cost Anomaly Detection — Spend-Spike Alerts

Companion to [Cost Governance](16-cost-governance.md) and [Cost Forecast](17-cost-forecast.md).
Budgets react to a *monthly total*; the forecast predicts *month-end*; anomaly
detection catches a **sudden daily spike** — a typical ~$18/day org that suddenly
spends $420 (23×). It answers "did something unusual just happen?"

**Shared with Cost Governance.** Config lives in `org_budgets` (three columns), so
it's set on the same Cost Governance page and works **independently of the monthly
limit** — an org can detect spikes without setting a budget.

## Mental model

A daily sweep evaluates, per org, the **previous complete UTC day's** spend against
the **trailing calendar-day average** from `request_logs`. When the day clears all
guards and its spend is ≥ the org's configured multiple of the baseline, the sweep
persists one **anomaly** to `cost_anomalies`, records a `budget_actions` audit row,
and emails org admins. The dashboard reads persisted rows — it never recomputes.

## The detection (no ML — SQL function `cost_anomaly_scan`, migration `034`)

`cost_anomaly_scan(p_org_id, p_target_date, p_lookback_days default 30)` returns one
jsonb blob, aggregating over the `(clerk_org_id, started_at)` range scan (same
philosophy as [analytics](07-analytics.md) / [forecast](17-cost-forecast.md)):

- **`spend_usd`** — total spend on `p_target_date` (UTC day).
- **`baseline_avg_usd`** — a **dense** calendar-day average over the
  `p_lookback_days` ending the day before the target: `sum(daily spend) /
  p_lookback_days`, so quiet days count as real $0 (not gaps). This deliberately
  *lowers* the baseline for sporadic orgs, so the min-spend floor + min-days guards
  (below) do the false-positive suppression.
- **`ratio`** — `spend_usd / baseline_avg_usd` (null when baseline is 0) — the
  "N× normal" figure.
- **`days_with_data`** — days in the window with spend > 0 (a history/confidence signal).
- **`by_provider` / `by_model`** — the flagged day's breakdown (top 10 models).

Null `cost_usd` coalesces to 0 (matches the [billing](08-billing.md) rule). The
function is **threshold-agnostic** — the multiplier/floor/min-days comparison lives
in the sweep, keeping it reusable.

## Settings (in `org_budgets`, migration `034`)

Read via `getAnomalyConfig` (sweep) and `getBudgetSettings` (dashboard):
- **`anomaly_enabled`** (bool, default false) — master toggle for the org.
- **`anomaly_threshold_multiplier`** (numeric, default 3) — flag a day at ≥ N×
  the baseline.
- **`anomaly_min_daily_spend_usd`** (numeric, default 1) — floor; never flag a day
  spending below this (suppresses noise for tiny-spend orgs).

Configure on the **Cost Governance** page (`/dashboard/cost-governance` → Anomaly
detection section).

## Guards (all must hold to flag) — `src/services/cost-anomaly.service.ts`

1. `baseline_avg_usd > 0` (otherwise the ratio is undefined),
2. `days_with_data >= ANOMALY_MIN_DAYS_WITH_DATA` (skip new/sporadic orgs),
3. `spend_usd >= anomaly_min_daily_spend_usd` (absolute floor),
4. `ratio >= anomaly_threshold_multiplier` (the spike test).

## Persistence (migration `034`)

- **`cost_anomalies`** — `(clerk_org_id, anomaly_date)` PK. Stores `spend_usd`,
  `baseline_avg_usd`, `ratio`, `threshold_multiplier`, `lookback_days`,
  `days_with_data`, and `breakdown` (`{ by_provider, by_model }`). Upserted per day
  (idempotent re-runs); retained as history. Read by the dashboard.
- **`budget_actions.action`** gains `anomaly_detected` (shares the audit trail /
  "Recent Alerts" widget).

## Deduplication & idempotency

**At most one anomaly per organization per evaluated UTC day.** The daily sweep is
fully idempotent — a same-day re-run (manual, overlapping tick, or restart) produces
**no duplicate anomaly record, no duplicate `budget_actions` row, and no duplicate
email**. Three layers enforce this:

1. **DB uniqueness** — the `(clerk_org_id, anomaly_date)` primary key. The write is
   an upsert on that key, so a second run updates the row in place; it can never
   insert a duplicate.
2. **Detect-once side effects** — before upserting, the sweep reads whether a row
   already exists for the day (`alreadyExisted`). The `anomaly_detected` audit row
   and the admin email fire **only when `!alreadyExisted`**. On a re-run the upsert
   still refreshes the numbers, but both side effects are skipped.
3. **Single-instance constraint** — the `alreadyExisted` check is a read-then-write,
   **not** cross-instance atomic (unlike `increment_org_spend`). Enable the sweep on
   exactly one instance so two nodes can't both pass the check before either writes.

This mirrors the `budget_periods.forecast_alerts_sent` / `alerts_sent` dedup
philosophy of Cost Governance / Forecast.

## The sweep (`src/services/cost-anomaly.service.ts`)

`runAnomalySweep()` — iterates `organizations`; per org reads `getAnomalyConfig`
(skips when disabled), calls `cost_anomaly_scan` for the previous complete UTC day,
applies the guards, and on a flag upserts `cost_anomalies`. For a **new** anomaly it
records `anomaly_detected` (`recordBudgetAction`) and emails admins once
(`getOrgAdminEmails` + `sendBudgetAlertEmail`, reusing the budget alert path).
Best-effort throughout — one org's failure is isolated and counted; email never
blocks persistence.

## Scheduling (`src/jobs/anomaly-cron.ts`)

In-process **node-cron**, started in `src/index.ts` after the pricing cache loads and
stopped on shutdown. Disabled unless `ANOMALY_SWEEP_ENABLED=true`. An in-flight guard
prevents overlapping runs.

⚠️ **Single-instance only** (see Deduplication above). Enable on exactly one instance.

## API + dashboard (frontend)

- `GET /budgets` (backend, `requireOrg`) returns `data.recentAnomalies` alongside
  `settings` / `status` / `recentActions` (from `listRecentAnomalies`).
- The Cost Governance page's **Anomaly detection** section holds the settings
  (toggle + multiplier + min-spend, saved via the existing `PUT /budgets`) and a
  **Detected anomalies** feed rendered from `recentAnomalies`.
- The **main dashboard** (`app/dashboard/page.tsx`) renders a compact
  `AnomalyWidget` (an `anomalySlot` on `AnalyticsOverview`, sibling to the budget
  widget) that surfaces the most recent anomaly ("AI spending increased 23× vs
  normal") and links to the Cost Governance page. It returns null when there are no
  recent anomalies, so the dashboard stays clean.

## Environment

- `ANOMALY_SWEEP_ENABLED` (default `false`), `ANOMALY_SWEEP_CRON` (default
  `30 6 * * *`, UTC — just after the forecast sweep), `ANOMALY_LOOKBACK_DAYS`
  (default 30), `ANOMALY_MIN_DAYS_WITH_DATA` (default 7).

## Edge cases

- **No / thin history** (`days_with_data < min`) → never flagged; a brand-new org
  can't produce a false spike.
- **Zero baseline** → ratio undefined → not flagged.
- **Tiny-spend day** below the floor → not flagged even at a high ratio.
- **Missed run** → the day is simply not evaluated; there is no backfill (anomaly
  alerts are only useful promptly). `request_logs` remains the source of truth.
- **Org with no budget** → anomaly detection still works; it doesn't require
  `enabled` or `monthly_limit_usd`.
