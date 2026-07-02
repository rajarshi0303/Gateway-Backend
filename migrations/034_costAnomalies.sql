-- =========================================
-- Cost Anomaly Detection — catch sudden daily-spend spikes.
--
-- Cost Governance (migration 024) answers "are we over our monthly limit?"; this
-- catches a sudden jump — e.g. a typical ~$18/day org spending $420 today (23x).
--
-- Four changes, all extending Cost Governance V1 (migration 024) and mirroring the
-- Cost Forecast design (migrations 026/027):
--   org_budgets                — three per-org config columns (anomaly detection is
--                                configured alongside budgets but works even when no
--                                monthly limit is set).
--   cost_anomalies             — one row per org per evaluated day; the dashboard's
--                                read source. Written by the daily anomaly sweep
--                                (cost-anomaly.service.ts).
--   budget_actions.action      — add 'anomaly_detected' so an anomaly shares the
--                                existing audit trail / "Recent Alerts" widget.
--   cost_anomaly_scan(...)     — STABLE read-only function that aggregates a target
--                                day's spend and the trailing baseline from
--                                request_logs (mirrors cost_forecast()).
-- =========================================

-- -----------------------------------------
-- org_budgets: per-org anomaly detection config. Read by the daily sweep; not on
-- the request hot path. Independent of `enabled`/monthly_limit_usd — an org can run
-- anomaly detection without setting a monthly budget.
--
--   anomaly_threshold_multiplier — flag a day when its spend >= N x the trailing
--                                  calendar-day average (default 3x).
--   anomaly_min_daily_spend_usd  — floor: never flag a day spending below this
--                                  (suppresses noise for tiny-spend orgs).
-- -----------------------------------------
alter table public.org_budgets
  add column if not exists anomaly_enabled boolean not null default false;

alter table public.org_budgets
  add column if not exists anomaly_threshold_multiplier numeric(6, 2) not null default 3;

alter table public.org_budgets
  add column if not exists anomaly_min_daily_spend_usd numeric(12, 2) not null default 1;

-- -----------------------------------------
-- cost_anomalies (one row per org per evaluated UTC day). anomaly_date is the day
-- that was flagged (the previous complete UTC day at sweep time). The dashboard
-- reads the most recent rows per org. Rows are upserted by the sweep — the
-- (clerk_org_id, anomaly_date) primary key guarantees at most one anomaly per org
-- per day, so a same-day re-run refreshes the row in place rather than duplicating
-- it (see the idempotency note in cost-anomaly.service.ts).
--
--   spend_usd            — the flagged day's total spend.
--   baseline_avg_usd     — trailing calendar-day average (quiet days count as $0).
--   ratio                — spend_usd / baseline_avg_usd (the "Nx normal" figure).
--   threshold_multiplier — the org's configured multiplier at detection time.
--   lookback_days        — window used for the baseline.
--   days_with_data       — days in the window with spend > 0 (confidence signal).
--   breakdown            — { by_provider:[...], by_model:[...] } for the flagged day.
-- -----------------------------------------
create table if not exists public.cost_anomalies (
  clerk_org_id          text          not null references public.organizations(clerk_org_id) on delete cascade,
  anomaly_date          date          not null,                 -- the flagged UTC day
  spend_usd             numeric(14, 6) not null default 0,
  baseline_avg_usd      numeric(14, 6) not null default 0,
  ratio                 numeric(10, 2),
  threshold_multiplier  numeric(6, 2) not null,
  lookback_days         int           not null,
  days_with_data        int           not null default 0,
  breakdown             jsonb         not null default '{}'::jsonb,
  created_at            timestamptz   not null default now(),
  primary key (clerk_org_id, anomaly_date)
);

-- Most-recent-anomaly-first lookup per org (the dashboard read).
create index if not exists cost_anomalies_org_date_idx
  on public.cost_anomalies (clerk_org_id, anomaly_date desc);

alter table public.cost_anomalies enable row level security;

-- -----------------------------------------
-- budget_actions: allow the 'anomaly_detected' action. The CHECK was recreated in
-- migration 027 to add 'forecast_alert'; drop and recreate again with the new value.
-- -----------------------------------------
alter table public.budget_actions
  drop constraint if exists budget_actions_action_check;

alter table public.budget_actions
  add constraint budget_actions_action_check
  check (action in ('alert_sent', 'fallback_applied', 'request_blocked', 'forecast_alert', 'anomaly_detected'));

