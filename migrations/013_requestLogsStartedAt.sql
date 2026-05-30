-- =========================================
-- request_logs: split request timing into explicit start + end columns.
--   The old `created_at` was filled by the DB default at INSERT time, which for
--   a request happens only AFTER it completes (logRequest runs at the end of the
--   flow). So it actually meant "request completed / row inserted", not the
--   "created / started" the name implies — misleading for charts and for
--   long-running streaming requests (the insert can be minutes after start).
--
--   Rename it to `completed_at` (what it always was) and add `started_at`, set
--   by the app from the moment the request handler began (t0). `latency_ms`
--   remains the trusted duration; the timestamps are for ordering / plotting.
--     started_at   — when the gateway began handling the request
--     completed_at — when handling finished and the log row was written
--     latency_ms   — duration (source of truth)
-- =========================================
alter table public.request_logs
  rename column created_at to completed_at;

alter table public.request_logs
  add column if not exists started_at timestamptz not null default now();

-- The org/time listing index now sorts by completed_at (the renamed column
-- follows automatically); rename it so the name isn't cosmetically stale.
alter index if exists request_logs_org_time_idx
  rename to request_logs_org_completed_idx;
