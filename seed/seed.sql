-- =============================================================================
-- seed/seed.sql — production-quality demo data for the API Gateway frontend/BFF
--
-- Target tenant:
--   User ID : user_3E8ggWPpgnBYn3F9H0yT8OTTMUb  (org:admin)
--   Org  ID : org_3E8gh2R55tXz1luHBdAKWJG6pIL
--
-- The data is written to look like real production traffic (realistic prompts,
-- genuine LLM-quality responses, coherent feature/prompt tagging, balanced
-- OpenAI/Anthropic usage) so the platform can be demoed as-is.
--
-- Idempotent: deletes all rows for THIS org first (children → parents), then
-- re-inserts. Global catalog tables (model_pricing, pricing_sync_logs) use
-- ON CONFLICT. Safe to run repeatedly.
--
-- Time-relative: started_at / created_at use now() ± intervals so the data stays
-- "fresh" for the analytics 24h / 7d / 30d / 90d windows whenever it is run.
--
-- Apply with the Supabase service-role / direct connection (NOT via PostgREST):
--   psql "$SUPABASE_DB_URL" -f seed/seed.sql
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 0. Clean slate for this org (children first; FK cascades handle payloads/members)
-- -----------------------------------------------------------------------------
delete from public.request_logs        where clerk_org_id = 'org_3E8gh2R55tXz1luHBdAKWJG6pIL';
delete from public.guardrail_violations where clerk_org_id = 'org_3E8gh2R55tXz1luHBdAKWJG6pIL';
delete from public.budget_actions      where clerk_org_id = 'org_3E8gh2R55tXz1luHBdAKWJG6pIL';
delete from public.budget_periods      where clerk_org_id = 'org_3E8gh2R55tXz1luHBdAKWJG6pIL';
delete from public.cost_forecasts      where clerk_org_id = 'org_3E8gh2R55tXz1luHBdAKWJG6pIL';
delete from public.cost_anomalies      where clerk_org_id = 'org_3E8gh2R55tXz1luHBdAKWJG6pIL';
delete from public.org_quality_scores  where clerk_org_id = 'org_3E8gh2R55tXz1luHBdAKWJG6pIL';
delete from public.feature_routing_policies where clerk_org_id = 'org_3E8gh2R55tXz1luHBdAKWJG6pIL';
delete from public.prompt_templates    where clerk_org_id = 'org_3E8gh2R55tXz1luHBdAKWJG6pIL';
delete from public.gateway_api_keys    where clerk_org_id = 'org_3E8gh2R55tXz1luHBdAKWJG6pIL';
delete from public.provider_keys       where clerk_org_id = 'org_3E8gh2R55tXz1luHBdAKWJG6pIL';
delete from public.org_guardrails      where clerk_org_id = 'org_3E8gh2R55tXz1luHBdAKWJG6pIL';
delete from public.org_hallucination_settings where clerk_org_id = 'org_3E8gh2R55tXz1luHBdAKWJG6pIL';
delete from public.org_budgets         where clerk_org_id = 'org_3E8gh2R55tXz1luHBdAKWJG6pIL';

-- =============================================================================
-- 1. users  (PK clerk_user_id) — primary admin for the org page
-- =============================================================================
insert into public.users (clerk_user_id, email, first_name, last_name, image_url, username, role, created_at, updated_at) values
  ('user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', 'rajarshipatel@100xhospitality.com', 'Rajarshi', 'Patel', 'https://i.pravatar.cc/150?u=rajarshi', 'rajarshi',  'admin', now() - interval '180 days', now() - interval '2 days')
on conflict (clerk_user_id) do update
  set email = excluded.email, first_name = excluded.first_name, last_name = excluded.last_name,
      image_url = excluded.image_url, username = excluded.username, role = excluded.role;

-- =============================================================================
-- 2. organizations  (FK created_by → users) — log_payloads ON so payload rows show
-- =============================================================================
insert into public.organizations (clerk_org_id, name, slug, image_url, created_by, log_payloads, created_at, updated_at) values
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', 'Lumina AI', 'lumina-ai', 'https://i.pravatar.cc/150?u=lumina-ai', 'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', true, now() - interval '180 days', now() - interval '2 days')
on conflict (clerk_org_id) do update
  set name = excluded.name, slug = excluded.slug, image_url = excluded.image_url,
      log_payloads = excluded.log_payloads;

-- =============================================================================
-- 3. organization_members  (FK org + user) — single admin member
-- =============================================================================
insert into public.organization_members (clerk_org_id, clerk_user_id, role, created_at, updated_at) values
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', 'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', 'admin',  now() - interval '180 days', now() - interval '180 days')
on conflict (clerk_org_id, clerk_user_id) do update set role = excluded.role;

-- =============================================================================
-- 4. provider_keys  (FK org + created_by) — both supported providers (unique per provider)
--    Ciphertext/iv/authTag are opaque hex blobs (never displayed); key_preview is
--    the only user-visible fragment.
-- =============================================================================
insert into public.provider_keys (clerk_org_id, provider, encrypted_key, key_iv, key_auth_tag, key_preview, created_by, created_at, updated_at) values
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', 'openai',    '7d9a4f2c8e1b6035c4a87e51f0b3d296e8a15c7f4b209d63f8e2a41c5d907b38a6f13e84c2b5d70e9615f4a8d3c2b790', '4f8a1c3e9b2d6075a3c8e1f4', 'c7e2a94f1b8d3650e9a4c2f78b1d5e30', 'sk-...A8c2',     'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', now() - interval '170 days', now() - interval '30 days'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', 'anthropic', '2b6e9d41f7a30c85e1b94d27f6a08c53d9e14b78a2f5c690b3d81e47f2a95c06e7b31d84f9a2c650d8e4b17a3f6c9025', '9c2e5a71d4f8b3069e1c4a72', '5a1d8f34c9b2e670a4f1d8c35b9e2071', 'sk-ant-...Qk91', 'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', now() - interval '95 days',  now() - interval '7 days');

-- =============================================================================
-- 5. gateway_api_keys  (FK org + created_by) — active+used, active+unused, revoked
-- =============================================================================
insert into public.gateway_api_keys (clerk_org_id, name, key_hash, key_prefix, last4, created_by, created_at, last_used_at, revoked_at) values
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', 'Production',    'e3b9c1a44f2d8c07b65a19e8d4c2f37a90b1e6d84f5c2a3b7e9d0c14a6f8b25c', 'ag_live_8kQ', 'k3Qz', 'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', now() - interval '160 days', now() - interval '4 minutes', null),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', 'Staging',       '1c7f4e92ab35d608e9c2a1f74b8d3065f2e9c4a71d8b5306a9e1c4f72d8b3650', 'ag_live_mR4', 'm7Lp', 'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', now() - interval '60 days',  now() - interval '3 hours',   null),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', 'CI Pipeline',   '9a4d2c7e1f8b3650c9e2a4f71b8d5306e9a1c4f72d8b365091e4c2a7f8d1b035', 'ag_live_tW2', 'w2Rt', 'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', now() - interval '20 days',  null,                         null),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', 'Legacy Server', '5f2e9c4a71d8b3065a9e1c4f72d8b365091e4c2a7f8d1b0359c7e4a2f1d8b630', 'ag_live_pY9', 'p9Yx', 'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', now() - interval '140 days', now() - interval '50 days',   now() - interval '40 days');

-- =============================================================================
-- 6. model_pricing  (global catalog; PK model_name) — every model used in logs
-- =============================================================================
insert into public.model_pricing
  (model_name, provider, mode, input_cost_per_token, output_cost_per_token,
   cache_creation_input_token_cost, cache_read_input_token_cost, output_cost_per_reasoning_token,
   max_input_tokens, max_output_tokens, supports_prompt_caching, supports_reasoning, last_synced_at)
