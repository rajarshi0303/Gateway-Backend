-- =========================================
-- request_logs: analytics overview aggregation (read-only, server-only)
--
-- A single STABLE function that powers the dashboard overview. It does ALL of
-- the aggregation (KPIs + time-series + provider/model breakdowns) in one
-- round trip so the browser never pulls raw rows — it only ever receives the
-- small JSON shape this returns, no matter how large request_logs grows.
--
-- The only row filter is (clerk_org_id, started_at range), which is served by
-- the existing request_logs_org_started_idx (clerk_org_id, started_at desc)
-- as a bounded range scan. The provider/model GROUP BYs run over that already-
-- filtered, in-range set, so no new index is required.
--
-- Args:
--   p_org_id — caller's Clerk org id. Supplied server-side from the verified
--     Clerk session (see app/api/analytics/route.ts); never client-supplied.
--   p_from / p_to — half-open [from, to) window in UTC.
--   p_bucket — date_trunc unit for the time series. The route only ever passes
--     'hour' (24h range) or 'day' (7d/30d/90d) — kept as a guarded text arg
--     rather than an enum so the route owns the policy.
--
-- Null cost_usd (un-priced calls) is coalesced to 0, matching the request-logs
-- table's "not calculated" semantics. The model breakdown is capped at the top
-- 10 by request volume (surfaced as "Top models" in the UI).
-- =========================================
create or replace function public.analytics_overview(
  p_org_id text,
  p_from timestamptz,
  p_to timestamptz,
  p_bucket text
) returns jsonb
language sql
stable
as $$
  with logs as (
    select status, provider, model, cost_usd, latency_ms, total_tokens, started_at
    from public.request_logs
    where clerk_org_id = p_org_id
      and started_at >= p_from
      and started_at < p_to
  ),
  summary as (
    select
      count(*)::bigint                                   as total_requests,
      coalesce(sum(cost_usd), 0)                         as total_cost,
      coalesce(avg(latency_ms), 0)                       as avg_latency,
      coalesce(sum(total_tokens), 0)::bigint             as total_tokens,
      count(*) filter (where status = 'error')::bigint   as error_count
    from logs
  ),
  timeseries as (
    select
      date_trunc(p_bucket, started_at)                   as bucket,
      count(*)::bigint                                   as requests,
      coalesce(sum(cost_usd), 0)                         as cost,
      coalesce(avg(latency_ms), 0)                       as avg_latency,
      coalesce(sum(total_tokens), 0)::bigint             as tokens,
      count(*) filter (where status = 'error')::bigint   as errors
    from logs
    group by 1
    order by 1
  ),
  providers as (
    select
      provider,
      count(*)::bigint              as requests,
      coalesce(sum(cost_usd), 0)    as cost
    from logs
    group by provider
    order by requests desc
  ),
  models as (
    select
      model,
      count(*)::bigint                       as requests,
      coalesce(sum(total_tokens), 0)::bigint as tokens,
      coalesce(sum(cost_usd), 0)             as cost
    from logs
    group by model
    order by requests desc
    limit 10
  )
  select jsonb_build_object(
    'summary',    (select to_jsonb(s) from summary s),
    'timeseries', coalesce((select jsonb_agg(t) from timeseries t), '[]'::jsonb),
    'providers',  coalesce((select jsonb_agg(p) from providers p), '[]'::jsonb),
    'models',     coalesce((select jsonb_agg(m) from models m), '[]'::jsonb)
  );
$$;
