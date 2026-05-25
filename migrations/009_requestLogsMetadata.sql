-- =========================================
-- request_logs: per-request caller metadata for cost attribution / tracing
--   metadata — arbitrary string-keyed JSON tags supplied by the caller via
--     the request body's top-level `metadata` field (matches OpenAI's own
--     `metadata` parameter naming). Used for cost attribution (per user,
--     per tenant, per feature) and trace correlation. NULL when the caller
--     didn't send any tags.
-- =========================================
alter table public.request_logs
  add column if not exists metadata jsonb;

-- GIN index for containment lookups (e.g. WHERE metadata @> '{"feature":"chat"}').
-- Partial — most rows will have no metadata.
create index if not exists request_logs_metadata_idx
  on public.request_logs using gin (metadata)
  where metadata is not null;