values
  ('gpt-4o',                       'openai',    'chat', 0.0000025,   0.0000100,  null,         0.00000125, null,        128000, 16384, true,  false, now() - interval '6 hours'),
  ('gpt-4o-mini',                  'openai',    'chat', 0.00000015,  0.0000006,  null,         0.000000075,null,        128000, 16384, true,  false, now() - interval '6 hours'),
  ('gpt-4.1',                      'openai',    'chat', 0.0000020,   0.0000080,  null,         0.00000050, null,        1047576,32768, true,  false, now() - interval '6 hours'),
  ('o3-mini',                      'openai',    'chat', 0.0000011,   0.0000044,  null,         0.00000055, 0.0000044,   200000, 100000,true,  true,  now() - interval '6 hours'),
  ('claude-3-5-sonnet-20241022',   'anthropic', 'chat', 0.0000030,   0.0000150,  0.00000375,   0.00000030, null,        200000, 8192,  true,  false, now() - interval '6 hours'),
  ('claude-3-5-haiku-20241022',    'anthropic', 'chat', 0.0000008,   0.0000040,  0.00000100,   0.00000008, null,        200000, 8192,  true,  false, now() - interval '6 hours'),
  ('claude-3-opus-20240229',       'anthropic', 'chat', 0.0000150,   0.0000750,  0.00001875,   0.00000150, null,        200000, 4096,  true,  false, now() - interval '6 hours')
on conflict (model_name) do update
  set provider = excluded.provider, input_cost_per_token = excluded.input_cost_per_token,
      output_cost_per_token = excluded.output_cost_per_token,
      cache_creation_input_token_cost = excluded.cache_creation_input_token_cost,
      cache_read_input_token_cost = excluded.cache_read_input_token_cost,
      output_cost_per_reasoning_token = excluded.output_cost_per_reasoning_token,
      supports_prompt_caching = excluded.supports_prompt_caching,
      supports_reasoning = excluded.supports_reasoning,
      last_synced_at = excluded.last_synced_at;

-- pricing_sync_logs (global audit) — completed, failed, running (fixed UUIDs → re-runnable)
insert into public.pricing_sync_logs
  (id, started_at, completed_at, models_fetched, models_upserted, models_changed, changes, high_changes, status, error, created_at)
values
  ('11111111-1111-1111-1111-111111111111', now() - interval '6 hours',  now() - interval '6 hours'  + interval '14 seconds', 312, 312, 3,
     '[{"model":"gpt-4o","field":"output_cost_per_token","old_value":0.000012,"new_value":0.00001,"change_pct":-16.7},{"model":"claude-3-5-haiku-20241022","field":"input_cost_per_token","old_value":0.000001,"new_value":0.0000008,"change_pct":-20.0},{"model":"o3-mini","field":"input_cost_per_token","old_value":0.0000013,"new_value":0.0000011,"change_pct":-15.4}]'::jsonb,
     '[{"model":"claude-3-5-haiku-20241022","field":"input_cost_per_token","old_value":0.000001,"new_value":0.0000008,"change_pct":-20.0}]'::jsonb,
     'completed', null, now() - interval '6 hours'),
  ('22222222-2222-2222-2222-222222222222', now() - interval '30 hours', now() - interval '30 hours' + interval '11 seconds', 311, 311, 0,
     '[]'::jsonb, '[]'::jsonb, 'completed', null, now() - interval '30 hours'),
  ('33333333-3333-3333-3333-333333333333', now() - interval '54 hours', now() - interval '54 hours' + interval '3 seconds',  0,   0,   0,
     null, null, 'failed', 'LiteLLM registry fetch failed: 503 Service Unavailable', now() - interval '54 hours'),
  ('44444444-4444-4444-4444-444444444444', now() - interval '90 seconds', null, null, null, null, null, null, 'running', null, now() - interval '90 seconds')
on conflict (id) do nothing;

