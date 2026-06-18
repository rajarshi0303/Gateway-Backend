-- =========================================
-- Cost Forecast persistence (Cost Prediction).
--
-- Three changes, all extending Cost Governance V1 (migration 024):
--   cost_forecasts            — one daily snapshot per org, the dashboard's read
--                               source. Written by the daily forecast sweep
--                               (cost-forecast.service.ts) from cost_forecast().
--   budget_actions.action     — add 'forecast_alert' to the allowed actions so a
--                               projected-overage alert shares the existing audit
--                               trail / "Recent Alerts" widget.
--   budget_periods            — add forecast_alerts_sent for per-period dedup, so
--                               each projected threshold alerts at most once per
--                               month (mirrors alerts_sent for actual-spend alerts).
-- =========================================

-- -----------------------------------------
-- cost_forecasts (one row per org per snapshot day). snapshot_date is the UTC
-- date the sweep ran. The dashboard reads the most recent row per org. Rows are
-- upserted by the sweep (idempotent if it runs twice in a day) and retained as
-- history for forecast-accuracy review. Budget-relative columns are NULL when the
-- org has no enabled budget (the spend projection is still recorded).
--
--   *_chosen            — the projection actually surfaced (trend or runrate).
--   method / confidence — which projection was chosen and how trustworthy it is.
--   forecast_cross_dates— { "<threshold>": "YYYY-MM-DD" } estimated date each
--                         budget threshold is projected to be crossed.
--   breakdown           — { by_provider:[...], by_model:[...] } from cost_forecast.
-- -----------------------------------------
create table if not exists public.cost_forecasts (
  clerk_org_id            text          not null references public.organizations(clerk_org_id) on delete cascade,
  snapshot_date           date          not null,                 -- UTC date the sweep ran
  period_start            date          not null,                 -- first day of the forecast's billing month (UTC)
  spend_to_date           numeric(14, 6) not null default 0,
  projected_eom_runrate   numeric(14, 6),
  projected_eom_trend     numeric(14, 6),
  projected_eom_chosen    numeric(14, 6),
  daily_avg               numeric(14, 6),
  method                  text,                                   -- 'runrate' | 'trend'
  confidence              text,                                   -- 'low' | 'medium' | 'high'
  monthly_limit_usd       numeric(12, 2),                         -- null when no budget enabled
  projected_pct_of_budget numeric(6, 2),
  projected_overage_usd   numeric(14, 6),
  forecast_cross_dates    jsonb         not null default '{}'::jsonb,
  breakdown               jsonb         not null default '{}'::jsonb,
  created_at              timestamptz   not null default now(),
  primary key (clerk_org_id, snapshot_date)
);

-- Most-recent-snapshot-first lookup per org (the dashboard read).
create index if not exists cost_forecasts_org_date_idx
  on public.cost_forecasts (clerk_org_id, snapshot_date desc);

alter table public.cost_forecasts enable row level security;

-- -----------------------------------------
-- budget_actions: allow the 'forecast_alert' action. The CHECK was created inline
-- in migration 024 with the default name budget_actions_action_check; drop and
-- recreate it with the added value.
-- -----------------------------------------
alter table public.budget_actions
  drop constraint if exists budget_actions_action_check;

alter table public.budget_actions
  add constraint budget_actions_action_check
  check (action in ('alert_sent', 'fallback_applied', 'request_blocked', 'forecast_alert'));

-- -----------------------------------------
-- budget_periods: per-period forecast-alert dedup. Sibling to alerts_sent (which
-- dedups actual-spend alerts); this dedups projected-overage alerts so a forecast
-- threshold fires at most once per billing period. JSONB array of threshold
-- percentages already alerted, e.g. [80, 100]. Defaults to empty so existing rows
-- remain valid without backfill.
-- -----------------------------------------
alter table public.budget_periods
  add column if not exists forecast_alerts_sent jsonb not null default '[]'::jsonb;
