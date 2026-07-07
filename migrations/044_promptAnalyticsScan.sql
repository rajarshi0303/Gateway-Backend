-- =========================================
-- Prompt Analytics — read-only aggregation for the deterministic prompt-performance
-- engine.
--
-- Powers the on-demand "Prompt Analytics" dashboard (all org members). Given a window
-- [p_from, p_to), the function aggregates that window (current) AND the immediately
-- preceding equal-length window (previous) in ONE round trip, grouped by the platform
-- prompt tag request_logs.metadata->>'prompt_name'. It returns per-prompt raw
-- aggregates (usage, cost, latency, response-score, ok/error, hallucination) current
-- vs previous; the rule engine (src/services/prompt-analytics.rules.ts) turns these
-- numbers into rates, deltas, and leaderboards entirely in application code — there is
-- no LLM and no writing anywhere.
--
-- Rows without a prompt_name tag are NOT a prompt, so they are excluded from per-prompt
-- aggregation; they are still counted in totals (tagged_cur vs untagged_cur) so the UI
-- can show tag coverage.
--
-- When p_prompt_name is supplied (the version-comparison drilldown), the by_version
-- breakdown is populated for that one prompt (grouped by prompt_version, missing
-- version bucketed under '(unversioned)'); otherwise by_version is empty. by_prompt and
-- totals always reflect the full filtered window regardless of p_prompt_name.
--
-- Mirrors insights_scan() / failure_scan(): STABLE, read-only, aggregates over the
-- (clerk_org_id, started_at) range scan, coalesces null cost_usd to 0 (the billing
-- "not calculated" rule) while counting only priced rows for the average, and returns
-- one jsonb blob. p_org_id is the tenant boundary and is ALWAYS supplied server-side
-- (the verified session), never from client input.
--
-- The optional p_provider/p_model/p_env/p_feature filters mirror the analytics
-- dashboard filter toolbar (equality for provider/model, jsonb containment for the
-- metadata env/feature tags so the metadata GIN index can help).
-- =========================================

create or replace function public.prompt_analytics_scan(
  p_org_id      text,
  p_from        timestamptz,
  p_to          timestamptz,
  p_provider    text default null,
  p_model       text default null,
  p_env         text default null,
  p_feature     text default null,
  p_prompt_name text default null
)
returns jsonb
language plpgsql
stable
as $$
declare
  v_span      interval    := p_to - p_from;
  v_prev_from timestamptz := p_from - (p_to - p_from);   -- preceding equal-length window
  v_dim_limit int         := 50;                         -- top-N prompts by current usage
  v_result    jsonb;