-- =============================================================================
-- 7. request_logs  (the analytics workhorse) — ~1500 rows over the last 90 days
--    Traffic is split 50/50 between OpenAI and Anthropic (row n's parity picks
--    the provider, then a random model within it) so both providers carry a
--    similar number of requests.
--    Covers: ok/error, all error_types, 200/4xx/429/5xx, cached + reasoning +
--    cache-creation tokens, retries, intelligent routing, budget metadata,
--    rate-limit snapshots, env/feature/customer_user_id metadata, prompt-analytics
--    tags (prompt_name derived from the feature so Prompt Analytics stays coherent;
--    present on ~60% of rows), gateway_request_id (mig 028), the async
--    Hallucination Detection verdict (mig 037) on ~25% of successful rows, and the
--    per-response Response Score (mig 040) on every successful row — computed
--    exactly as src/scoring/response-score.ts does (Reliability 0.45 +
--    Latency 0.20 + Trustworthiness 0.35, re-normalized over present components).
--    Feature tags match the org's feature routing policies (chat, support,
--    code_assistant, translation) plus the other live product surfaces.
-- =============================================================================
with catalog(provider, model, in_cost, out_cost) as (
  values
    ('openai',    'gpt-4o',                     0.0000025,  0.0000100),
    ('openai',    'gpt-4o-mini',                0.00000015, 0.0000006),
    ('openai',    'gpt-4.1',                    0.0000020,  0.0000080),
    ('openai',    'o3-mini',                    0.0000011,  0.0000044),
    ('anthropic', 'claude-3-5-sonnet-20241022', 0.0000030,  0.0000150),
    ('anthropic', 'claude-3-5-haiku-20241022',  0.0000008,  0.0000040),
    ('anthropic', 'claude-3-opus-20240229',     0.0000150,  0.0000750)
),
gen as (
  select
    g.n,
    c.provider, c.model, c.in_cost, c.out_cost,
    -- weight timestamps toward recent days so 24h/7d windows are well-populated
    (now() - (power(random(), 1.6) * interval '90 days')) as started_at,
    (200  + floor(random() * 6000))::int as input_tokens,
    (50   + floor(random() * 2800))::int as output_tokens,
    random()                 as r_err,
    floor(random() * 5)::int as err_pick,
    random()                 as r_route,
    floor(random() * 5)::int as goal_pick,
    random()                 as r_retry,
    floor(random() * 3)::int as retry_extra,               -- 0..2 extra HTTP retries
    random()                 as r_cache,
    random()                 as r_rl,
    random()                 as r_hall,                     -- Hallucination sampling roll
    (55 + floor(random() * 44))::int as hall_base,         -- judge confidence 55..98
    floor(random() * 3)::int as expl_pick,                  -- which judge rationale variant
    floor(random() * 5)::int as user_pick,
    random()                 as r_prompt,                   -- does this request carry prompt-analytics tags?
    (array['v1','v2','v3'])[1 + floor(random() * 3)::int] as prompt_version,
    (250   + floor(random() * 3800))::int as lat_ok,        -- success latency band
    (80    + floor(random() * 600))::int  as lat_err_fast,  -- fail-early errors
    (20000 + floor(random() * 15000))::int as lat_err_slow, -- timeout errors
    (array['production','production','production','staging','development'])[1 + floor(random() * 5)::int] as env,
    (array['chat','support','summarize','search','classify','code_assistant','translation','rag','agent'])[1 + floor(random() * 9)::int] as feature
  from generate_series(1, 1500) as g(n)
  -- 50/50 provider split: even rows → OpenAI, odd rows → Anthropic; random model within.
  cross join lateral (
    select * from catalog k
    where k.provider = case when g.n % 2 = 0 then 'openai' else 'anthropic' end
    order by random() limit 1
  ) c
),
calc as (
  select *,
    (r_err < 0.085)                                   as is_error,
    (input_tokens + output_tokens)                    as total_tokens,
    case when r_cache < 0.30 then floor(input_tokens * random() * 0.5)::int else 0 end as cached_input_tokens,
    case when model = 'o3-mini' then floor(output_tokens * random() * 0.6)::int else 0 end as reasoning_tokens,
    case when provider = 'anthropic' and r_cache < 0.18 then floor(random() * 800)::int else 0 end as cache_creation_input_tokens,
    case when r_retry < 0.10 then 1 + retry_extra else 0 end as retry_count,
    case when (r_err < 0.085) and err_pick = 4 then lat_err_slow
         when (r_err < 0.085)                 then lat_err_fast
         else lat_ok end                              as latency_ms
  from gen
),
scored as (
  select *,
    -- Hallucination Detection: the LLM-as-a-Judge samples ~25% of successful
    -- responses (org sample_rate = 25). Confidence is HIGH = trustworthy.
    case when not is_error and r_hall < 0.25 then hall_base else null end as hall_conf
  from calc
),
scored2 as (
  select *,
    -- Risk is the inverse of confidence (see documentation/22-hallucination.md).
    case when hall_conf is null   then null
         when hall_conf >= 80     then 'low'
         when hall_conf >= 60     then 'medium'
         else                          'high' end as hall_risk,
    -- Response Score components (src/scoring/response-score.ts):
    greatest(40, 100 - 20 * retry_count)          as rel_score,
    case when latency_ms <= 2000  then 100
         when latency_ms >= 60000 then 40
         else round(100 - ((latency_ms - 2000)::numeric / 58000) * 60)::int end as lat_score
  from scored
),
scored3 as (
  select *,
    -- final = round( Σ(componentᵢ·weightᵢ) / Σ(weightᵢ present) ); errors are unscored.
    case when is_error then null
         when hall_conf is not null
           then round(rel_score * 0.45 + lat_score * 0.20 + hall_conf * 0.35)::int
         else round((rel_score * 0.45 + lat_score * 0.20) / 0.65)::int end as resp_score
  from scored2
)
insert into public.request_logs (
  clerk_org_id, clerk_user_id, provider, model,
  input_tokens, output_tokens, total_tokens,
  cached_input_tokens, reasoning_tokens, cache_creation_input_tokens,
  cost_usd, latency_ms, status, error_message, error_type, provider_status_code,
  provider_request_id, gateway_request_id, rate_limit, metadata, started_at,
  retry_count, retry_events,
  requested_model, routing_goal, routing_reason,
  budget_limit_usd, budget_usage_percent, budget_policy, budget_action,
  hallucination_confidence, hallucination_risk, hallucination_explanation, hallucination_evaluated_at,
  response_score, response_score_breakdown, response_scored_at
)
select
  'org_3E8gh2R55tXz1luHBdAKWJG6pIL',
  -- every row is attributed to the single seeded admin user (never null)
  'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb',
  provider, model,
  input_tokens, output_tokens, total_tokens,
  cached_input_tokens, reasoning_tokens, cache_creation_input_tokens,
  -- cost: priced only on success (errors fail pre-billing → null, coalesced to 0 downstream)
  case when is_error then null
       else round(((input_tokens - cached_input_tokens) * in_cost
                   + cached_input_tokens * in_cost * 0.5
                   + output_tokens * out_cost
                   + cache_creation_input_tokens * in_cost * 1.25)::numeric, 6) end,
  latency_ms,
  case when is_error then 'error' else 'ok' end,
  case when is_error then
    (array['Rate limit reached for requests','Upstream provider error (500)','Service unavailable (503)','Invalid request: messages array empty','Upstream request timed out'])[1 + err_pick]
  else null end,
  case when not is_error then null
       when err_pick = 0 then 'rate_limit'
       when err_pick = 1 then 'upstream_error'
       when err_pick = 2 then 'upstream_error'
       when err_pick = 3 then 'invalid_request'
       else 'timeout' end,
  case when not is_error then 200
       when err_pick = 0 then 429
       when err_pick = 1 then 500
       when err_pick = 2 then 503
       when err_pick = 3 then 400
       else null end,
  case when is_error and err_pick = 4 then null else 'req_' || substr(md5(random()::text), 1, 24) end,
  -- gateway_request_id: the req_<uuid> minted at entry (mig 028), returned as x-gateway-request-id
  'req_' || replace(gen_random_uuid()::text, '-', ''),
  -- rate_limit snapshot: on 429s and ~25% of OpenAI/Anthropic successes (headroom dashboards)
  case when (is_error and err_pick = 0) or (not is_error and r_rl < 0.25) then
    jsonb_build_object(
      'requests', jsonb_build_object('limit', 10000, 'remaining', floor(random() * 10000)::int, 'resetAt', to_char(now() + interval '1 minute', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')),
      'tokens',   jsonb_build_object('limit', 2000000, 'remaining', floor(random() * 2000000)::int, 'resetAt', to_char(now() + interval '1 minute', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')),
      'retryAfterSeconds', case when is_error and err_pick = 0 then floor(random() * 30 + 1)::int else null end)
  else null end,
  jsonb_build_object(
    'env', env,
    'feature', feature,
    'customer_user_id', (array['usr_alice_8a92','usr_bob_4xk2','usr_carol_9pq7','usr_dave_2mb5','usr_erin_7nf1'])[1 + user_pick])
  -- Prompt-analytics tags are optional: only ~60% of requests carry them, and when
  -- absent the keys are omitted entirely (mirrors pickMetadata dropping nulls).
  -- prompt_name is derived from the feature so per-prompt analytics stay coherent.
  || case when r_prompt < 0.60 then
       jsonb_build_object(
         'prompt_name',
         case feature
           when 'chat'           then 'General Assistant'
           when 'support'        then 'Customer Support Bot'
           when 'summarize'      then 'Doc Summarizer'
           when 'search'         then 'Search Assistant'
           when 'classify'       then 'Data Classifier'
           when 'code_assistant' then 'Code Reviewer'
           when 'translation'    then 'Translation Helper'
           when 'rag'            then 'Knowledge Base Q&A'
           else                       'Research Agent'
         end,
         'prompt_version', prompt_version)
     else '{}'::jsonb end,
  started_at,
  retry_count,
  case when retry_count > 0 then
    jsonb_build_array(jsonb_build_object('attempt', 1, 'status', (array[429,500,503,null])[1 + floor(random()*4)::int], 'delayMs', floor(random() * 2000 + 200)::int))
  else null end,
  -- intelligent routing on ~22% of requests (requested_model = 'auto')
  case when r_route < 0.22 then 'auto' else null end,
  case when r_route < 0.22 then (array['input_token','cheapest','fastest','best_quality','balanced'])[1 + goal_pick] else null end,
  case when r_route < 0.22 then
    (array['Matched input-token rule: prompt_tokens > 50000 → claude-3-5-sonnet-20241022','Cheapest model meeting context window','Lowest p95 latency for this model class','Highest quality tier selected','Balanced cost/quality trade-off'])[1 + goal_pick]
  else null end,
  -- budget metadata only on current-month rows (org has a budget enabled)
  case when started_at >= date_trunc('month', now()) then 500.00 else null end,
  case when started_at >= date_trunc('month', now()) then round((random() * 95)::numeric, 2) else null end,
  case when started_at >= date_trunc('month', now()) then 'fallback_model' else null end,
  case when started_at >= date_trunc('month', now()) then
    (array['none','none','none','none','none','none','none','none','alert_sent','fallback_applied'])[1 + floor(random() * 10)::int]
  else null end,
  -- Hallucination Detection verdict (mig 037): null unless sampled + successful.
  -- Explanations are varied judge rationales matched to the risk band.
  hall_conf,
  hall_risk,
  case when hall_conf is null then null
       when hall_conf >= 80 then (array[
         'All factual claims are directly supported by the prompt context and widely established knowledge.',
         'The response is well grounded; dates, names, and figures check out against the provided material.',
         'The answer is accurate and appropriately hedged where the source material is incomplete.'])[1 + expl_pick]
       when hall_conf >= 60 then (array[
         'Mostly grounded, but one statistic could not be verified against the provided context.',
         'The core answer is correct; a supporting detail appears to be extrapolated beyond the source.',
         'The summary is faithful overall, though one attribution could not be confirmed.'])[1 + expl_pick]
       else (array[
         'The response cites a specific figure that does not appear in the provided context and may be fabricated.',
         'Several claims conflict with the source material; the model appears to have invented supporting details.',
         'Named entities in the answer could not be traced to the prompt or to common knowledge; treat as unreliable.'])[1 + expl_pick] end,
  case when hall_conf is null then null else started_at + interval '4 seconds' end,
  -- Response Score (mig 040): base written on insert; re-written with trustworthiness
  -- folded in when a hallucination verdict exists. Null on errored/unscored rows.
  resp_score,
  case when is_error then null else
    jsonb_build_object(
      'version', 1,
      'score', resp_score,
      'components',
        jsonb_build_object(
          'reliability', jsonb_build_object('value', rel_score, 'weight', 0.45),
          'latency',     jsonb_build_object('value', lat_score, 'weight', 0.20))
        || case when hall_conf is not null
                then jsonb_build_object('trustworthiness', jsonb_build_object('value', hall_conf, 'weight', 0.35))
                else '{}'::jsonb end,
      'coverage', case when hall_conf is not null
                       then '["reliability","latency","trustworthiness"]'::jsonb
                       else '["reliability","latency"]'::jsonb end,
      'inputs',
        jsonb_build_object('status', 'ok', 'latencyMs', latency_ms, 'retryCount', retry_count)
        || case when hall_conf is not null
                then jsonb_build_object('hallucinationConfidence', hall_conf)
                else '{}'::jsonb end)
  end,
  case when is_error then null
       when hall_conf is not null then started_at + interval '4 seconds'
       else started_at end
from scored3;

-- 7b. Guaranteed last-hour rate-limit rows so the "headroom" widget (now()-1h
--     window, DISTINCT ON provider) always renders for BOTH providers.
insert into public.request_logs (
  clerk_org_id, clerk_user_id, provider, model, input_tokens, output_tokens, total_tokens,
  cost_usd, latency_ms, status, provider_status_code, provider_request_id, gateway_request_id, rate_limit, metadata, started_at,
  budget_limit_usd, budget_usage_percent, budget_policy, budget_action,
  response_score, response_score_breakdown, response_scored_at
) values
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb','openai','gpt-4o',1200,640,1840,
     0.0094, 1320, 'ok', 200, 'req_9f2c41ab7d3e58061c4a9e27', 'req_c4a81f3e9b2d60751c8e4f2a9b3d5170',
     '{"requests":{"limit":10000,"remaining":8740,"resetAt":"2099-01-01T00:00:00Z"},"tokens":{"limit":2000000,"remaining":1540000,"resetAt":"2099-01-01T00:00:00Z"}}'::jsonb,
     jsonb_build_object('env','production','feature','support','customer_user_id','usr_alice_8a92','prompt_name','Customer Support Bot','prompt_version','v2'), now() - interval '12 minutes', 500.00, 41.20, 'fallback_model', 'none',
     100, '{"version":1,"score":100,"components":{"reliability":{"value":100,"weight":0.45},"latency":{"value":100,"weight":0.20}},"coverage":["reliability","latency"],"inputs":{"status":"ok","latencyMs":1320,"retryCount":0}}'::jsonb, now() - interval '12 minutes'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb','anthropic','claude-3-5-sonnet-20241022',2100,900,3000,
     0.0198, 1880, 'ok', 200, 'req_7e1b94d27f6a30c85e2d4189', 'req_5d907b38a6f13e84c2b5d70e9615f4a8',
     '{"requests":{"limit":4000,"remaining":1220,"resetAt":"2099-01-01T00:00:00Z"},"tokens":{"limit":400000,"remaining":86000,"resetAt":"2099-01-01T00:00:00Z"},"inputTokens":{"limit":200000,"remaining":40000},"outputTokens":{"limit":80000,"remaining":12000}}'::jsonb,
     jsonb_build_object('env','production','feature','rag','customer_user_id','usr_bob_4xk2','prompt_name','Knowledge Base Q&A','prompt_version','v3'), now() - interval '7 minutes', 500.00, 41.20, 'fallback_model', 'none',
     100, '{"version":1,"score":100,"components":{"reliability":{"value":100,"weight":0.45},"latency":{"value":100,"weight":0.20}},"coverage":["reliability","latency"],"inputs":{"status":"ok","latencyMs":1880,"retryCount":0}}'::jsonb, now() - interval '7 minutes');

-- 7c. Hand-crafted edge cases for top-N widgets (most-expensive request, big reasoning spend)
insert into public.request_logs (
  clerk_org_id, clerk_user_id, provider, model, input_tokens, output_tokens, total_tokens,
  cached_input_tokens, reasoning_tokens, cost_usd, latency_ms, status, provider_status_code,
  provider_request_id, gateway_request_id, metadata, started_at, requested_model, routing_goal, routing_reason,
  budget_limit_usd, budget_usage_percent, budget_policy, budget_action,
  hallucination_confidence, hallucination_risk, hallucination_explanation, hallucination_evaluated_at,
  response_score, response_score_breakdown, response_scored_at
) values
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb','anthropic','claude-3-opus-20240229',180000,4000,184000,
     0, 0, 3.0000, 9400, 'ok', 200, 'req_2f8d1b0359c7e4a2f1d8b630', 'req_91e4c2a7f8d1b0359c7e4a2f1d8b6305',
     jsonb_build_object('env','production','feature','agent','customer_user_id','usr_alice_8a92','prompt_name','Research Agent','prompt_version','v1'), now() - interval '2 days',
     'auto','best_quality','Highest quality tier selected for long-context agent run', 500.00, 88.50, 'fallback_model', 'alert_sent',
     -- sampled + judged: rel 100, lat 92 (9.4s), trust 82 → round(100*0.45+92*0.20+82*0.35)=92
     82, 'low', 'The response is well grounded; dates, names, and figures check out against the provided material.', now() - interval '2 days' + interval '5 seconds',
     92, '{"version":1,"score":92,"components":{"reliability":{"value":100,"weight":0.45},"latency":{"value":92,"weight":0.20},"trustworthiness":{"value":82,"weight":0.35}},"coverage":["reliability","latency","trustworthiness"],"inputs":{"status":"ok","latencyMs":9400,"retryCount":0,"hallucinationConfidence":82}}'::jsonb, now() - interval '2 days' + interval '5 seconds'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb','openai','o3-mini',12000,40000,52000,
     0, 28000, 0.1893, 31000, 'ok', 200, 'req_a4f71b8d53069e1c4f72d8b3', 'req_650d8e4b17a3f6c90252b6e9d41f7a30',
     jsonb_build_object('env','production','feature','code_assistant','customer_user_id','usr_carol_9pq7','prompt_name','Code Reviewer','prompt_version','v2'), now() - interval '5 hours',
     null,null,null, 500.00, 72.10, 'fallback_model', 'none',
     null, null, null, null,
     -- unsampled: rel 100, lat 70 (31s) → round((100*0.45+70*0.20)/0.65)=91
     91, '{"version":1,"score":91,"components":{"reliability":{"value":100,"weight":0.45},"latency":{"value":70,"weight":0.20}},"coverage":["reliability","latency"],"inputs":{"status":"ok","latencyMs":31000,"retryCount":0}}'::jsonb, now() - interval '5 hours');

-- =============================================================================
-- 8. request_log_payloads  (1:1 with request_logs; org has log_payloads = true)
--    Attach payloads to the 120 most recent rows so the log detail modal renders
--    real conversations. Each payload is drawn from a bank of realistic
--    prompt/response pairs matched to the request's feature tag, so what the
--    viewer shows is coherent with the analytics dimensions on the same row.
-- =============================================================================
with bank(feature, system_prompt, user_prompt, assistant_response) as (
  values
    -- chat / General Assistant ------------------------------------------------
    ('chat', 'You are a helpful, accurate assistant. Answer clearly and concisely.',
     'What is the capital of the United States?',
     'The capital of the United States is Washington, D.C. It has served as the national capital since 1800 and is home to the three branches of the federal government: the White House, the Capitol, and the Supreme Court.'),
    ('chat', 'You are a helpful, accurate assistant. Answer clearly and concisely.',
     'What is 32 + 8?',
     '32 + 8 = 40.'),
    ('chat', 'You are a helpful, accurate assistant. Answer clearly and concisely.',
     'Tell me a funny joke.',
     'Why do programmers prefer dark mode? Because light attracts bugs.'),
    ('chat', 'You are a helpful, accurate assistant. Answer clearly and concisely.',
     'Where was Microsoft founded?',
     'Microsoft was founded in Albuquerque, New Mexico, in April 1975 by Bill Gates and Paul Allen. The company relocated to the Seattle area in 1979 and is now headquartered in Redmond, Washington.'),
    ('chat', 'You are a helpful, accurate assistant. Answer clearly and concisely.',
     'How many liters are in a US gallon?',
     'One US gallon equals approximately 3.785 liters. For quick mental math, 4 gallons is a bit over 15 liters.'),
    ('chat', 'You are a helpful, accurate assistant. Answer clearly and concisely.',
     'What year did the first person walk on the Moon, and who was it?',
     'Neil Armstrong became the first person to walk on the Moon on July 20, 1969, during the Apollo 11 mission. He was followed onto the surface about 19 minutes later by Buzz Aldrin, while Michael Collins remained in lunar orbit aboard the command module.'),

    -- support / Customer Support Bot -----------------------------------------
    ('support', 'You are a friendly, concise customer support agent. Resolve the issue in as few steps as possible and offer a follow-up path.',
     'I was charged twice for my subscription this month. Can you help?',
     'Sorry about that — a duplicate charge is usually a retried payment that both settled. Here is what I can do: I have flagged the second charge for an automatic refund, which typically lands back on your card within 5–7 business days. You will get a confirmation email with the refund reference. If you do not see it by then, reply to that email and we will escalate it to billing directly.'),
    ('support', 'You are a friendly, concise customer support agent. Resolve the issue in as few steps as possible and offer a follow-up path.',
     'How do I reset my password?',
     'You can reset it in under a minute: 1) Go to the sign-in page and click "Forgot password?". 2) Enter the email on your account — you will receive a reset link within a couple of minutes (check spam if not). 3) The link is valid for 30 minutes; choose a new password of at least 12 characters. If the email never arrives, your account may be under a different address — let me know and I can look it up.'),
    ('support', 'You are a friendly, concise customer support agent. Resolve the issue in as few steps as possible and offer a follow-up path.',
     'Can I export my data before canceling my account?',
     'Absolutely. Go to Settings → Account → Export Data and you can download a full archive (CSV for tables, JSON for configuration) — it is usually ready within a few minutes for most accounts. Your export stays available for 30 days after cancellation as well, so you will not lose access to it the moment you cancel.'),
    ('support', 'You are a friendly, concise customer support agent. Resolve the issue in as few steps as possible and offer a follow-up path.',
     'My invoice shows tax but we are tax-exempt. How do I fix this?',
     'Thanks for flagging that. Upload your tax-exemption certificate under Settings → Billing → Tax Details and it will apply to future invoices automatically. For this invoice, I have opened a correction request — billing will reissue it without tax and credit the difference within 3 business days. You will receive both the corrected invoice and the credit note by email.'),

    -- summarize / Doc Summarizer ----------------------------------------------
    ('summarize', 'Summarize the provided document into clear, skimmable bullet points. Preserve concrete numbers and decisions.',
     'Summarize these meeting notes: The Q2 revenue review covered three items. Revenue grew 18% quarter over quarter, driven mostly by the enterprise tier. Churn rose from 2.1% to 2.6%, concentrated in the starter plan. The team agreed to ship annual billing by August 15 and to hire two more support engineers before the holiday season.',
     E'- Q2 revenue grew 18% QoQ, driven primarily by the enterprise tier.\n- Churn increased from 2.1% to 2.6%, concentrated in the starter plan.\n- Decision: launch annual billing by August 15.\n- Decision: hire two additional support engineers before the holiday season.'),
    ('summarize', 'Summarize the provided document into clear, skimmable bullet points. Preserve concrete numbers and decisions.',
     'Summarize this incident report: At 09:42 UTC the checkout API began returning 502s. On-call identified a bad deploy of the payments service at 09:37 and rolled back at 09:58. Error rates returned to baseline by 10:04. Roughly 3% of checkout attempts failed during the window. Follow-ups: add a canary stage to the payments deploy pipeline and alert on 502 rate above 0.5%.',
     E'- Checkout API returned 502s starting 09:42 UTC; root cause was a payments service deploy at 09:37.\n- Rolled back at 09:58; error rates back to baseline by 10:04 (22-minute impact window).\n- ~3% of checkout attempts failed during the incident.\n- Follow-ups: add a canary stage to the payments deploy pipeline; alert when the 502 rate exceeds 0.5%.'),
    ('summarize', 'Summarize the provided document into clear, skimmable bullet points. Preserve concrete numbers and decisions.',
     'Summarize this policy update: Starting October 1, all guest refunds requested more than 48 hours before check-in are processed automatically at 100%. Refunds requested within 48 hours are 50% unless the property opts into flexible cancellation. No-shows are non-refundable. Property owners will see refund analytics in the September dashboard release.',
     E'- Effective October 1: refunds requested >48h before check-in are automatic and 100%.\n- Within 48h of check-in: 50% refund, unless the property has opted into flexible cancellation.\n- No-shows remain non-refundable.\n- Refund analytics ship to property owners in the September dashboard release.'),

    -- search / Search Assistant -----------------------------------------------
    ('search', 'You are a research assistant. Give a direct, well-organized answer with the key facts up front.',
     'What are the main differences between REST and GraphQL APIs?',
     'The core difference is who decides the shape of the response. REST exposes fixed endpoints that return predetermined structures, so clients often over-fetch or make several round trips. GraphQL exposes a single endpoint where the client specifies exactly which fields it needs, which suits complex UIs and mobile clients. REST is simpler to cache (standard HTTP semantics) and easier to reason about operationally; GraphQL needs query-level caching and cost controls but removes versioning pain. Many teams use REST for public, cache-heavy APIs and GraphQL for product frontends.'),
    ('search', 'You are a research assistant. Give a direct, well-organized answer with the key facts up front.',
     'What are the best practices for storing API keys securely?',
     'The short list: 1) Never commit keys to source control — use environment variables or a secrets manager (Vault, AWS Secrets Manager, Doppler). 2) Encrypt keys at rest with a strong algorithm such as AES-256-GCM and keep the encryption key separate from the database. 3) Store only a hash of keys you issue to others, and show the raw value exactly once at creation. 4) Scope keys narrowly and rotate them on a schedule. 5) Log key usage (prefix only, never the raw value) so leaked keys can be traced and revoked quickly.'),
    ('search', 'You are a research assistant. Give a direct, well-organized answer with the key facts up front.',
     'How does prompt caching reduce LLM costs?',
     'Prompt caching lets a provider reuse the computed state of a prompt prefix it has seen recently, so repeated tokens are billed at a steep discount — typically 50–90% off input pricing. It pays off when many requests share a long, stable prefix: a large system prompt, few-shot examples, or a document being asked multiple questions. To benefit, keep the shared prefix byte-identical and put variable content at the end of the prompt. For chat products with long system prompts, caching alone often cuts input spend by a third or more.'),

    -- classify / Data Classifier ----------------------------------------------
    ('classify', 'Classify the sentiment of the customer message as positive, negative, or neutral. Respond with JSON only: {"sentiment": string, "confidence": number}.',
     'The checkout flow keeps crashing and support has not replied in two days. I am about to switch providers.',
     '{"sentiment": "negative", "confidence": 0.97}'),
    ('classify', 'Classify the sentiment of the customer message as positive, negative, or neutral. Respond with JSON only: {"sentiment": string, "confidence": number}.',
     'Honestly the new dashboard is fantastic — the cost breakdown saved us hours during our budget review.',
     '{"sentiment": "positive", "confidence": 0.95}'),
    ('classify', 'Classify the sentiment of the customer message as positive, negative, or neutral. Respond with JSON only: {"sentiment": string, "confidence": number}.',
     'Received the March invoice, forwarding it to accounting.',
     '{"sentiment": "neutral", "confidence": 0.91}'),

    -- code_assistant / Code Reviewer -------------------------------------------
    ('code_assistant', 'You are a senior engineer reviewing code. Point out real bugs first, then style. Be specific and brief.',
     E'Review this function:\n\nfunction debounce(fn, ms) {\n  let t;\n  return (...args) => {\n    clearTimeout(t);\n    t = setTimeout(() => fn(...args), ms);\n  };\n}',
     'The implementation is correct for the common case. Two things worth addressing: 1) `this` is lost — if the debounced function is used as a method, `fn(...args)` runs unbound. Capture the call context and use `fn.apply(ctx, args)`. 2) There is no way to cancel or flush a pending call, which callers usually need on unmount; consider attaching `cancel()` (clearTimeout) and `flush()` methods to the returned function. Style is fine otherwise.'),
    ('code_assistant', 'You are a senior engineer reviewing code. Point out real bugs first, then style. Be specific and brief.',
     E'Why does my Python loop skip the last element?\n\nfor i in range(len(items) - 1):\n    process(items[i])',
     '`range(len(items) - 1)` stops one short: for a 5-item list it yields 0–3, so `items[4]` is never processed. Use `range(len(items))` — or better, iterate directly: `for item in items: process(item)`. The `- 1` pattern is only correct when you intentionally pair adjacent elements, e.g. comparing `items[i]` with `items[i + 1]`.'),
    ('code_assistant', 'You are a senior engineer reviewing code. Point out real bugs first, then style. Be specific and brief.',
     E'Is this SQL vulnerable?\n\nquery = "SELECT * FROM users WHERE email = \'" + email + "\'"',
     'Yes — this is a classic SQL injection. Any value of `email` containing a quote breaks out of the string literal; an input like `'' OR ''1''=''1` returns every row. Never build SQL with string concatenation. Use a parameterized query (`SELECT * FROM users WHERE email = $1` with the value bound separately), which keeps data and code separate at the protocol level. Also consider selecting explicit columns instead of `*`.'),

    -- translation / Translation Helper -----------------------------------------
    ('translation', 'Translate the text accurately, preserving tone and formality. Return only the translation.',
     'Translate to Spanish: "Your reservation is confirmed for Friday at 7 PM. We look forward to welcoming you."',
     'Su reserva está confirmada para el viernes a las 7 de la tarde. Esperamos darle la bienvenida.'),
    ('translation', 'Translate the text accurately, preserving tone and formality. Return only the translation.',
     'Translate to French: "Breakfast is served daily from 7 to 10 AM in the main dining room."',
     'Le petit-déjeuner est servi tous les jours de 7 h à 10 h dans la salle à manger principale.'),
    ('translation', 'Translate the text accurately, preserving tone and formality. Return only the translation.',
     'Translate to German: "Late checkout is available until 2 PM for a small fee. Please ask at the front desk."',
     'Ein später Check-out ist gegen eine geringe Gebühr bis 14 Uhr möglich. Bitte wenden Sie sich an die Rezeption.'),

    -- rag / Knowledge Base Q&A --------------------------------------------------
    ('rag', 'Answer using only the provided context. If the context does not contain the answer, say so explicitly.',
     E'Context: "Guests may cancel free of charge up to 48 hours before check-in. Cancellations within 48 hours incur a fee equal to the first night. No-shows are charged the full stay."\n\nQuestion: Can a guest get a full refund if they cancel 3 days before check-in?',
     'Yes. According to the policy, cancellations made up to 48 hours before check-in are free of charge, and 3 days (72 hours) is outside that window — so the guest is entitled to a full refund. Note that if they waited until less than 48 hours before check-in, they would be charged a fee equal to the first night.'),
    ('rag', 'Answer using only the provided context. If the context does not contain the answer, say so explicitly.',
     E'Context: "The Pro plan includes 5 seats, 100,000 API requests per month, and email support. Additional seats are $12 per month. Overage is billed at $0.50 per 1,000 requests."\n\nQuestion: How much would a team of 8 pay in seat fees on the Pro plan?',
     'The Pro plan includes 5 seats, so a team of 8 needs 3 additional seats. At $12 per extra seat per month, that is 3 × $12 = $36 per month in additional seat fees on top of the base Pro plan price. (The context does not state the base plan price, so I cannot give the full total.)'),
    ('rag', 'Answer using only the provided context. If the context does not contain the answer, say so explicitly.',
     E'Context: "Housekeeping services rooms daily between 9 AM and 3 PM. Guests can opt out via the mobile app. Towel refresh is available on request 24/7 through the front desk."\n\nQuestion: What time does the pool close?',
     'The provided context does not contain any information about pool hours — it only covers housekeeping schedules and towel service. I cannot answer this from the given material; the pool schedule would need to come from another source.'),

    -- agent / Research Agent -----------------------------------------------------
    ('agent', 'You are a planning agent. Break the task into concrete, ordered steps with clear outcomes.',
     'Plan the steps to migrate our analytics events from the v1 schema to the v2 schema without losing data.',
     E'Here is a safe, reversible migration plan:\n\n1. Freeze the v1 schema — no new fields — and publish the v2 spec with a field-by-field mapping table.\n2. Dual-write: update producers to emit both v1 and v2 events behind a feature flag, starting in staging.\n3. Backfill: transform historical v1 events into v2 with an idempotent batch job; write to a separate table so reruns are safe.\n4. Validate: reconcile daily counts and key aggregates between v1 and v2 for at least one full week; alert on divergence above 0.1%.\n5. Cut over consumers (dashboards, exports) to v2 one at a time, keeping v1 available for rollback.\n6. After 30 clean days, stop the v1 write path and archive the old table.\n\nThe critical property is that steps 2–5 are all reversible; nothing destructive happens until step 6.'),
    ('agent', 'You are a planning agent. Break the task into concrete, ordered steps with clear outcomes.',
     'Compare our three pricing tiers and draft a one-paragraph recommendation for a 50-person team evaluating us.',
     'For a 50-person team, the Business tier is the clear fit. Starter caps out at 10 seats and lacks SSO, which a team of this size will need for onboarding and offboarding alone. Enterprise adds a dedicated CSM and custom SLAs, but those benefits generally pay off above roughly 200 seats or under formal procurement requirements. Business covers unlimited seats, SSO/SAML, audit logs, and priority support at a per-seat price that lands well under the Enterprise minimum at 50 users — and upgrading later is a contract change, not a migration. Recommendation: start on Business with an annual commitment for the discount, and revisit Enterprise at the 150–200 seat mark.'),
    ('agent', 'You are a planning agent. Break the task into concrete, ordered steps with clear outcomes.',
     'We need to reduce our LLM spend by 30% without hurting quality. Outline an approach.',
     E'A practical sequence, highest leverage first:\n\n1. Measure: break spend down by feature and model. In most workloads, 2–3 features drive 80% of cost.\n2. Right-size models: route classification, extraction, and short-form tasks to a small model (e.g. a mini/haiku tier); reserve frontier models for reasoning-heavy paths. This alone often yields 20–40%.\n3. Enable prompt caching: make system prompts byte-stable and front-load shared context so repeated prefixes bill at the cached rate.\n4. Trim prompts: audit the longest system prompts; remove dead instructions and collapse few-shot examples.\n5. Cap outputs: set max_tokens per feature to the p95 of observed useful output.\n6. Guard the regression risk: track a per-feature quality score before and after each change so savings never silently trade against quality.\n\nSteps 2 and 3 usually reach the 30% target on their own; the rest is durability.')
),
recent as (
  select id, model, status, error_message, error_type, metadata,
         input_tokens, output_tokens, total_tokens, started_at
  from public.request_logs
  where clerk_org_id = 'org_3E8gh2R55tXz1luHBdAKWJG6pIL'
  order by started_at desc
  limit 120
)
insert into public.request_log_payloads (request_log_id, request_body, response_body, created_at)
select
  r.id,
  jsonb_build_object(
    'model', r.model,
    'messages', jsonb_build_array(
      jsonb_build_object('role', 'system', 'content', b.system_prompt),
      jsonb_build_object('role', 'user',   'content', b.user_prompt)),
    'temperature', case when (r.metadata->>'feature') in ('classify','translation') then 0 else 0.7 end,
    'metadata', r.metadata),
  case when r.status = 'ok' then
    jsonb_build_object(
      'id', 'chatcmpl-' || substr(md5(r.id::text), 1, 24),
      'object', 'chat.completion',
      'model', r.model,
      'choices', jsonb_build_array(jsonb_build_object(
        'index', 0,
        'message', jsonb_build_object('role', 'assistant', 'content', b.assistant_response),
        'finish_reason', 'stop')),
      'usage', jsonb_build_object('prompt_tokens', r.input_tokens, 'completion_tokens', r.output_tokens, 'total_tokens', r.total_tokens))
  else
    jsonb_build_object('error', jsonb_build_object(
      'message', coalesce(r.error_message, 'Request failed'),
      'type', coalesce(r.error_type, 'api_error')))
  end,
  r.started_at
from recent r
cross join lateral (
  select * from bank b
  where b.feature = coalesce(r.metadata->>'feature', 'chat')
  order by random() limit 1
) b;

-- =============================================================================
-- 9. prompt_templates  (FK org + user) — Playground saved settings per user
-- =============================================================================
-- NOTE: settings is the Playground UI snapshot (lib/validations/prompt-templates.ts).
-- Numeric inputs (temperature/maxTokens/topP/retries/timeouts/thinkingBudget/topK)
-- are stored as STRINGS, keys are camelCase, and there is no `messages` key.
insert into public.prompt_templates (clerk_org_id, clerk_user_id, name, settings, created_at, updated_at) values
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb','Support reply drafter',
     '{"model":"gpt-4o","compareModels":["gpt-4o","claude-3-5-sonnet-20241022"],"system":"You are a friendly, concise customer support agent. Resolve the issue in as few steps as possible and offer a follow-up path.","temperature":"0.4","maxTokens":"512","topP":"","retries":"2","totalTimeoutSec":"","perAttemptTimeoutSec":"","fallbackTargets":[],"responseFormatMode":"off","jsonSchemaName":"response","jsonSchemaText":"","tools":[],"toolChoice":"auto","extendedThinking":false,"thinkingBudget":"5000","topK":"","serviceTier":"","metadataTags":[{"key":"feature","value":"support"}],"apiMode":"chat","streamMode":true}'::jsonb,
     now() - interval '40 days', now() - interval '3 days'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb','Long-doc summarizer',
     '{"model":"claude-3-5-sonnet-20241022","compareModels":["claude-3-5-sonnet-20241022","gpt-4o"],"system":"Summarize the provided document into clear, skimmable bullet points. Preserve concrete numbers and decisions.","temperature":"0.2","maxTokens":"2048","topP":"","retries":"","totalTimeoutSec":"120","perAttemptTimeoutSec":"","fallbackTargets":[{"provider":"openai","model":"gpt-4o"}],"responseFormatMode":"off","jsonSchemaName":"response","jsonSchemaText":"","tools":[],"toolChoice":"auto","extendedThinking":true,"thinkingBudget":"8000","topK":"","serviceTier":"","metadataTags":[{"key":"feature","value":"summarize"}],"apiMode":"chat","streamMode":true}'::jsonb,
     now() - interval '25 days', now() - interval '25 days'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb','Code reviewer',
     '{"model":"o3-mini","compareModels":["o3-mini","claude-3-5-sonnet-20241022"],"system":"You are a senior engineer reviewing code. Point out real bugs first, then style. Be specific and brief.","temperature":"0.1","maxTokens":"4096","topP":"1","retries":"1","totalTimeoutSec":"","perAttemptTimeoutSec":"","fallbackTargets":[],"responseFormatMode":"off","jsonSchemaName":"response","jsonSchemaText":"","tools":[],"toolChoice":"auto","extendedThinking":false,"thinkingBudget":"5000","topK":"","serviceTier":"","metadataTags":[{"key":"feature","value":"code_assistant"}],"apiMode":"responses","streamMode":true}'::jsonb,
     now() - interval '12 days', now() - interval '1 day'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb','Sentiment classifier',
     '{"model":"gpt-4o-mini","compareModels":["gpt-4o-mini","claude-3-5-haiku-20241022"],"system":"Classify the sentiment of the customer message as positive, negative, or neutral. Respond with JSON only.","temperature":"0","maxTokens":"64","topP":"","retries":"","totalTimeoutSec":"","perAttemptTimeoutSec":"","fallbackTargets":[],"responseFormatMode":"json_object","jsonSchemaName":"sentiment","jsonSchemaText":"","tools":[],"toolChoice":"auto","extendedThinking":false,"thinkingBudget":"5000","topK":"","serviceTier":"","metadataTags":[{"key":"feature","value":"classify"}],"apiMode":"chat","streamMode":false}'::jsonb,
     now() - interval '6 days', now() - interval '6 days');

-- =============================================================================
-- 10. feature_routing_policies (FK org + created_by) — one policy per feature,
--     plus the org Default Routing Policy (feature = null, is_default = true).
--     pinned_model (mig 033) forces a specific model, skipping the pipeline.
-- =============================================================================
insert into public.feature_routing_policies
  (clerk_org_id, created_by, feature, is_default, goal, required_capabilities, preferred_providers, preferred_models, input_token, pinned_model, enabled, created_at, updated_at) values
  -- Default policy: balanced, prefer OpenAI.
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', null, true,
     'balanced', '[]'::jsonb, '["openai"]'::jsonb, '[]'::jsonb, null, null,
     true, now() - interval '30 days', now() - interval '30 days'),
  -- Chat: fastest, tool calling required, prefer OpenAI.
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', 'chat', false,
     'fastest', '["tools"]'::jsonb, '["openai"]'::jsonb, '[]'::jsonb, null, null,
     true, now() - interval '28 days', now() - interval '5 days'),
  -- Code assistant: best quality, with an input-token rule pinning a large model.
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', 'code_assistant', false,
     'best_quality', '["reasoning","coding"]'::jsonb, '["anthropic"]'::jsonb, '[]'::jsonb,
     '{"operator":"gt","value":50000,"action":{"model":"claude-3-5-sonnet-20241022","provider":"anthropic"}}'::jsonb, null,
     true, now() - interval '20 days', now() - interval '20 days'),
  -- Support: Pinned Model — always route to gpt-4o-mini, skipping the pipeline.
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', 'support', false,
     'cheapest', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, null, 'gpt-4o-mini',
     true, now() - interval '18 days', now() - interval '3 days'),
  -- Translation: cheapest (disabled to show the disabled state).
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', 'translation', false,
     'cheapest', '[]'::jsonb, '[]'::jsonb, '["gpt-4o-mini"]'::jsonb, null, null,
     false, now() - interval '15 days', now() - interval '2 days');

