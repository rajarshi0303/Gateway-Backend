-- =============================================================================
-- seed/verify.sql — confirm every frontend page/component will display data.
-- Run after seed.sql. Each block names the page it backs.
-- =============================================================================
\set org '''org_3E8gh2R55tXz1luHBdAKWJG6pIL'''

-- ── Row counts per table for this org (sanity) ───────────────────────────────
select 'users'                  t, count(*) from public.users
union all select 'organizations',         count(*) from public.organizations where clerk_org_id = :org
union all select 'organization_members',  count(*) from public.organization_members where clerk_org_id = :org
union all select 'provider_keys',         count(*) from public.provider_keys where clerk_org_id = :org
union all select 'gateway_api_keys',      count(*) from public.gateway_api_keys where clerk_org_id = :org
union all select 'request_logs',          count(*) from public.request_logs where clerk_org_id = :org
union all select 'request_log_payloads',  count(*) from public.request_log_payloads p join public.request_logs r on r.id = p.request_log_id where r.clerk_org_id = :org
union all select 'prompt_templates',      count(*) from public.prompt_templates where clerk_org_id = :org
union all select 'feature_routing_policies', count(*) from public.feature_routing_policies where clerk_org_id = :org
union all select 'org_guardrails',        count(*) from public.org_guardrails where clerk_org_id = :org
union all select 'guardrail_violations',  count(*) from public.guardrail_violations where clerk_org_id = :org
union all select 'org_budgets',           count(*) from public.org_budgets where clerk_org_id = :org
union all select 'budget_periods',        count(*) from public.budget_periods where clerk_org_id = :org
union all select 'budget_actions',        count(*) from public.budget_actions where clerk_org_id = :org
union all select 'cost_forecasts',        count(*) from public.cost_forecasts where clerk_org_id = :org
union all select 'cost_anomalies',        count(*) from public.cost_anomalies where clerk_org_id = :org
union all select 'org_hallucination_settings', count(*) from public.org_hallucination_settings where clerk_org_id = :org
union all select 'org_quality_scores',    count(*) from public.org_quality_scores where clerk_org_id = :org
union all select 'model_pricing',         count(*) from public.model_pricing
union all select 'pricing_sync_logs',     count(*) from public.pricing_sync_logs
union all select 'routing_metrics (global)', count(*) from public.routing_metrics
order by 1;

-- ── /dashboard (Analytics): window coverage 24h / 7d / 30d / 90d must all be > 0
select '24h' w, count(*) from public.request_logs where clerk_org_id = :org and started_at >= now() - interval '24 hours'
union all select '7d',  count(*) from public.request_logs where clerk_org_id = :org and started_at >= now() - interval '7 days'
union all select '30d', count(*) from public.request_logs where clerk_org_id = :org and started_at >= now() - interval '30 days'
union all select '90d', count(*) from public.request_logs where clerk_org_id = :org and started_at >= now() - interval '90 days';

-- ── Analytics: status mix, error_type breakdown, status-code buckets ─────────
select status, count(*) from public.request_logs where clerk_org_id = :org group by status;
select error_type, count(*) from public.request_logs where clerk_org_id = :org and status='error' group by error_type order by 2 desc;
select
  count(*) filter (where provider_status_code = 429)                                  rate_limited,
  count(*) filter (where provider_status_code between 400 and 499 and provider_status_code<>429) client_4xx,
  count(*) filter (where provider_status_code between 500 and 599)                    server_5xx,
  count(*) filter (where status='error' and provider_status_code is null)             no_response
from public.request_logs where clerk_org_id = :org;

-- ── Analytics: provider / model / env / feature / customer_user_id facets (filter dropdowns) ────
select provider, count(*), round(sum(cost_usd),4) cost from public.request_logs where clerk_org_id = :org group by provider;
select model, count(*), round(sum(cost_usd),4) cost from public.request_logs where clerk_org_id = :org group by model order by cost desc;
select metadata->>'env' env, count(*) from public.request_logs where clerk_org_id = :org group by 1 order by 2 desc;
select metadata->>'feature' feature, count(*) from public.request_logs where clerk_org_id = :org group by 1 order by 2 desc;
select metadata->>'customer_user_id' customer_user_id, count(*) from public.request_logs where clerk_org_id = :org group by 1 order by 2 desc;

