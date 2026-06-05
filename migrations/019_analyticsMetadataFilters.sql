-- =========================================
-- request_logs: dashboard-wide metadata cost attribution + filtering.
--
-- Evolves analytics_overview (016→017→018→019). The arg list changes (4 → 8),
-- so the old signature is dropped first — create-or-replace can't change it in
-- place, it would just leave a stale 4-arg overload behind.
--
-- New optional filters (NULL = no filter), applied to EVERY metric so the whole
-- dashboard re-scopes to the slice:
--   p_provider / p_model — equality (btree-friendly).
--   p_env / p_feature    — jsonb containment so the metadata GIN index can help.
--
-- Two row sets:
--   ranged — org + date range only. Drives `facets` (the values each filter
--     dropdown can offer) so the dropdowns stay fully populated even while a
--     filter is active.
--   logs   — ranged + the active filters. Drives every aggregate.
--
-- headroom stays "current state" (last hour, range-independent) and honours only
-- the provider/model filters, since env/feature don't define a rate-limit window.
-- =========================================
drop function if exists public.analytics_overview(text, timestamptz, timestamptz, text);

create or replace function public.analytics_overview(
  p_org_id text,
  p_from timestamptz,
  p_to timestamptz,
  p_bucket text,
  p_provider text default null,
  p_model text default null,
  p_env text default null,
  p_feature text default null
) returns jsonb
language sql
stable
as $$
  with ranged as (
    select
      status, provider, model, cost_usd, latency_ms,
      input_tokens, total_tokens, cached_input_tokens,
      error_type, provider_status_code, metadata, started_at
    from public.request_logs
    where clerk_org_id = p_org_id
      and started_at >= p_from
      and started_at < p_to
  ),
  logs as (
    select * from ranged
    where (p_provider is null or provider = p_provider)
      and (p_model    is null or model = p_model)
      and (p_env      is null or metadata @> jsonb_build_object('env', p_env))
      and (p_feature  is null or metadata @> jsonb_build_object('feature', p_feature))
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
      date_trunc(p_bucket, started_at)                              as bucket,
      count(*)::bigint                                              as requests,
      coalesce(sum(cost_usd), 0)                                    as cost,
      coalesce(avg(latency_ms), 0)                                  as avg_latency,
      coalesce(sum(total_tokens), 0)::bigint                        as tokens,
      count(*) filter (where status = 'error')::bigint              as errors,
      count(*) filter (where provider_status_code = 429)::bigint    as rate_limited
    from logs
    group by 1
    order by 1
  ),
  providers as (
    select provider, count(*)::bigint as requests, coalesce(sum(cost_usd), 0) as cost
    from logs group by provider order by cost desc
  ),
  models as (
    select model, count(*)::bigint as requests,
           coalesce(sum(total_tokens), 0)::bigint as tokens,
           coalesce(sum(cost_usd), 0) as cost
    from logs group by model order by cost desc limit 10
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
  ),
  rate_limited_by_provider as (
    select provider, count(*)::bigint as count
    from logs where provider_status_code = 429
    group by provider order by count desc
  ),
  headroom as (
    select distinct on (provider)
      provider,
      model,
      started_at                                                as captured_at,
      nullif(rate_limit->'requests'->>'limit', '')::numeric     as requests_limit,
      nullif(rate_limit->'requests'->>'remaining', '')::numeric as requests_remaining,
      nullif(rate_limit->'tokens'->>'limit', '')::numeric       as tokens_limit,
      nullif(rate_limit->'tokens'->>'remaining', '')::numeric   as tokens_remaining,
      coalesce(rate_limit->'tokens'->>'resetAt',
               rate_limit->'requests'->>'resetAt')              as reset_at
    from public.request_logs
    where clerk_org_id = p_org_id
      and rate_limit is not null
      and started_at >= now() - interval '1 hour'
      and (p_provider is null or provider = p_provider)
      and (p_model    is null or model = p_model)
    order by provider, started_at desc
  )
  select jsonb_build_object(
    'summary',    (select to_jsonb(s) from summary s),
    'timeseries', coalesce((select jsonb_agg(t) from timeseries t), '[]'::jsonb),
    'providers',  coalesce((select jsonb_agg(p) from providers p), '[]'::jsonb),
    'models',     coalesce((select jsonb_agg(m) from models m), '[]'::jsonb),
    'errors',     coalesce((select jsonb_agg(e) from errors e), '[]'::jsonb),
    'by_env',     coalesce((select jsonb_agg(en) from by_env en), '[]'::jsonb),
    'by_feature', coalesce((select jsonb_agg(f) from by_feature f), '[]'::jsonb),
    'rate_limited', jsonb_build_object(
      'total', (select coalesce(sum(count), 0) from rate_limited_by_provider),
      'by_provider', coalesce(
        (select jsonb_agg(r) from rate_limited_by_provider r), '[]'::jsonb)
    ),
    'headroom', coalesce((select jsonb_agg(h) from headroom h), '[]'::jsonb),
    'facets', jsonb_build_object(
      'providers', (select coalesce(jsonb_agg(v order by v), '[]'::jsonb)
                    from (select distinct provider v from ranged) s),
      'models',    (select coalesce(jsonb_agg(v order by v), '[]'::jsonb)
                    from (select distinct model v from ranged) s),
      'envs',      (select coalesce(jsonb_agg(v order by v), '[]'::jsonb)
                    from (select distinct metadata->>'env' v from ranged
                          where nullif(metadata->>'env', '') is not null) s),
      'features',  (select coalesce(jsonb_agg(v order by v), '[]'::jsonb)
                    from (select distinct metadata->>'feature' v from ranged
                          where nullif(metadata->>'feature', '') is not null) s)
    )
  );
$$;