-- =============================================================================
-- 11. org_guardrails  (singleton per org) — enabled, all guardrail blocks configured
-- =============================================================================
insert into public.org_guardrails (clerk_org_id, enabled, config, created_by, created_at, updated_at) values
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', true,
   '{
      "pii": {"action":"mask","types":["email","phone","ssn","credit_card"]},
      "prompt_injection": {"action":"block"},
      "keyword_blocking": {"action":"warn","keywords":["confidential","internal-only","password"]},
      "max_input_tokens": {"limit":120000}
    }'::jsonb,
   'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', now() - interval '50 days', now() - interval '4 days');

-- =============================================================================
-- 12. guardrail_violations  (audit trail) — every type/phase/action over 60 days
-- =============================================================================
with t(guardrail_type, phase, action, reason, model, provider) as (
  values
    ('pii',                 'safety', 'mask',   'Masked 2 email addresses, 1 phone number in user message',   'gpt-4o',                     'openai'),
    ('pii',                 'safety', 'detect', 'Detected 1 credit card number in user message',              'gpt-4o-mini',                'openai'),
    ('pii',                 'output', 'mask',   'Masked 1 SSN in model completion before delivery',           'claude-3-5-sonnet-20241022', 'anthropic'),
    ('prompt_injection',    'safety', 'block',  'Injection pattern matched (rule pi-014): instruction override attempt', 'gpt-4o',          'openai'),
    ('prompt_injection',    'safety', 'warn',   'Suspicious system-prompt override phrasing detected',        'claude-3-5-haiku-20241022',  'anthropic'),
    ('keyword_blocking',    'safety', 'warn',   'Flagged keyword: confidential',                              'gpt-4.1',                    'openai'),
    ('keyword_blocking',    'safety', 'block',  'Blocked keyword: password',                                  'gpt-4o',                     'openai'),
    ('max_input_tokens',    'safety', 'block',  'Input 138,204 tokens exceeds configured limit of 120,000',   'claude-3-opus-20240229',     'anthropic')
)
insert into public.guardrail_violations (clerk_org_id, request_id, guardrail_type, phase, action, reason, model, provider, created_at)
select
  'org_3E8gh2R55tXz1luHBdAKWJG6pIL',
  gen_random_uuid()::text,
  t.guardrail_type, t.phase, t.action, t.reason, t.model, t.provider,
  now() - (random() * interval '60 days')