-- ── Prompt Analytics: prompt_name / prompt_version facets + optional-tag coverage ──
--    Untagged rows appear as a NULL bucket (tags are optional, ~60% carry them).
select metadata->>'prompt_name' prompt_name, count(*) from public.request_logs where clerk_org_id = :org group by 1 order by 2 desc;
select metadata->>'prompt_name' prompt_name, metadata->>'prompt_version' prompt_version, count(*)
  from public.request_logs where clerk_org_id = :org and metadata ? 'prompt_name' group by 1,2 order by 1,2;
select count(*) with_prompt_tags from public.request_logs where clerk_org_id = :org and metadata ? 'prompt_name';

-- ── Analytics: headroom widget needs rate_limit rows in the last hour (both providers)
select distinct on (provider) provider, model, started_at
from public.request_logs
where clerk_org_id = :org and rate_limit is not null and started_at >= now() - interval '1 hour'
order by provider, started_at desc;

-- ── /dashboard/request-logs: routing-decision + retry + cached/reasoning rows ─
select count(*) auto_routed   from public.request_logs where clerk_org_id = :org and requested_model = 'auto';
select count(*) with_retries  from public.request_logs where clerk_org_id = :org and retry_count > 0;
select count(*) with_cache    from public.request_logs where clerk_org_id = :org and cached_input_tokens > 0;
select count(*) with_reasoning from public.request_logs where clerk_org_id = :org and reasoning_tokens > 0;

-- ── /dashboard/request-logs: Response Score + Hallucination verdict coverage ──
select count(*) scored_ok         from public.request_logs where clerk_org_id = :org and response_score is not null;
select count(*) unscored_errors   from public.request_logs where clerk_org_id = :org and status = 'error' and response_score is not null;  -- expect 0
select hallucination_risk, count(*), round(avg(hallucination_confidence),1) avg_conf
  from public.request_logs where clerk_org_id = :org and hallucination_confidence is not null group by 1 order by 1;
select count(*) with_gateway_id   from public.request_logs where clerk_org_id = :org and gateway_request_id is not null;

-- ── Intelligent Routing: pinned_model policy + live routing_metrics (global) ───
select feature, goal, pinned_model, enabled from public.feature_routing_policies where clerk_org_id = :org order by is_default desc, feature;
select provider, model, average_latency_ms, success_rate, request_count, evaluation_count, live_quality_score
  from public.routing_metrics order by provider, model;

-- ── /dashboard/quality: Org AI Quality Score rollups (org + drilldowns × windows)
select dimension_type, count(*) rows, count(distinct window_days) windows
  from public.org_quality_scores where clerk_org_id = :org group by 1 order by 1;
select window_days, quality_score, scored_count, sample_count, prev_quality_score
  from public.org_quality_scores where clerk_org_id = :org and dimension_type = 'org' order by window_days;

-- ── /dashboard/cost-governance: anomaly detection config + detected anomalies ──
select anomaly_enabled, anomaly_threshold_multiplier, anomaly_min_daily_spend_usd from public.org_budgets where clerk_org_id = :org;
select anomaly_date, spend_usd, baseline_avg_usd, ratio, days_with_data from public.cost_anomalies where clerk_org_id = :org order by anomaly_date desc;

-- ── /dashboard/cost-governance: budget config + 12 periods + recent alerts ───
select monthly_limit_usd, enforcement_policy, alert_thresholds, fallback_model from public.org_budgets where clerk_org_id = :org;
select period_start, spend_usd, over_budget from public.budget_periods where clerk_org_id = :org order by period_start desc;
select action, count(*) from public.budget_actions where clerk_org_id = :org group by action;

-- ── /dashboard/forecast: latest snapshot the dashboard reads ─────────────────
select snapshot_date, method, confidence, projected_eom_chosen, projected_pct_of_budget
from public.cost_forecasts where clerk_org_id = :org order by snapshot_date desc limit 1;

-- ── /dashboard/guardrails: violation type/phase/action coverage ──────────────
select guardrail_type, phase, action, count(*) from public.guardrail_violations where clerk_org_id = :org group by 1,2,3 order by 1;

-- ── /dashboard/team: member roster + roles ───────────────────────────────────
select m.role, u.email from public.organization_members m join public.users u on u.clerk_user_id = m.clerk_user_id where m.clerk_org_id = :org order by m.role;

-- ── /dashboard/api-keys: active / unused / revoked states present ────────────
select name, (revoked_at is not null) revoked, (last_used_at is null) never_used from public.gateway_api_keys where clerk_org_id = :org order by created_at;

-- ── server-side cost_forecast() RPC sanity (powers the daily sweep) ──────────
select public.cost_forecast(:org, date_trunc('month', now())::date, 30);
