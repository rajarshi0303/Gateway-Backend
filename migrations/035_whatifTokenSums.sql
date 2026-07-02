-- =========================================
-- What-If Cost Calculator — read-only aggregation over request_logs.
--
-- Two STABLE, read-only functions (no writes) backing the Cost Governance
-- "What-If" tab. Both mirror the analytics/forecast philosophy: aggregate
-- entirely in Postgres over the (clerk_org_id, started_at) range and return one
-- JSON blob, so the caller never pulls raw rows (see cost_anomaly_scan in
-- migrations/034_costAnomalies.sql and cost_forecast in 026_costForecast.sql).
--
-- The cost math is NOT duplicated here. whatif_token_sums returns only the
-- baseline spend and the token SUMS for the slice; the backend service prices
-- those sums against the target model with the single-sourced calculateCostUsd
-- (src/lib/pricing.ts). This works because per-request cost is LINEAR in token
-- counts, so summing per-row costs equals pricing the summed tokens.
--
-- The feature filter uses `metadata @> jsonb_build_object('feature', ...)`,
-- served by the existing GIN index request_logs_metadata_idx
-- (migrations/009_requestLogsMetadata.sql). Time windows are half-open
-- [p_from, p_to) on started_at, matching the analytics/forecast convention.
--
-- p_org_id is the tenant boundary and is always supplied server-side by the
-- route from the authenticated session — never from client input.
-- =========================================

-- -----------------------------------------
-- whatif_token_sums — baseline spend + token sums for one (feature, model) slice.
--
-- Only status = 'ok' rows are aggregated: errored requests have null cost_usd and
-- no meaningful billed tokens, and the counterfactual must be an apples-to-apples
-- re-pricing of successfully-served traffic. Null cost_usd still coalesces to 0.
-- -----------------------------------------
create or replace function public.whatif_token_sums(
  p_org_id  text,
  p_feature text,
  p_model   text,
  p_from    timestamptz,
  p_to      timestamptz
)
returns jsonb
language plpgsql
stable
as $$
declare
  v_result jsonb;
begin
  select jsonb_build_object(
           'baseline_cost_usd',           round(coalesce(sum(coalesce(cost_usd, 0)), 0), 6),
           'request_count',               count(*),
           'input_tokens',                coalesce(sum(input_tokens), 0)::bigint,
           'cached_input_tokens',         coalesce(sum(cached_input_tokens), 0)::bigint,
           'output_tokens',               coalesce(sum(output_tokens), 0)::bigint,
           'cache_creation_input_tokens', coalesce(sum(cache_creation_input_tokens), 0)::bigint
         )
    into v_result
  from public.request_logs
  where clerk_org_id = p_org_id
    and started_at >= p_from
    and started_at <  p_to
    and status = 'ok'
    and model = p_model
    and metadata @> jsonb_build_object('feature', p_feature);

  return v_result;
end;
$$;

-- -----------------------------------------
-- whatif_facets — distinct (feature, model) pairs present in the window.
--
-- Drives the What-If dropdowns: the feature list, and for each feature the set
-- of models that actually ran (the "slice by logged model" basis). Only rows
-- that carry a non-empty metadata.feature and status = 'ok' are considered —
-- the same rows whatif_token_sums can aggregate.
-- -----------------------------------------
create or replace function public.whatif_facets(
  p_org_id text,
  p_from   timestamptz,
  p_to     timestamptz
)
returns jsonb
language plpgsql
stable
as $$
declare
  v_result jsonb;
begin
  select coalesce(jsonb_agg(
           jsonb_build_object('feature', f.feature, 'models', f.models)
           order by f.feature), '[]'::jsonb)
    into v_result
  from (
    select
      metadata->>'feature'                        as feature,
      jsonb_agg(distinct model order by model)    as models
    from public.request_logs
    where clerk_org_id = p_org_id
      and started_at >= p_from
      and started_at <  p_to
      and status = 'ok'
      and nullif(metadata->>'feature', '') is not null
    group by metadata->>'feature'
  ) f;

  return v_result;
end;
$$;