from t, generate_series(1, 6) g;   -- 48 rows total → pagination + charts

-- =============================================================================
-- 13. org_budgets  (singleton) — enabled, fallback_model policy (exercises all cols).
--     Cost Anomaly Detection config (mig 034) lives here too: enabled, 3x threshold,
--     $5 min-daily-spend floor.
-- =============================================================================
insert into public.org_budgets
  (clerk_org_id, enabled, monthly_limit_usd, enforcement_policy, alert_thresholds, fallback_provider, fallback_model,
   anomaly_enabled, anomaly_threshold_multiplier, anomaly_min_daily_spend_usd, created_by, created_at, updated_at)
values
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', true, 500.00, 'fallback_model', '{80,90,100}', 'openai', 'gpt-4o-mini',
   true, 3, 5, 'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', now() - interval '70 days', now() - interval '1 day');

-- =============================================================================
-- 14. budget_periods  (12 months of billing history; current month is live)
--     spend/over_budget/alerts derived from the $500 limit so the table is coherent.
-- =============================================================================
with months as (
  select
    (date_trunc('month', now()) - (m || ' months')::interval)::date as period_start,
    m,
    case when m = 0 then round((180 + random() * 60)::numeric, 6)            -- current month, mid-cycle
         else round((120 + random() * 520)::numeric, 6) end as spend
  from generate_series(0, 11) as m
)
insert into public.budget_periods (clerk_org_id, period_start, spend_usd, alerts_sent, over_budget, forecast_alerts_sent, created_at, updated_at)
select
  'org_3E8gh2R55tXz1luHBdAKWJG6pIL',
  period_start,
  spend,
  case when spend >= 500 then '[80,90,100]'::jsonb
       when spend >= 450 then '[80,90]'::jsonb
       when spend >= 400 then '[80]'::jsonb
       else '[]'::jsonb end,
  spend >= 500,
  case when m = 0 and spend >= 450 then '[90]'::jsonb else '[]'::jsonb end,
  period_start::timestamptz,
  period_start::timestamptz + interval '20 days'
