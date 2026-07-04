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
union all select 'model_pricing',         count(*) from public.model_pricing
union all select 'pricing_sync_logs',     count(*) from public.pricing_sync_logs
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
