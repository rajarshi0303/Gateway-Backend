# Cost Governance — Organization Budgets

V1 of cost governance: organization-level monthly budgets with enforcement,
threshold alert emails, and dashboard visibility. Project- and API-key-level
budgets are out of scope.

> Related read-only tooling in the same dashboard area:
> [Cost Forecast](17-cost-forecast.md), [Cost Anomaly Detection](20-cost-anomaly.md),
> and the [What-If Cost Calculator](21-whatif-calculator.md) (simulate a
> model swap's savings from historical logs).

## Mental model

Each org optionally has a **monthly budget** (USD). The gateway tracks recorded
spend for the current billing period in a dedicated table and enforces the budget
**before routing** on every request, using a fast single-row lookup — never an
aggregation over `request_logs`. After a successful provider response, the
request's actual cost (from the pricing engine) is added to the org's spend
**atomically**, and any newly-crossed alert thresholds are emailed to org admins.
`request_logs` remains the source of truth for historical reporting and
reconciliation.

## Data model (migrations `024`, `025`)

- **`org_budgets`** — per-org config (singleton). `enabled`, `monthly_limit_usd`,
  `enforcement_policy` (`notify_only` | `hard_stop` | `fallback_model`),
  `alert_thresholds` (int[], default `{80,90,100}`), `fallback_provider` /
  `fallback_model`. Read on the hot path via the 60s-cached `getActiveBudget`
  (null → enforcement skipped entirely, mirroring guardrails). Migration `034` adds
  `anomaly_enabled` / `anomaly_threshold_multiplier` / `anomaly_min_daily_spend_usd`
  — [Cost Anomaly Detection](20-cost-anomaly.md) config, independent of the monthly
  limit and read off the hot path by the daily anomaly sweep.
- **`budget_periods`** — `(clerk_org_id, period_start)` PK, `spend_usd`,
  `alerts_sent` (jsonb array of thresholds already alerted this period),
  `over_budget`. `period_start` is the first day of the calendar month (UTC). A
  new month lazily creates a fresh row — historical rows are never modified.
  Migration `027` adds `forecast_alerts_sent` (sibling dedup array used by the
  forecast sweep, see [Cost Forecast](17-cost-forecast.md)).
- **`budget_actions`** — audit trail (`alert_sent` | `fallback_applied` |
  `request_blocked` | `forecast_alert` | `anomaly_detected`), powers the dashboard
  "Recent Alerts" widget. `forecast_alert` is added by the forecast sweep (migration
  `027`); `anomaly_detected` by the anomaly sweep (migration `034`, see
  [Cost Anomaly Detection](20-cost-anomaly.md)).
- **`request_logs`** gains `budget_limit_usd`, `budget_usage_percent`,
  `budget_policy`, `budget_action` (all null for orgs without budgets enabled).
- **RPC `increment_org_spend(...)`** — atomically adds a request's cost to the
  current period and returns the new spend, thresholds crossed by THIS call, and
  the over-budget flag. The upsert holds a row lock to commit, so concurrent
  requests for the same org serialize: no lost updates, and each threshold alerts
  exactly once per period.

## Request path (`src/routes/openai-proxy.route.ts`)

```
Auth → Safety guardrails → BUDGET CHECK → Routing → Provider call →
  Actual cost (pricing.ts) → Send response → Update spend + alerts (background) → Log request
```

- **Budget check (before routing).** `getActiveBudget` + `getCurrentPeriodSpend`.
  Enforcement is based on the org's *recorded* spend (prior requests), so the
  request that tips the org over budget is allowed; later requests are
  blocked/rerouted.
  - `hard_stop` → `403 budget_exceeded`, records `request_blocked`.
  - `fallback_model` → `resolveBudgetFallback` validates the configured target
    against the org's configured providers (`getConfiguredProviders`) and the
    adapter registry (`selectAdapter`); on success it pins that provider/model and
    short-circuits intelligent routing (`fallback_applied`). If no valid fallback
    is available, the request is allowed through (notify-only behavior).
  - `notify_only` → always allowed; threshold alerts come from the spend updater.
- **Spend update (after success, background).** `recordSpendInBackground` →
  `recordSpendAndAlerts` calls the RPC with the same `cost_usd` the caller
  received, records a `budget_actions` row per newly-crossed threshold, and emails
  org admins. Scheduled via the same `runBackgroundTask` mechanism as request
  logging, so it never adds request latency.

## Services

- `src/services/budget.service.ts` — config cache + invalidate, current-period
  spend read, fallback resolution, the atomic spend/alert recorder, and dashboard
  CRUD. Mirrors `guardrails.service.ts`.
- `src/services/email.service.ts` — Resend wrapper. Best-effort: no-op when
  `RESEND_API_KEY` / `RESEND_FROM_EMAIL` are unset, swallows send errors.
  **Budget enforcement never depends on email delivery.**
- `src/services/org-admins.service.ts` — admin emails via `clerkClient`
  (`org:admin` role). Best-effort.

## API (`src/routes/budgets.route.ts`, mounted at `/budgets`)

- `GET /budgets` → `{ settings, status, recentActions }` for the dashboard.
- `PUT /budgets` → validates with `budgetConfigSchema` (and the fallback model
  against the routing catalog), upserts, invalidates the hot-path cache.

## Environment

- `RESEND_API_KEY`, `RESEND_FROM_EMAIL` — optional; budget emails are disabled
  when either is absent.

## Edge cases

- **Monthly reset** is key-based — no cron, no history mutation.
- **Dropped background spend write** (extreme DB backpressure) → `request_logs`
  remains the reconciliation source of truth.
- **Budgets disabled** → zero added latency on the request path.

## Logging (control-plane `/budgets`)

Dashboard route logs **config mutations only** (see [18-logging.md](18-logging.md)):

| Event | Step | Level | Fields |
|---|---|---|---|
| Config updated | `[budget]` | INFO | `userId`, `enabled`, `limitUsd`, `policy` |

GET status/settings and expected 4xx responses are omitted.

At inference time, the proxy emits `[budget]` evaluate/enforce lines; spend
threshold crossings and alert emails log in `budget.service.ts`. Hot-path read
failures log `[budget] ERROR` (fails open). `budget_actions` rows provide the
dashboard audit trail for blocks, fallbacks, and alerts.
