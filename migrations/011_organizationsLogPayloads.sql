-- =========================================
-- organizations: per-org opt-in for full request/response payload logging
--   log_payloads — when true, the gateway persists the full request body
--     (prompt/messages) and full response body (completion) for each request
--     to public.request_log_payloads (see 012). Defaults FALSE: payload capture
--     is privacy- and cost-sensitive, so it is off until an org explicitly
--     opts in. Toggling takes effect within the backend's flag-cache TTL (~60s).
-- =========================================
alter table public.organizations
  add column if not exists log_payloads boolean not null default false;