from months;

-- =============================================================================
-- 15. budget_actions  ("Recent Alerts" widget) — every action type incl. forecast_alert
-- =============================================================================
insert into public.budget_actions (clerk_org_id, period_start, action, threshold, detail, created_at) values
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', date_trunc('month', now())::date,                         'alert_sent',      80,   'Spend $400.00 of $500.00 (80%)',                       now() - interval '6 days'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', date_trunc('month', now())::date,                         'alert_sent',      90,   'Spend $450.00 of $500.00 (90%)',                       now() - interval '2 days'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', date_trunc('month', now())::date,                         'forecast_alert',  100,  'Projected month-end $560.00 will exceed $500.00',      now() - interval '1 day'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', date_trunc('month', now())::date,                         'fallback_applied', null,'Rerouted gpt-4o → gpt-4o-mini (over-budget request)',  now() - interval '5 hours'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', date_trunc('month', now())::date,                         'anomaly_detected', null,'Daily spend $198.40 is 11.8x the 30-day average ($16.80)', now() - interval '2 days'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', (date_trunc('month', now()) - interval '1 month')::date,  'alert_sent',      100,  'Spend $512.00 of $500.00 (100%)',                      now() - interval '34 days'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', (date_trunc('month', now()) - interval '1 month')::date,  'request_blocked', null, 'Blocked: hard_stop was in force this period',          now() - interval '33 days'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', (date_trunc('month', now()) - interval '2 months')::date, 'alert_sent',      80,   'Spend $401.20 of $500.00 (80%)',                       now() - interval '66 days');

