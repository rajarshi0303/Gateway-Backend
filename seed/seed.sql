-- =============================================================================
-- seed/seed.sql — comprehensive E2E test data for the API Gateway frontend/BFF
--
-- Target tenant:
--   User ID : user_3E8ggWPpgnBYn3F9H0yT8OTTMUb  (org:admin)
--   Org  ID : org_3E8gh2R55tXz1luHBdAKWJG6pIL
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
-- 1. users  (PK clerk_user_id) — primary admin + team members for the org page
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
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', 'Acme AI Labs', 'acme-ai-labs', 'https://i.pravatar.cc/150?u=acme-org', 'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', true, now() - interval '180 days', now() - interval '2 days')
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
-- =============================================================================
insert into public.provider_keys (clerk_org_id, provider, encrypted_key, key_iv, key_auth_tag, key_preview, created_by, created_at, updated_at) values
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', 'openai',    'enc_b64_openai_ciphertext_xxxxxxxxxxxxxxxxxxxxxxxx', 'aXZfb3BlbmFpXzEyMw==', 'YXV0aHRhZ19vcGVuYWk=', 'sk-...A8c2',     'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', now() - interval '170 days', now() - interval '30 days'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', 'anthropic', 'enc_b64_anthropic_ciphertext_yyyyyyyyyyyyyyyyyyyyyy', 'aXZfYW50aHJvcGljXzQ1', 'YXV0aHRhZ19hbnRocm8=', 'sk-ant-...Qk91', 'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', now() - interval '95 days',  now() - interval '7 days');

