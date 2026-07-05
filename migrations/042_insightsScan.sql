-- =========================================
-- AI Cost Insights — read-only aggregation for the deterministic insight engine.
--
-- Powers the on-demand "AI Cost Insights" panel (all org members). Given a window
-- [p_from, p_to), the function aggregates that window (current) AND the immediately
-- preceding equal-length window (previous) in ONE round trip, and returns totals +
-- per-dimension (model / provider / feature) current-vs-previous cost & request
-- counts. The insight rule engine (src/services/insights.rules.ts) turns these
-- numbers into human-readable insights entirely in application code — there is no
-- LLM and no writing anywhere.
--
-- Mirrors cost_anomaly_scan() / cost_forecast(): STABLE, read-only, aggregates over
-- the (clerk_org_id, started_at) range scan, coalesces null cost_usd to 0 (the
-- billing "not calculated" rule), and returns one jsonb blob. p_org_id is the
-- tenant boundary and is ALWAYS supplied server-side (the verified session), never
-- from client input.
--
-- The optional p_provider/p_model/p_env/p_feature filters mirror the analytics
-- dashboard filter toolbar (equality for provider/model, jsonb containment for the
-- metadata env/feature tags so the metadata GIN index can help). "feature" is the
-- product's project-like dimension — it lives only in request_logs.metadata.
-- =========================================

create or replace function public.insights_scan(
  p_org_id   text,
  p_from     timestamptz,
  p_to       timestamptz,
  p_provider text default null,
  p_model    text default null,
  p_env      text default null,
  p_feature  text default null
)
returns jsonb
language plpgsql
stable
as $$
declare
  v_span      interval    := p_to - p_from;
  v_prev_from timestamptz := p_from - (p_to - p_from);   -- preceding equal-length window
  v_dim_limit int         := 15;                         -- top-N per dimension by current cost
  v_result    jsonb;
begin
  with
  -- Current window, after applying the optional filters.
  cur as (
    select provider, model, cost_usd, total_tokens, metadata
    from public.request_logs
    where clerk_org_id = p_org_id
      and started_at >= p_from
      and started_at <  p_to
      and (p_provider is null or provider = p_provider)
      and (p_model    is null or model = p_model)
      and (p_env      is null or metadata @> jsonb_build_object('env', p_env))
      and (p_feature  is null or metadata @> jsonb_build_object('feature', p_feature))
  ),
  -- Immediately preceding equal-length window, same filters (for deltas).
  prev as (
    select provider, model, cost_usd, total_tokens, metadata
    from public.request_logs
    where clerk_org_id = p_org_id
      and started_at >= v_prev_from
      and started_at <  p_from
      and (p_provider is null or provider = p_provider)
      and (p_model    is null or model = p_model)
      and (p_env      is null or metadata @> jsonb_build_object('env', p_env))
      and (p_feature  is null or metadata @> jsonb_build_object('feature', p_feature))
  ),
  totals_cur as (
    select count(*)::bigint as requests,
           coalesce(sum(coalesce(cost_usd, 0)), 0) as cost,
           coalesce(sum(total_tokens), 0)::bigint as tokens
    from cur
  ),
  totals_prev as (
    select count(*)::bigint as requests,
           coalesce(sum(coalesce(cost_usd, 0)), 0) as cost,
           coalesce(sum(total_tokens), 0)::bigint as tokens
    from prev
  ),
  -- Per-model current & previous, full-outer-joined so a model present in only one
  -- window still appears (with 0 on the missing side).
  model_cur  as (select model as k, count(*)::bigint r, coalesce(sum(coalesce(cost_usd,0)),0) c from cur  group by model),
  model_prev as (select model as k, count(*)::bigint r, coalesce(sum(coalesce(cost_usd,0)),0) c from prev group by model),
  by_model as (
    select coalesce(mc.k, mp.k)      as key,
           coalesce(mc.c, 0)         as cost_cur,
           coalesce(mp.c, 0)         as cost_prev,
           coalesce(mc.r, 0)         as requests_cur,
           coalesce(mp.r, 0)         as requests_prev
    from model_cur mc
    full outer join model_prev mp on mc.k = mp.k
    order by coalesce(mc.c, 0) desc
    limit v_dim_limit
  ),
  -- Per-provider current & previous.
  prov_cur  as (select provider as k, count(*)::bigint r, coalesce(sum(coalesce(cost_usd,0)),0) c from cur  group by provider),
  prov_prev as (select provider as k, count(*)::bigint r, coalesce(sum(coalesce(cost_usd,0)),0) c from prev group by provider),
  by_provider as (
    select coalesce(pc.k, pp.k)      as key,
           coalesce(pc.c, 0)         as cost_cur,
           coalesce(pp.c, 0)         as cost_prev,
           coalesce(pc.r, 0)         as requests_cur,
           coalesce(pp.r, 0)         as requests_prev
    from prov_cur pc
    full outer join prov_prev pp on pc.k = pp.k
    order by coalesce(pc.c, 0) desc
    limit v_dim_limit
  ),
  -- Per-feature current & previous. Untagged rows bucket under '(unset)' (matches
  -- the analytics by_feature convention); the rule engine may suppress it.
  feat_cur as (
    select coalesce(nullif(metadata->>'feature',''), '(unset)') as k,
           count(*)::bigint r, coalesce(sum(coalesce(cost_usd,0)),0) c
    from cur group by 1
  ),
  feat_prev as (
    select coalesce(nullif(metadata->>'feature',''), '(unset)') as k,
           count(*)::bigint r, coalesce(sum(coalesce(cost_usd,0)),0) c
    from prev group by 1
  ),
  by_feature as (
    select coalesce(fc.k, fp.k)      as key,
           coalesce(fc.c, 0)         as cost_cur,
           coalesce(fp.c, 0)         as cost_prev,
           coalesce(fc.r, 0)         as requests_cur,
           coalesce(fp.r, 0)         as requests_prev
    from feat_cur fc
    full outer join feat_prev fp on fc.k = fp.k
    order by coalesce(fc.c, 0) desc
    limit v_dim_limit
  )
  select jsonb_build_object(
    'window', jsonb_build_object(
      'from',      p_from,
      'to',        p_to,
      'prev_from', v_prev_from,
      'span_secs', extract(epoch from v_span)::bigint
    ),
    'totals', jsonb_build_object(
      'requests_cur',  (select requests from totals_cur),
      'requests_prev', (select requests from totals_prev),
      'cost_cur',      round((select cost from totals_cur), 6),
      'cost_prev',     round((select cost from totals_prev), 6),
      'tokens_cur',    (select tokens from totals_cur),
      'tokens_prev',   (select tokens from totals_prev)
    ),
    'by_model', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', key, 'cost_cur', round(cost_cur,6), 'cost_prev', round(cost_prev,6),
        'requests_cur', requests_cur, 'requests_prev', requests_prev)
        order by cost_cur desc)
      from by_model), '[]'::jsonb),
    'by_provider', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', key, 'cost_cur', round(cost_cur,6), 'cost_prev', round(cost_prev,6),
        'requests_cur', requests_cur, 'requests_prev', requests_prev)
        order by cost_cur desc)
      from by_provider), '[]'::jsonb),
    'by_feature', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', key, 'cost_cur', round(cost_cur,6), 'cost_prev', round(cost_prev,6),
        'requests_cur', requests_cur, 'requests_prev', requests_prev)
        order by cost_cur desc)
      from by_feature), '[]'::jsonb)
  )
  into v_result;

  return v_result;
end;
$$;
