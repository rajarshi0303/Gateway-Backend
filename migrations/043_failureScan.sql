-- =========================================
-- AI Failure Intelligence — read-only aggregation for the deterministic failure
-- clustering engine.
--
-- Powers the on-demand "AI Failure Intelligence" panel on Request Analytics (all
-- org members). Given a window [p_from, p_to), it aggregates that window (current)
-- AND the immediately preceding equal-length window (previous) in ONE round trip,
-- and returns per-signal failure counts (current vs previous) plus the top
-- affected provider/model per signal. The failure rule engine
-- (src/services/failure-intelligence.rules.ts) maps these raw signals into named,
-- actionable clusters entirely in application code — there is no LLM and no
-- writing anywhere.
--
-- Three failure surfaces are combined:
--   1. request_logs where status='error'  → grouped by a normalized "signal" key
--      derived from error_type (+ a 401/403 split into 'auth').
--   2. guardrail_violations where action in ('block','cap') → grouped by
--      guardrail_type. Windows use created_at (guardrails have no started_at).
--   3. request_logs where hallucination_risk='high' → a single quality signal.
--      These are status='ok' rows (a trustworthiness concern, not a hard failure).
--
-- Mirrors insights_scan() / cost_anomaly_scan(): STABLE, read-only, aggregates
-- over the (clerk_org_id, started_at) range scan, and returns one jsonb blob.
-- p_org_id is the tenant boundary and is ALWAYS supplied server-side (the verified
-- session), never from client input.
--
-- The optional p_provider/p_model/p_env/p_feature filters mirror the analytics
-- dashboard filter toolbar (equality for provider/model, jsonb containment for the
-- metadata env/feature tags so the metadata GIN index can help). guardrail_violations
-- carry no metadata, so when an env/feature filter is active the caller omits the
-- guardrail-sourced clusters (handled in the service/engine, not here).
-- =========================================