-- =============================================================================
-- 5. gateway_api_keys  (FK org + created_by) — active+used, active+unused, revoked
-- =============================================================================
insert into public.gateway_api_keys (clerk_org_id, name, key_hash, key_prefix, last4, created_by, created_at, last_used_at, revoked_at) values
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', 'Production',        'sha256_hash_prod_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'ag_live_pa1', 'k3Qz', 'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', now() - interval '160 days', now() - interval '4 minutes', null),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', 'Staging',           'sha256_hash_stag_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'ag_live_st2', 'm7Lp', 'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', now() - interval '60 days',  now() - interval '3 hours',   null),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', 'CI / E2E (unused)', 'sha256_hash_ci00_cccccccccccccccccccccccccccccccc', 'ag_live_ci3', 'w2Rt', 'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', now() - interval '20 days',  null,                         null),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL', 'Legacy (revoked)',  'sha256_hash_oldk_dddddddddddddddddddddddddddddddd', 'ag_live_lg4', 'p9Yx', 'user_3E8ggWPpgnBYn3F9H0yT8OTTMUb', now() - interval '140 days', now() - interval '50 days',   now() - interval '40 days');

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
--    Covers: both providers & 7 models, ok/error, all error_types, 200/4xx/429/5xx,
--    cached + reasoning + cache-creation tokens, retries, intelligent routing,
--    budget metadata, rate-limit snapshots, env/feature/customer_user_id metadata,
--    optional prompt-analytics tags (prompt_name/prompt_version on ~60% of rows),
--    gateway_request_id (mig 028), the async Hallucination Detection verdict
--    (mig 037) on ~25% of successful rows, and the per-response Response Score
--    (mig 040) on every successful row — computed exactly as
--    src/scoring/response-score.ts does (Reliability 0.45 + Latency 0.20 +
--    Trustworthiness 0.35, re-normalized over present components).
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
    floor(random() * 5)::int as user_pick,
    random()                 as r_prompt,                   -- does this request carry prompt-analytics tags?
    floor(random() * 5)::int as prompt_pick,                -- which named prompt
    floor(random() * 3)::int as ver_pick,                   -- which prompt version
    (250   + floor(random() * 3800))::int as lat_ok,        -- success latency band
    (80    + floor(random() * 600))::int  as lat_err_fast,  -- fail-early errors
    (20000 + floor(random() * 15000))::int as lat_err_slow, -- timeout errors
    (array['production','production','production','staging','development'])[1 + floor(random() * 5)::int] as env,
    (array['chat','summarize','search','classify','embeddings','agent','rag'])[1 + floor(random() * 7)::int] as feature
  from generate_series(1, 1500) as g(n)
  cross join lateral (select * from catalog order by random() limit 1) c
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
  || case when r_prompt < 0.60 then
       jsonb_build_object(
         'prompt_name', (array['Customer Support Bot','Doc Summarizer','Code Reviewer','Search Assistant','Data Classifier'])[1 + prompt_pick],
         'prompt_version', (array['v1','v2','v3'])[1 + ver_pick])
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
  -- Hallucination Detection verdict (mig 037): null unless sampled + successful
  hall_conf,
  hall_risk,
  case when hall_conf is null then null
       when hall_conf >= 80 then 'Response is well-grounded in the provided context; claims are verifiable.'
       when hall_conf >= 60 then 'Mostly grounded, but one or more statements could not be fully verified.'
       else 'Several claims appear unsupported or fabricated relative to the source material.' end,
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
     0.0094, 1320, 'ok', 200, 'req_headroom_openai_001', 'req_gw_headroom_openai_001',
     '{"requests":{"limit":10000,"remaining":8740,"resetAt":"2099-01-01T00:00:00Z"},"tokens":{"limit":2000000,"remaining":1540000,"resetAt":"2099-01-01T00:00:00Z"}}'::jsonb,
     jsonb_build_object('env','production','feature','chat','customer_user_id','usr_alice_8a92','prompt_name','Customer Support Bot','prompt_version','v2'), now() - interval '12 minutes', 500.00, 41.20, 'fallback_model', 'none',
     100, '{"version":1,"score":100,"components":{"reliability":{"value":100,"weight":0.45},"latency":{"value":100,"weight":0.20}},"coverage":["reliability","latency"],"inputs":{"status":"ok","latencyMs":1320,"retryCount":0}}'::jsonb, now() - interval '12 minutes'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb','anthropic','claude-3-5-sonnet-20241022',2100,900,3000,
     0.0198, 1880, 'ok', 200, 'req_headroom_anthropic_001', 'req_gw_headroom_anthropic_001',
     '{"requests":{"limit":4000,"remaining":1220,"resetAt":"2099-01-01T00:00:00Z"},"tokens":{"limit":400000,"remaining":86000,"resetAt":"2099-01-01T00:00:00Z"},"inputTokens":{"limit":200000,"remaining":40000},"outputTokens":{"limit":80000,"remaining":12000}}'::jsonb,
     jsonb_build_object('env','production','feature','rag','customer_user_id','usr_bob_4xk2','prompt_name','Doc Summarizer','prompt_version','v3'), now() - interval '7 minutes', 500.00, 41.20, 'fallback_model', 'none',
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
     0, 0, 3.0000, 9400, 'ok', 200, 'req_most_expensive_opus', 'req_gw_most_expensive_opus',
     jsonb_build_object('env','production','feature','agent','customer_user_id','usr_alice_8a92','prompt_name','Search Assistant','prompt_version','v1'), now() - interval '2 days',
     'auto','best_quality','Highest quality tier selected for long-context agent run', 500.00, 88.50, 'fallback_model', 'alert_sent',
     -- sampled + judged: rel 100, lat 92 (9.4s), trust 82 → round(100*0.45+92*0.20+82*0.35)=92
     82, 'low', 'Response is well-grounded in the provided context; claims are verifiable.', now() - interval '2 days' + interval '5 seconds',
     92, '{"version":1,"score":92,"components":{"reliability":{"value":100,"weight":0.45},"latency":{"value":92,"weight":0.20},"trustworthiness":{"value":82,"weight":0.35}},"coverage":["reliability","latency","trustworthiness"],"inputs":{"status":"ok","latencyMs":9400,"retryCount":0,"hallucinationConfidence":82}}'::jsonb, now() - interval '2 days' + interval '5 seconds'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb','openai','o3-mini',12000,40000,52000,
     0, 28000, 0.1893, 31000, 'ok', 200, 'req_big_reasoning_o3', 'req_gw_big_reasoning_o3',
     jsonb_build_object('env','production','feature','agent','customer_user_id','usr_carol_9pq7','prompt_name','Code Reviewer','prompt_version','v2'), now() - interval '5 hours',
     null,null,null, 500.00, 72.10, 'fallback_model', 'none',
     null, null, null, null,
     -- unsampled: rel 100, lat 70 (31s) → round((100*0.45+70*0.20)/0.65)=91
     91, '{"version":1,"score":91,"components":{"reliability":{"value":100,"weight":0.45},"latency":{"value":70,"weight":0.20}},"coverage":["reliability","latency"],"inputs":{"status":"ok","latencyMs":31000,"retryCount":0}}'::jsonb, now() - interval '5 hours');