-- -----------------------------------------
-- cost_anomaly_scan — aggregate a target day's spend and its trailing baseline for
-- one org. STABLE, read-only (no writes), called once per enabled org by the daily
-- sweep. Mirrors cost_forecast(): aggregates entirely in Postgres over the
-- (clerk_org_id, started_at) range scan and returns one JSON blob.
--
-- The baseline is a DENSE calendar-day average over the p_lookback_days ending the
-- day BEFORE p_target_date: sum(daily spend) / p_lookback_days, so quiet days are
-- real $0 observations (not gaps) — matching cost_forecast()'s daily series.
--
-- The function is threshold-agnostic: the multiplier / min-spend / min-days
-- comparison lives in the sweep (cost-anomaly.service.ts), keeping this reusable.
--
-- p_org_id is the tenant boundary and is always supplied server-side by the sweep —
-- never from client input.
-- -----------------------------------------
create or replace function public.cost_anomaly_scan(
  p_org_id        text,
  p_target_date   date,
  p_lookback_days int default 30
)
returns jsonb
language plpgsql
stable
as $$
declare
  v_lookback        int         := greatest(1, p_lookback_days);
  v_target_start_ts timestamptz := p_target_date::timestamp at time zone 'utc';
  v_target_end_ts   timestamptz := (p_target_date + 1)::timestamp at time zone 'utc';
  v_base_start      date        := p_target_date - v_lookback;   -- inclusive first baseline day
  v_base_end        date        := p_target_date - 1;            -- inclusive last baseline day
  v_spend           numeric     := 0;
  v_base_total      numeric     := 0;
  v_baseline_avg    numeric     := 0;
  v_days_with_data  int         := 0;
  v_ratio           numeric;
  v_by_provider     jsonb;
  v_by_model        jsonb;
begin
  -- Target day's spend. Null cost_usd (un-priced / errored requests) coalesces to 0,
  -- matching the billing "not calculated" rule.
  select coalesce(sum(coalesce(cost_usd, 0)), 0)
    into v_spend
  from public.request_logs
  where clerk_org_id = p_org_id
    and started_at >= v_target_start_ts
    and started_at <  v_target_end_ts;

  -- Trailing baseline over a DENSE day series (quiet days = $0). Divide the total by
  -- the full window length so the average reflects calendar days, not active days.
  with days as (
    select g::date as d
    from generate_series(v_base_start, v_base_end, interval '1 day') g
  ),
  daily as (
    select coalesce(sum(coalesce(rl.cost_usd, 0)), 0) as y
    from days d
    left join public.request_logs rl
      on  rl.clerk_org_id = p_org_id
      and rl.started_at >= (d.d::timestamp at time zone 'utc')
      and rl.started_at <  ((d.d + 1)::timestamp at time zone 'utc')
    group by d.d
  )
  select coalesce(sum(y), 0), count(*) filter (where y > 0)
    into v_base_total, v_days_with_data
  from daily;

  v_baseline_avg := v_base_total / v_lookback;
  v_ratio := case when v_baseline_avg > 0 then round(v_spend / v_baseline_avg, 2) else null end;

  -- Per-provider / per-model breakdown for the flagged day (top 10 models).
  select coalesce(jsonb_agg(
           jsonb_build_object('provider', t.provider, 'spend_usd', round(t.spend, 6))
           order by t.spend desc), '[]'::jsonb)
    into v_by_provider
  from (
    select provider, coalesce(sum(coalesce(cost_usd, 0)), 0) as spend
    from public.request_logs
    where clerk_org_id = p_org_id
      and started_at >= v_target_start_ts
      and started_at <  v_target_end_ts
    group by provider
  ) t;

  select coalesce(jsonb_agg(m.obj), '[]'::jsonb)
    into v_by_model
  from (
    select jsonb_build_object('model', model, 'spend_usd', round(spend, 6)) as obj
    from (
      select model, coalesce(sum(coalesce(cost_usd, 0)), 0) as spend
      from public.request_logs
      where clerk_org_id = p_org_id
        and started_at >= v_target_start_ts
        and started_at <  v_target_end_ts
      group by model
      order by spend desc
      limit 10
    ) top_models
  ) m;

  return jsonb_build_object(
    'target_date',      p_target_date,
    'spend_usd',        round(v_spend, 6),
    'baseline_avg_usd', round(v_baseline_avg, 6),
    'ratio',            v_ratio,
    'lookback_days',    v_lookback,
    'days_with_data',   v_days_with_data,
    'by_provider',      v_by_provider,
    'by_model',         v_by_model
  );
end;
$$;