begin
  with
  -- Current window, after the optional filters. prompt_name is nulled-out when the tag
  -- is absent/blank so untagged rows can be separated cleanly; the extra columns feed
  -- the per-prompt metrics.
  cur as (
    select
      nullif(metadata->>'prompt_name', '')                              as prompt_name,
      coalesce(nullif(metadata->>'prompt_version', ''), '(unversioned)') as prompt_version,
      cost_usd, latency_ms, status, response_score,
      hallucination_risk, hallucination_confidence
    from public.request_logs
    where clerk_org_id = p_org_id
      and started_at >= p_from
      and started_at <  p_to
      and (p_provider is null or provider = p_provider)
      and (p_model    is null or model = p_model)
      and (p_env      is null or metadata @> jsonb_build_object('env', p_env))
      and (p_feature  is null or metadata @> jsonb_build_object('feature', p_feature))
  ),
  -- Immediately preceding equal-length window, same filters (usage deltas only).
  prev as (
    select
      nullif(metadata->>'prompt_name', '')                              as prompt_name,
      coalesce(nullif(metadata->>'prompt_version', ''), '(unversioned)') as prompt_version
    from public.request_logs
    where clerk_org_id = p_org_id
      and started_at >= v_prev_from
      and started_at <  p_from
      and (p_provider is null or provider = p_provider)
      and (p_model    is null or model = p_model)
      and (p_env      is null or metadata @> jsonb_build_object('env', p_env))
      and (p_feature  is null or metadata @> jsonb_build_object('feature', p_feature))
  ),

  -- === Per-prompt current aggregates (tagged rows only). ===
  prompt_cur as (
    select
      prompt_name                                        as key,
      count(*)::bigint                                   as requests_cur,
      coalesce(sum(coalesce(cost_usd, 0)), 0)            as cost_sum,
      count(cost_usd)::bigint                            as cost_count,
      coalesce(sum(latency_ms), 0)::bigint               as latency_sum,
      count(latency_ms)::bigint                          as latency_count,
      coalesce(sum(response_score), 0)::bigint           as score_sum,
      count(response_score)::bigint                      as score_count,
      count(*) filter (where status = 'ok')              as ok_count,
      count(*) filter (where status = 'error')           as error_count,
      count(*) filter (where hallucination_risk = 'high') as halluc_high,
      count(hallucination_confidence)::bigint            as halluc_evaluated
    from cur
    where prompt_name is not null
    group by prompt_name
  ),
  prompt_prev as (
    select prompt_name as key, count(*)::bigint as requests_prev
    from prev where prompt_name is not null group by prompt_name
  ),
  -- Full-outer-joined so a prompt present in only one window still appears (0 on the
  -- missing side); ranked by current usage and capped.
  by_prompt as (
    select coalesce(c.key, p.key)          as key,
           coalesce(c.requests_cur, 0)     as requests_cur,
           coalesce(p.requests_prev, 0)    as requests_prev,
           coalesce(c.cost_sum, 0)         as cost_sum,
           coalesce(c.cost_count, 0)       as cost_count,
           coalesce(c.latency_sum, 0)      as latency_sum,
           coalesce(c.latency_count, 0)    as latency_count,
           coalesce(c.score_sum, 0)        as score_sum,
           coalesce(c.score_count, 0)      as score_count,
           coalesce(c.ok_count, 0)         as ok_count,
           coalesce(c.error_count, 0)      as error_count,
           coalesce(c.halluc_high, 0)      as halluc_high,
           coalesce(c.halluc_evaluated, 0) as halluc_evaluated
    from prompt_cur c
    full outer join prompt_prev p on c.key = p.key
    order by coalesce(c.requests_cur, 0) desc
    limit v_dim_limit
  ),

  -- === Per-version breakdown for the selected prompt (drilldown only). ===
  -- Empty unless p_prompt_name is supplied. Same metric set as by_prompt.
  version_cur as (
    select
      prompt_version                                     as key,
      count(*)::bigint                                   as requests_cur,
      coalesce(sum(coalesce(cost_usd, 0)), 0)            as cost_sum,
      count(cost_usd)::bigint                            as cost_count,
      coalesce(sum(latency_ms), 0)::bigint               as latency_sum,
      count(latency_ms)::bigint                          as latency_count,
      coalesce(sum(response_score), 0)::bigint           as score_sum,
      count(response_score)::bigint                      as score_count,
      count(*) filter (where status = 'ok')              as ok_count,
      count(*) filter (where status = 'error')           as error_count,
      count(*) filter (where hallucination_risk = 'high') as halluc_high,
      count(hallucination_confidence)::bigint            as halluc_evaluated
    from cur
    where p_prompt_name is not null and prompt_name = p_prompt_name
    group by prompt_version
  ),
  version_prev as (
    select prompt_version as key, count(*)::bigint as requests_prev
    from prev
    where p_prompt_name is not null and prompt_name = p_prompt_name
    group by prompt_version
  ),
  by_version as (
    select coalesce(c.key, p.key)          as key,
           coalesce(c.requests_cur, 0)     as requests_cur,
           coalesce(p.requests_prev, 0)    as requests_prev,
           coalesce(c.cost_sum, 0)         as cost_sum,
           coalesce(c.cost_count, 0)       as cost_count,
           coalesce(c.latency_sum, 0)      as latency_sum,
           coalesce(c.latency_count, 0)    as latency_count,
           coalesce(c.score_sum, 0)        as score_sum,
           coalesce(c.score_count, 0)      as score_count,
           coalesce(c.ok_count, 0)         as ok_count,
           coalesce(c.error_count, 0)      as error_count,
           coalesce(c.halluc_high, 0)      as halluc_high,
           coalesce(c.halluc_evaluated, 0) as halluc_evaluated
    from version_cur c
    full outer join version_prev p on c.key = p.key
    order by coalesce(c.requests_cur, 0) desc
  ),

  -- Org-window totals + prompt-tag coverage (tagged vs untagged).
  totals as (
    select
      count(*)::bigint                                as requests_cur,
      count(*) filter (where prompt_name is not null) as tagged_cur,
      count(*) filter (where prompt_name is null)     as untagged_cur
    from cur
  ),
  totals_prev as (
    select count(*)::bigint as requests_prev from prev
  )
  select jsonb_build_object(
    'window', jsonb_build_object(
      'from',      p_from,
      'to',        p_to,
      'prev_from', v_prev_from,
      'span_secs', extract(epoch from v_span)::bigint
    ),
    'totals', jsonb_build_object(
      'requests_cur',  (select requests_cur from totals),
      'requests_prev', (select requests_prev from totals_prev),
      'tagged_cur',    (select tagged_cur from totals),
      'untagged_cur',  (select untagged_cur from totals)
    ),
    'by_prompt', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', key,
        'requests_cur', requests_cur, 'requests_prev', requests_prev,
        'cost_sum', round(cost_sum, 6), 'cost_count', cost_count,
        'latency_sum', latency_sum, 'latency_count', latency_count,
        'score_sum', score_sum, 'score_count', score_count,
        'ok_count', ok_count, 'error_count', error_count,
        'halluc_high', halluc_high, 'halluc_evaluated', halluc_evaluated)
        order by requests_cur desc)
      from by_prompt), '[]'::jsonb),
    'by_version', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', key,
        'requests_cur', requests_cur, 'requests_prev', requests_prev,
        'cost_sum', round(cost_sum, 6), 'cost_count', cost_count,
        'latency_sum', latency_sum, 'latency_count', latency_count,
        'score_sum', score_sum, 'score_count', score_count,
        'ok_count', ok_count, 'error_count', error_count,
        'halluc_high', halluc_high, 'halluc_evaluated', halluc_evaluated)
        order by requests_cur desc)
      from by_version), '[]'::jsonb)
  )
  into v_result;

  return v_result;
end;
$$;