-- =============================================================================
-- 8. request_log_payloads  (1:1 with request_logs; org has log_payloads = true)
--    Attach payloads to the 40 most recent rows so the log detail modal renders.
-- =============================================================================
insert into public.request_log_payloads (request_log_id, request_body, response_body, created_at)
select
  id,
  jsonb_build_object(
    'model', model,
    'messages', jsonb_build_array(
      jsonb_build_object('role', 'system', 'content', 'You are a helpful assistant.'),
      jsonb_build_object('role', 'user',   'content', 'Sample prompt for request ' || left(id::text, 8))),
    'temperature', 0.7,
    'metadata', metadata),
  case when status = 'ok' then
    jsonb_build_object(
      'id', 'chatcmpl-' || left(id::text, 12),
      'object', 'chat.completion',
      'model', model,
      'choices', jsonb_build_array(jsonb_build_object(
        'index', 0,
        'message', jsonb_build_object('role', 'assistant', 'content', 'This is a sample completion for testing the payload viewer.'),
        'finish_reason', 'stop')),
      'usage', jsonb_build_object('prompt_tokens', input_tokens, 'completion_tokens', output_tokens, 'total_tokens', total_tokens))
  else
    jsonb_build_object('error', coalesce(error_message, 'Request failed'))
  end,
  started_at
from public.request_logs
where clerk_org_id = 'org_3E8gh2R55tXz1luHBdAKWJG6pIL'
order by started_at desc
limit 40;

