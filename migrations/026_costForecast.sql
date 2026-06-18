-- =========================================
-- cost_forecast — project an org's month-end AI spend from request_logs.
--
-- A STABLE, read-only function (no writes) that the daily forecast sweep calls
-- once per active org. Mirrors the analytics philosophy: aggregate entirely in
-- Postgres over the (clerk_org_id, started_at) range scan and return one JSON
-- blob (see documentation/07-analytics.md).
--
-- Two projections are computed:
--   run-rate — flat extrapolation: (spend so far / days elapsed) * days in month.
--              The dependable floor; used when history is thin.
--   trend    — least-squares regression over a dense trailing daily-spend series
--              (gap days count as $0), extrapolated across the remaining days of
--              the month. Chosen over run-rate only when there is enough history.
--
-- Provider/model breakdowns distribute the chosen org projection proportionally
-- to each group's spend-to-date, so the parts always sum to the org total.
--
-- The function is budget-agnostic: budget comparison, threshold cross-dates and
-- alerting live in the sweep (cost-forecast.service.ts), keeping this reusable.
--
-- p_org_id is the tenant boundary and is always supplied server-side by the
-- sweep — never from client input.
-- =========================================
create or replace function public.cost_forecast(
  p_org_id        text,
  p_period_start  date,
  p_lookback_days int default 30
)
returns jsonb
language plpgsql
stable
as $$
declare
  v_today           date        := (now() at time zone 'utc')::date;
  v_month_start     date        := date_trunc('month', p_period_start)::date;
  v_period_end      date        := (date_trunc('month', p_period_start) + interval '1 month')::date; -- exclusive
  v_period_start_ts timestamptz := v_month_start::timestamp at time zone 'utc';
  v_period_end_ts   timestamptz := v_period_end::timestamp at time zone 'utc';
  v_days_in_month   int         := v_period_end - v_month_start;
  v_days_elapsed    int         := greatest(1, least(v_today, v_period_end - 1) - v_month_start + 1);
  v_lookback_start  date        := v_today - (greatest(1, p_lookback_days) - 1);
  v_spend           numeric     := 0;
  v_daily_avg       numeric     := 0;
  v_runrate         numeric     := 0;
  v_trend           numeric     := 0;
  v_slope           double precision;
  v_intercept       double precision;
  v_r2              double precision;
  v_days_with_data  int         := 0;
  v_confidence      text;
  v_method          text;
  v_chosen          numeric;
  v_scale           numeric;
  v_by_provider     jsonb;
  v_by_model        jsonb;
begin
  -- Spend so far in the current billing period. Null cost_usd (un-priced models /
  -- errored requests) coalesces to 0, matching the billing "not calculated" rule.
  select coalesce(sum(coalesce(cost_usd, 0)), 0)
    into v_spend
  from public.request_logs
  where clerk_org_id = p_org_id
    and started_at >= v_period_start_ts
    and started_at <  v_period_end_ts;

  v_daily_avg := v_spend / v_days_elapsed;
  v_runrate   := v_daily_avg * v_days_in_month;

  -- Trailing daily-spend regression over a DENSE day series so quiet days are
  -- real $0 observations (not gaps). x = days since the lookback window start.
  with days as (
    select g::date as d, (g::date - v_lookback_start) as x
    from generate_series(v_lookback_start, v_today, interval '1 day') g
  ),
  daily as (
    select d.x,
           coalesce(sum(coalesce(rl.cost_usd, 0)), 0)      as y,
           coalesce(sum(coalesce(rl.cost_usd, 0)), 0) > 0  as has_data
    from days d
    left join public.request_logs rl
      on  rl.clerk_org_id = p_org_id
      and rl.started_at >= (d.d::timestamp at time zone 'utc')
      and rl.started_at <  ((d.d + 1)::timestamp at time zone 'utc')
    group by d.x
  )
  select regr_slope(y, x), regr_intercept(y, x), regr_r2(y, x),
         count(*) filter (where has_data)
    into v_slope, v_intercept, v_r2, v_days_with_data
  from daily;

  -- Confidence from history depth + regression fit.
  if v_days_with_data >= 14 and coalesce(v_r2, 0) >= 0.5 then
    v_confidence := 'high';
  elsif v_days_with_data >= 7 then
    v_confidence := 'medium';
  else
    v_confidence := 'low';
  end if;

  -- Trend = spend so far + predicted spend for each remaining day (clamped ≥ 0),
  -- then clamped to never fall below what's already been spent.
  if v_slope is not null and v_days_elapsed > 1 and v_today < v_period_end - 1 then
    select v_spend + coalesce(
             sum(greatest(0, v_intercept + v_slope * (fd::date - v_lookback_start))), 0)
      into v_trend
    from generate_series(v_today + 1, v_period_end - 1, interval '1 day') fd;
    v_trend := greatest(v_trend, v_spend);
  else
    v_trend := v_runrate;
  end if;

  -- Pick trend only with enough history and a fitted slope; else the run-rate floor.
  if v_confidence in ('high', 'medium') and v_slope is not null and v_days_elapsed > 1 then
    v_method := 'trend';
    v_chosen := v_trend;
  else
    v_method := 'runrate';
    v_chosen := v_runrate;
  end if;

  -- Scale to distribute the org projection across groups (parts sum to the whole).
  v_scale := case when v_spend > 0 then v_chosen / v_spend else 0 end;

  select coalesce(jsonb_agg(
           jsonb_build_object(
             'provider',         t.provider,
             'spend_to_date',    round(t.spend, 6),
             'projected_chosen', round(t.spend * v_scale, 6))
           order by t.spend desc), '[]'::jsonb)
    into v_by_provider
  from (
    select provider, coalesce(sum(coalesce(cost_usd, 0)), 0) as spend
    from public.request_logs
    where clerk_org_id = p_org_id
      and started_at >= v_period_start_ts
      and started_at <  v_period_end_ts
    group by provider
  ) t;

  select coalesce(jsonb_agg(m.obj), '[]'::jsonb)
    into v_by_model
  from (
    select jsonb_build_object(
             'model',            model,
             'spend_to_date',    round(spend, 6),
             'projected_chosen', round(spend * v_scale, 6)) as obj
    from (
      select model, coalesce(sum(coalesce(cost_usd, 0)), 0) as spend
      from public.request_logs
      where clerk_org_id = p_org_id
        and started_at >= v_period_start_ts
        and started_at <  v_period_end_ts
      group by model
      order by spend desc
      limit 10
    ) top_models
  ) m;

  return jsonb_build_object(
    'period_start',      v_month_start,
    'spend_to_date',     round(v_spend, 6),
    'days_elapsed',      v_days_elapsed,
    'days_in_month',     v_days_in_month,
    'daily_avg',         round(v_daily_avg, 6),
    'projected_runrate', round(v_runrate, 6),
    'projected_trend',   round(v_trend, 6),
    'projected_chosen',  round(v_chosen, 6),
    'method',            v_method,
    'confidence',        v_confidence,
    'by_provider',       v_by_provider,
    'by_model',          v_by_model
  );
end;
$$;
