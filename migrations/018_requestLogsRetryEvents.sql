-- =========================================
-- request_logs: capture per-attempt HTTP retry events
--
--   retry_count — number of retries that fired before the terminal outcome
--     (0 = request succeeded or failed on the first attempt, no retries).
--   retry_events — jsonb array of per-retry detail, one element per retry:
--     [{ attempt, status?, delayMs }, ...]
--     attempt  — 1-indexed attempt number that failed and triggered this retry
--     status   — HTTP status code; absent for network-level errors (ECONNRESET …)
--     delayMs  — actual backoff + jitter applied before the next attempt
--     Null when retry_count = 0 (no retries occurred).
--
-- Both columns exist on ALL rows (intermediate failover rows + terminal rows).
-- Intermediate (provider-failover) rows reflect retries on that provider before
-- failing over; the terminal row reflects retries on the winning attempt.
-- Defaults to 0/null so existing rows remain valid without backfill.
-- =========================================
alter table public.request_logs
  add column if not exists retry_count int not null default 0,
  add column if not exists retry_events jsonb;
