-- =========================================
-- request_logs: extend analytics_overview with higher-value breakdowns.
--
-- Evolves the function from migration 016 (create-or-replace; functions can't
-- be ALTERed in place) to additionally return:
--   summary.total_input_tokens / summary.cached_tokens — cache-savings inputs.
--     Cache hit rate = cached_tokens / total_input_tokens, computed client-side.
--   errors      — request counts grouped by normalized error_type (status='error').
--   by_env      — requests/cost/tokens grouped by metadata->>'env'.
--   by_feature  — requests/cost/tokens grouped by metadata->>'feature'.
--
-- Same single-round-trip, single-index-scan shape as 016: only filter is
-- (clerk_org_id, started_at range); every breakdown runs over that in-range set.
-- Untagged rows (no env/feature) bucket under '(unset)' so users see the volume
-- they haven't labelled rather than silently dropping it.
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
    select
      status, provider, model, cost_usd, latency_ms,
      input_tokens, total_tokens, cached_input_tokens,
      error_type, metadata, started_at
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
      count(*) filter (where status = 'error')::bigint   as error_count,
      coalesce(sum(input_tokens), 0)::bigint             as total_input_tokens,
      coalesce(sum(cached_input_tokens), 0)::bigint      as cached_tokens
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
    select provider, count(*)::bigint as requests, coalesce(sum(cost_usd), 0) as cost
    from logs group by provider order by requests desc
  ),
  models as (
    select model, count(*)::bigint as requests,
           coalesce(sum(total_tokens), 0)::bigint as tokens,
           coalesce(sum(cost_usd), 0) as cost
    from logs group by model order by requests desc limit 10
  ),
  errors as (
    select coalesce(error_type, 'unknown') as error_type, count(*)::bigint as requests
    from logs where status = 'error' group by 1 order by requests desc
  ),
  by_env as (
    select coalesce(nullif(metadata->>'env', ''), '(unset)') as key,
           count(*)::bigint as requests,
           coalesce(sum(cost_usd), 0) as cost,
           coalesce(sum(total_tokens), 0)::bigint as tokens
    from logs group by 1 order by cost desc
  ),
  by_feature as (
    select coalesce(nullif(metadata->>'feature', ''), '(unset)') as key,
           count(*)::bigint as requests,
           coalesce(sum(cost_usd), 0) as cost,
           coalesce(sum(total_tokens), 0)::bigint as tokens
    from logs group by 1 order by cost desc limit 10
  )
  select jsonb_build_object(
    'summary',    (select to_jsonb(s) from summary s),
    'timeseries', coalesce((select jsonb_agg(t) from timeseries t), '[]'::jsonb),
    'providers',  coalesce((select jsonb_agg(p) from providers p), '[]'::jsonb),
    'models',     coalesce((select jsonb_agg(m) from models m), '[]'::jsonb),
    'errors',     coalesce((select jsonb_agg(e) from errors e), '[]'::jsonb),
    'by_env',     coalesce((select jsonb_agg(en) from by_env en), '[]'::jsonb),
    'by_feature', coalesce((select jsonb_agg(f) from by_feature f), '[]'::jsonb)
  );
$$;
