-- =========================================
-- request_logs: drop completed_at — keep only started_at + latency_ms.
--   With latency_ms now measuring the AI/upstream processing time only (set
--   from just before the provider fetch), the two values the system keeps are:
--     started_at — when the gateway began handling the request
--     latency_ms — AI/upstream processing time
--   A separate gateway-completion timestamp added no information worth storing
--   for this product, so completed_at (the renamed old created_at) is removed.
--
--   Dropping completed_at also drops request_logs_org_completed_idx, which was
--   defined on that column. Recreate the equivalent "recent requests" listing
--   index on started_at.
-- =========================================
alter table public.request_logs
  drop column if exists completed_at;

create index if not exists request_logs_org_started_idx
  on public.request_logs (clerk_org_id, started_at desc);