-- =============================================================================
-- 16. cost_forecasts  (daily snapshots; dashboard reads the most recent per org)
-- =============================================================================
with snaps as (
  select
    d,
    ((now() at time zone 'utc')::date - d) as snapshot_date,
    round((180 + (10 - d) * 4 + random() * 8)::numeric, 6) as spend_to_date
  from generate_series(0, 9) as d
)
insert into public.cost_forecasts (
  clerk_org_id, snapshot_date, period_start, spend_to_date,
  projected_eom_runrate, projected_eom_trend, projected_eom_chosen, daily_avg,
  method, confidence, monthly_limit_usd, projected_pct_of_budget, projected_overage_usd,
  forecast_cross_dates, breakdown, created_at
)
select
  'org_3E8gh2R55tXz1luHBdAKWJG6pIL',
  snapshot_date,
  date_trunc('month', now())::date,
  spend_to_date,
  round((spend_to_date * 1.55)::numeric, 6),
  round((spend_to_date * 1.62)::numeric, 6),
  round((spend_to_date * 1.62)::numeric, 6),
  round((spend_to_date / greatest(1, (extract(day from now())::int - d)))::numeric, 6),
  'trend',
  case when d <= 3 then 'high' when d <= 6 then 'medium' else 'low' end,
  500.00,
  round((spend_to_date * 1.62 / 500 * 100)::numeric, 2),
  greatest(0, round((spend_to_date * 1.62 - 500)::numeric, 6)),
  -- projected day the 100% threshold is crossed: late in the current month
  jsonb_build_object('100', to_char((date_trunc('month', now()) + interval '26 days')::date, 'YYYY-MM-DD')),
  jsonb_build_object(
    'by_provider', jsonb_build_array(
      jsonb_build_object('provider','anthropic','spend_to_date', round((spend_to_date*0.6)::numeric,6), 'projected_chosen', round((spend_to_date*0.6*1.62)::numeric,6)),
      jsonb_build_object('provider','openai',   'spend_to_date', round((spend_to_date*0.4)::numeric,6), 'projected_chosen', round((spend_to_date*0.4*1.62)::numeric,6))),
    'by_model', jsonb_build_array(
      jsonb_build_object('model','claude-3-5-sonnet-20241022','spend_to_date', round((spend_to_date*0.45)::numeric,6), 'projected_chosen', round((spend_to_date*0.45*1.62)::numeric,6)),
      jsonb_build_object('model','gpt-4o',                    'spend_to_date', round((spend_to_date*0.30)::numeric,6), 'projected_chosen', round((spend_to_date*0.30*1.62)::numeric,6)),
      jsonb_build_object('model','o3-mini',                   'spend_to_date', round((spend_to_date*0.15)::numeric,6), 'projected_chosen', round((spend_to_date*0.15*1.62)::numeric,6)),
      jsonb_build_object('model','gpt-4o-mini',               'spend_to_date', round((spend_to_date*0.10)::numeric,6), 'projected_chosen', round((spend_to_date*0.10*1.62)::numeric,6)))),
  (now() at time zone 'utc')::date - d
