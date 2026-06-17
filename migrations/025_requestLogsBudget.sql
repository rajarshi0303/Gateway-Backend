-- =========================================
-- request_logs: capture per-request Cost Governance metadata.
--
--   budget_limit_usd     — the org's monthly budget limit in force for the request.
--   budget_usage_percent — recorded spend as a percentage of the limit at the
--                          time of the budget check (before this request's cost).
--   budget_policy        — enforcement policy in force: notify_only | hard_stop
--                          | fallback_model.
--   budget_action        — what the gateway did: none | alert_sent
--                          | fallback_applied | request_blocked.
--
-- All null on requests from orgs without budgets enabled, so existing rows
-- remain valid without backfill.
-- =========================================
alter table public.request_logs
  add column if not exists budget_limit_usd     numeric(12, 2),
  add column if not exists budget_usage_percent numeric(6, 2),
  add column if not exists budget_policy        text,
  add column if not exists budget_action        text;
