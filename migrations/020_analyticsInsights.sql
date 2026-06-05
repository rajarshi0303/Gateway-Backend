-- =========================================
-- request_logs: high-value analytics insights (016→…→020; create-or-replace,
-- same 8-arg signature as 019 so no drop needed).
--
-- Adds, all from existing columns:
--   summary.p50/p95/p99_latency — tail latency (successful calls only), via
--     percentile_cont. Average hides the slow requests users actually feel.
--   summary.failed_cost / failed_input_tokens — spend + input tokens burned on
--     status='error' rows. (Cost is often $0 for pre-completion failures, so the
--     UI leads with tokens — see the dashboard.)
--   summary_prev — the same headline metrics over the IMMEDIATELY PRECEDING
--     window of equal length, for "↑18% vs previous period" deltas. Honours the
--     same filters so the comparison is apples-to-apples.
--   status_codes — { rate_limited(429), client_4xx, server_5xx, no_response }.
--     no_response = error with NULL provider_status_code (timeout/network), which
--     a plain status-code count would silently drop.
--   models[].errors — error count per model → error-rate-by-model.
--   expensive — the 10 priciest single requests (runaway-prompt debugging).
-- =========================================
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
      id, status, provider, model, cost_usd, latency_ms,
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
  -- Same filters over the preceding equal-length window, for KPI deltas.
  logs_prev as (
    select status, cost_usd, latency_ms, total_tokens
    from public.request_logs
    where clerk_org_id = p_org_id
      and started_at >= p_from - (p_to - p_from)
      and started_at < p_from
      and (p_provider is null or provider = p_provider)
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
      coalesce(sum(cached_input_tokens), 0)::bigint      as cached_tokens,
      coalesce(percentile_cont(0.5) within group (order by latency_ms)
               filter (where status = 'ok'), 0)          as p50_latency,
      coalesce(percentile_cont(0.95) within group (order by latency_ms)
               filter (where status = 'ok'), 0)          as p95_latency,
      coalesce(percentile_cont(0.99) within group (order by latency_ms)
               filter (where status = 'ok'), 0)          as p99_latency,
      coalesce(sum(cost_usd) filter (where status = 'error'), 0)        as failed_cost,
      coalesce(sum(input_tokens) filter (where status = 'error'), 0)::bigint
                                                         as failed_input_tokens
    from logs
  ),
  summary_prev as (
    select
      count(*)::bigint                                   as total_requests,
      coalesce(sum(cost_usd), 0)                         as total_cost,
      coalesce(avg(latency_ms), 0)                       as avg_latency,
      coalesce(sum(total_tokens), 0)::bigint             as total_tokens,
      count(*) filter (where status = 'error')::bigint   as error_count
    from logs_prev
  ),
  status_codes as (
    select
      count(*) filter (where provider_status_code = 429)::bigint as rate_limited,
      count(*) filter (where provider_status_code between 400 and 499
                         and provider_status_code <> 429)::bigint as client_4xx,
      count(*) filter (where provider_status_code between 500 and 599)::bigint as server_5xx,
      count(*) filter (where status = 'error'
                         and provider_status_code is null)::bigint as no_response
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
           count(*) filter (where status = 'error')::bigint as errors,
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
  expensive as (
    select id, started_at, provider, model, status,
           cost_usd, total_tokens, latency_ms
    from logs
    order by cost_usd desc nulls last, total_tokens desc
    limit 10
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
    'summary',      (select to_jsonb(s) from summary s),
    'summary_prev', (select to_jsonb(sp) from summary_prev sp),
    'status_codes', (select to_jsonb(sc) from status_codes sc),
    'timeseries',   coalesce((select jsonb_agg(t) from timeseries t), '[]'::jsonb),
    'providers',    coalesce((select jsonb_agg(p) from providers p), '[]'::jsonb),
    'models',       coalesce((select jsonb_agg(m) from models m), '[]'::jsonb),
    'errors',       coalesce((select jsonb_agg(e) from errors e), '[]'::jsonb),
    'by_env',       coalesce((select jsonb_agg(en) from by_env en), '[]'::jsonb),
    'by_feature',   coalesce((select jsonb_agg(f) from by_feature f), '[]'::jsonb),
    'expensive',    coalesce((select jsonb_agg(x) from expensive x), '[]'::jsonb),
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