create or replace function public.failure_scan(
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
  v_result    jsonb;
begin
  with
  -- === request_logs failure rows (current + previous), after optional filters. ===
  -- The normalized "signal" collapses error_type into the engine's vocabulary and
  -- splits 401/403 auth errors out of the generic client-error bucket.
  err_cur as (
    select
      case
        when error_type = 'upstream_client_error'
             and provider_status_code in (401, 403) then 'auth'
        else coalesce(error_type, 'unknown')
      end                                             as signal,
      provider, model
    from public.request_logs
    where clerk_org_id = p_org_id
      and status = 'error'
      and started_at >= p_from
      and started_at <  p_to
      and (p_provider is null or provider = p_provider)
      and (p_model    is null or model = p_model)
      and (p_env      is null or metadata @> jsonb_build_object('env', p_env))
      and (p_feature  is null or metadata @> jsonb_build_object('feature', p_feature))
  ),
  err_prev as (
    select
      case
        when error_type = 'upstream_client_error'
             and provider_status_code in (401, 403) then 'auth'
        else coalesce(error_type, 'unknown')
      end                                             as signal
    from public.request_logs
    where clerk_org_id = p_org_id
      and status = 'error'
      and started_at >= v_prev_from
      and started_at <  p_from
      and (p_provider is null or provider = p_provider)
      and (p_model    is null or model = p_model)
      and (p_env      is null or metadata @> jsonb_build_object('env', p_env))
      and (p_feature  is null or metadata @> jsonb_build_object('feature', p_feature))
  ),
  -- Per-signal current counts + top provider/model (by frequency) + #models hit.
  sig_cur as (
    select signal,
           count(*)::bigint                          as count_cur,
           mode() within group (order by provider)   as top_provider,
           mode() within group (order by model)      as top_model,
           count(distinct model)::bigint             as models_affected
    from err_cur group by signal
  ),
  sig_prev as (
    select signal, count(*)::bigint as count_prev from err_prev group by signal
  ),
  by_signal as (
    select coalesce(c.signal, p.signal)  as key,
           coalesce(c.count_cur, 0)      as count_cur,
           coalesce(p.count_prev, 0)     as count_prev,
           c.top_provider                as top_provider,
           c.top_model                   as top_model,
           coalesce(c.models_affected, 0) as models_affected
    from sig_cur c
    full outer join sig_prev p on c.signal = p.signal
  ),

  -- === guardrail_violations blocking actions (current + previous). ===
  -- Windowed on created_at; provider/model equality filters apply, but env/feature
  -- do not (no metadata on this table) — the caller omits these under such filters.
  gr_cur as (
    select guardrail_type, provider, model
    from public.guardrail_violations
    where clerk_org_id = p_org_id
      and action in ('block', 'cap')
      and created_at >= p_from
      and created_at <  p_to
      and (p_provider is null or provider = p_provider)
      and (p_model    is null or model = p_model)
  ),
  gr_prev as (
    select guardrail_type
    from public.guardrail_violations
    where clerk_org_id = p_org_id
      and action in ('block', 'cap')
      and created_at >= v_prev_from
      and created_at <  p_from
      and (p_provider is null or provider = p_provider)
      and (p_model    is null or model = p_model)
  ),
  grc as (
    select guardrail_type                            as key,
           count(*)::bigint                          as count_cur,
           mode() within group (order by provider)   as top_provider,
           mode() within group (order by model)      as top_model,
           count(distinct model)::bigint             as models_affected
    from gr_cur group by guardrail_type
  ),
  grp as (
    select guardrail_type as key, count(*)::bigint as count_prev
    from gr_prev group by guardrail_type
  ),
  by_guardrail as (
    select coalesce(c.key, p.key)        as key,
           coalesce(c.count_cur, 0)      as count_cur,
           coalesce(p.count_prev, 0)     as count_prev,
           c.top_provider                as top_provider,
           c.top_model                   as top_model,
           coalesce(c.models_affected, 0) as models_affected
    from grc c
    full outer join grp p on c.key = p.key
  ),

  -- === high-risk hallucinations (current + previous). status='ok' rows. ===
  hall_cur as (
    select provider, model
    from public.request_logs
    where clerk_org_id = p_org_id
      and hallucination_risk = 'high'
      and started_at >= p_from
      and started_at <  p_to
      and (p_provider is null or provider = p_provider)
      and (p_model    is null or model = p_model)
      and (p_env      is null or metadata @> jsonb_build_object('env', p_env))
      and (p_feature  is null or metadata @> jsonb_build_object('feature', p_feature))
  ),
  hall_prev as (
    select 1 as one
    from public.request_logs
    where clerk_org_id = p_org_id
      and hallucination_risk = 'high'
      and started_at >= v_prev_from
      and started_at <  p_from
      and (p_provider is null or provider = p_provider)
      and (p_model    is null or model = p_model)
      and (p_env      is null or metadata @> jsonb_build_object('env', p_env))
      and (p_feature  is null or metadata @> jsonb_build_object('feature', p_feature))
  ),
  hall as (
    select
      (select count(*) from hall_cur)::bigint                         as count_cur,
      (select count(*) from hall_prev)::bigint                        as count_prev,
      (select mode() within group (order by provider) from hall_cur)  as top_provider,
      (select mode() within group (order by model) from hall_cur)     as top_model,
      (select count(distinct model) from hall_cur)::bigint            as models_affected
  ),

  -- Totals across all three surfaces, for the engine's share-of-failures math.
  totals as (
    select
      ( (select coalesce(sum(count_cur), 0) from by_signal)
      + (select coalesce(sum(count_cur), 0) from by_guardrail)
      + (select count_cur from hall) )::bigint                        as failures_cur,
      ( (select coalesce(sum(count_prev), 0) from by_signal)
      + (select coalesce(sum(count_prev), 0) from by_guardrail)
      + (select count_prev from hall) )::bigint                       as failures_prev
  )
  select jsonb_build_object(
    'window', jsonb_build_object(
      'from',      p_from,
      'to',        p_to,
      'prev_from', v_prev_from,
      'span_secs', extract(epoch from v_span)::bigint
    ),
    'totals', jsonb_build_object(
      'failures_cur',  (select failures_cur from totals),
      'failures_prev', (select failures_prev from totals)
    ),
    'by_signal', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', key, 'count_cur', count_cur, 'count_prev', count_prev,
        'top_provider', top_provider, 'top_model', top_model,
        'models_affected', models_affected)
        order by count_cur desc)
      from by_signal), '[]'::jsonb),
    'by_guardrail', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', key, 'count_cur', count_cur, 'count_prev', count_prev,
        'top_provider', top_provider, 'top_model', top_model,
        'models_affected', models_affected)
        order by count_cur desc)
      from by_guardrail), '[]'::jsonb),
    'hallucination', (
      select jsonb_build_object(
        'count_cur', count_cur, 'count_prev', count_prev,
        'top_provider', top_provider, 'top_model', top_model,
        'models_affected', models_affected)
      from hall)
  )
  into v_result;

  return v_result;
end;
$$;