from snaps;

-- =============================================================================
-- 17. org_hallucination_settings  (singleton per org, mig 036/038) — Hallucination
--     Detection ON, judge samples 25% of successful responses. This matches the
--     ~25% of request_logs rows above that carry a hallucination verdict.
-- =============================================================================
insert into public.org_hallucination_settings (clerk_org_id, enabled, sample_rate, created_by, created_at, updated_at) values
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', true, 25, 'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', now() - interval '35 days', now() - interval '3 days');

-- =============================================================================
-- 18. cost_anomalies  (mig 034) — spend-spike history the dashboard reads.
--     One recent spike (this month → shows in the AnomalyWidget) + one older one.
--     breakdown = { by_provider, by_model } for the flagged day (see the sweep).
-- =============================================================================
insert into public.cost_anomalies
  (clerk_org_id, anomaly_date, spend_usd, baseline_avg_usd, ratio, threshold_multiplier, lookback_days, days_with_data, breakdown, created_at)
values
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', (now() - interval '2 days')::date, 198.400000, 16.800000, 11.81, 3, 30, 27,
   jsonb_build_object(
     'by_provider', jsonb_build_array(
       jsonb_build_object('provider','anthropic','spend_usd', 132.400000),
       jsonb_build_object('provider','openai',   'spend_usd', 66.000000)),
     'by_model', jsonb_build_array(
       jsonb_build_object('model','claude-3-opus-20240229',     'spend_usd', 110.000000),
       jsonb_build_object('model','gpt-4o',                     'spend_usd', 38.000000),
       jsonb_build_object('model','claude-3-5-sonnet-20241022', 'spend_usd', 22.400000),
       jsonb_build_object('model','o3-mini',                    'spend_usd', 18.000000),
       jsonb_build_object('model','gpt-4o-mini',                'spend_usd', 10.000000))),
   now() - interval '1 day'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', (now() - interval '45 days')::date, 92.100000, 15.200000, 6.06, 3, 30, 24,
   jsonb_build_object(
     'by_provider', jsonb_build_array(
       jsonb_build_object('provider','openai',   'spend_usd', 58.100000),
       jsonb_build_object('provider','anthropic','spend_usd', 34.000000)),
     'by_model', jsonb_build_array(
       jsonb_build_object('model','gpt-4o',                     'spend_usd', 40.100000),
       jsonb_build_object('model','claude-3-5-sonnet-20241022', 'spend_usd', 34.000000),
       jsonb_build_object('model','gpt-4o-mini',                'spend_usd', 18.000000))),
   now() - interval '44 days');

-- =============================================================================
-- 19. routing_metrics  (GLOBAL, not org-scoped; mig 032/039) — per-(provider,model)
--     live latency / reliability / quality snapshot consumed by the routing engine.
--     Populated the SAME way production does: run the refresh_routing_metrics()
--     Postgres function over the trailing 24h of request_logs we just seeded, so
--     the numbers are exactly what the routing-metrics cron would compute.
--     Upserts on (provider, model) — safe to re-run.
-- =============================================================================
select public.refresh_routing_metrics(24);

-- =============================================================================
-- 20. org_quality_scores  (mig 041) — the Organization AI Quality Score KPI:
--     an org-scoped rollup of request_logs.response_score by org / model / provider
--     / feature over 1d / 7d / 30d windows (each with the preceding period for the
--     trend delta). Populated the SAME way production does: run the
--     refresh_org_quality_scores() function once per window. Upserts on
--     (org, dimension_type, dimension_value, window_days) — safe to re-run.
-- =============================================================================
select public.refresh_org_quality_scores(1);
select public.refresh_org_quality_scores(7);
select public.refresh_org_quality_scores(30);

commit;
