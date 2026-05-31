-- =========================================
-- request_logs: provider rate-limit intelligence (awareness, not enforcement)
--   provider_status_code — the upstream HTTP status of the terminal attempt
--     (e.g. 200, 429, 503). NULL when no HTTP response reached the gateway
--     (timeout, client disconnect, network error, pre-upstream preflight).
--     Lets 429s and provider 5xx be counted/aggregated directly instead of
--     string-matching error_message.
--   error_type — normalized failure classification for analytics: one of
--     rate_limit, quota_exceeded, upstream_error, upstream_client_error,
--     timeout, client_disconnect, network_error, invalid_request,
--     configuration. NULL on success. No CHECK constraint — kept as an open
--     observability dimension, enforced by the TS union in src/lib/rate-limit.ts
--     (same "observability, not business logic" stance as the metadata column),
--     so the vocabulary can evolve without a migration.
--   rate_limit — normalized snapshot of the provider's rate-limit headers
--     (requests/tokens limit-remaining-reset, plus Anthropic input/output token
--     windows and retry-after seconds). OpenAI duration resets are normalized to
--     absolute ISO timestamps to match Anthropic's RFC 3339. NULL when the
--     provider sent no recognized rate-limit headers. Powers headroom/reset
--     dashboards. The provider stays the source of truth; this is observation.
-- =========================================
alter table public.request_logs
  add column if not exists provider_status_code int,
  add column if not exists error_type text,
  add column if not exists rate_limit jsonb;

-- Rate-limit dashboard: list/count 429s per org over time. Partial — 429s are
-- rare relative to total traffic, so a full index would mostly store non-429s.
create index if not exists request_logs_org_rate_limited_idx
  on public.request_logs (clerk_org_id, started_at desc)
  where provider_status_code = 429;

-- Error breakdowns by classification (rate_limit vs timeout vs network ...).
-- Partial — error_type is NULL on every successful row.
create index if not exists request_logs_org_error_type_idx
  on public.request_logs (clerk_org_id, error_type)
  where error_type is not null;
