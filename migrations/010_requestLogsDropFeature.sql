-- =========================================
-- request_logs: drop the unused `feature` column
--   Originally added in migration 004 as a single-string attribution slot, but
--   it was never written to (every logRequest call hard-coded feature: null).
--   With the JSONB `metadata` column from migration 009 covering the same
--   use case (and more), the dedicated column is dead weight.
--   Callers that want to tag a row as feature=X put it in metadata instead:
--     metadata: { feature: "summarize" }
-- =========================================
alter table public.request_logs
  drop column if exists feature;