-- =============================================================================
-- 9. prompt_templates  (FK org + user) — Playground saved settings per user
-- =============================================================================
-- NOTE: settings is the Playground UI snapshot (lib/validations/prompt-templates.ts).
-- Numeric inputs (temperature/maxTokens/topP/retries/timeouts/thinkingBudget/topK)
-- are stored as STRINGS, keys are camelCase, and there is no `messages` key.
insert into public.prompt_templates (clerk_org_id, clerk_user_id, name, settings, created_at, updated_at) values
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb','Support reply drafter',
     '{"model":"gpt-4o","compareModels":["gpt-4o","claude-3-5-sonnet-20241022"],"system":"You are a concise support agent.","temperature":"0.4","maxTokens":"512","topP":"","retries":"2","totalTimeoutSec":"","perAttemptTimeoutSec":"","fallbackTargets":[],"responseFormatMode":"off","jsonSchemaName":"response","jsonSchemaText":"","tools":[],"toolChoice":"auto","extendedThinking":false,"thinkingBudget":"5000","topK":"","serviceTier":"","metadataTags":[{"key":"feature","value":"support"}],"apiMode":"chat","streamMode":true}'::jsonb,
     now() - interval '40 days', now() - interval '3 days'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb','Long-doc summarizer',
     '{"model":"claude-3-5-sonnet-20241022","compareModels":["claude-3-5-sonnet-20241022","gpt-4o"],"system":"Summarize the document in bullet points.","temperature":"0.2","maxTokens":"2048","topP":"","retries":"","totalTimeoutSec":"120","perAttemptTimeoutSec":"","fallbackTargets":[{"provider":"openai","model":"gpt-4o"}],"responseFormatMode":"off","jsonSchemaName":"response","jsonSchemaText":"","tools":[],"toolChoice":"auto","extendedThinking":true,"thinkingBudget":"8000","topK":"","serviceTier":"","metadataTags":[],"apiMode":"chat","streamMode":true}'::jsonb,
     now() - interval '25 days', now() - interval '25 days'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb','Code reviewer',
     '{"model":"o3-mini","compareModels":["o3-mini","claude-3-5-sonnet-20241022"],"system":"Review the diff for bugs.","temperature":"0.1","maxTokens":"4096","topP":"1","retries":"1","totalTimeoutSec":"","perAttemptTimeoutSec":"","fallbackTargets":[],"responseFormatMode":"off","jsonSchemaName":"response","jsonSchemaText":"","tools":[],"toolChoice":"auto","extendedThinking":false,"thinkingBudget":"5000","topK":"","serviceTier":"","metadataTags":[],"apiMode":"responses","streamMode":true}'::jsonb,
     now() - interval '12 days', now() - interval '1 day'),
  ('org_3E8gh2R55tXz1luHBdAKWJG6pIL','user_3E8ggWPpgnBYn3F9H0yT8OTTMUb','Cheap classifier',
     '{"model":"gpt-4o-mini","compareModels":["gpt-4o-mini","claude-3-5-haiku-20241022"],"system":"Classify sentiment as pos/neg/neutral.","temperature":"0","maxTokens":"64","topP":"","retries":"","totalTimeoutSec":"","perAttemptTimeoutSec":"","fallbackTargets":[],"responseFormatMode":"json_object","jsonSchemaName":"sentiment","jsonSchemaText":"","tools":[],"toolChoice":"auto","extendedThinking":false,"thinkingBudget":"5000","topK":"","serviceTier":"","metadataTags":[{"key":"feature","value":"classify"}],"apiMode":"chat","streamMode":false}'::jsonb,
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
    ('pii',                 'safety', 'mask',   'Masked 2 email, 1 phone',                   'gpt-4o',                     'openai'),
    ('pii',                 'safety', 'detect', 'Detected 1 credit_card',                    'gpt-4o-mini',                'openai'),
    ('pii',                 'output', 'mask',   'Masked 1 ssn in completion',                'claude-3-5-sonnet-20241022', 'anthropic'),
    ('prompt_injection',    'safety', 'block',  'Injection pattern matched (rule pi-014)',   'gpt-4o',                     'openai'),
    ('prompt_injection',    'safety', 'warn',   'Suspicious override phrasing',              'claude-3-5-haiku-20241022',  'anthropic'),
    ('keyword_blocking',    'safety', 'warn',   'Blocked keyword label: confidential',       'gpt-4.1',                    'openai'),
    ('keyword_blocking',    'safety', 'block',  'Blocked keyword label: password',           'gpt-4o',                     'openai'),
    ('max_input_tokens',    'safety', 'block',  'Input 138204 tokens exceeds limit 120000',  'claude-3-opus-20240229',     'anthropic')
)
insert into public.guardrail_violations (clerk_org_id, request_id, guardrail_type, phase, action, reason, model, provider, created_at)
select
  'org_3E8gh2R55tXz1luHBdAKWJG6pIL',
  gen_random_uuid()::text,
  t.guardrail_type, t.phase, t.action, t.reason, t.model, t.provider,
  now() - (random() * interval '60 days')
from t, generate_series(1, 6) g;   -- 60 rows total → pagination + charts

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
  '{"100":"2026-06-27"}'::jsonb,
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
