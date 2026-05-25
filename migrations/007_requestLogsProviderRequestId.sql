-- =========================================
-- request_logs: capture the provider's request id
--   provider_request_id — value of the upstream's x-request-id header.
--     For OpenAI this is the id customers are asked to include in support
--     tickets. Nullable because the header may be absent on early failures
--     (network error, timeout, abort) and for non-OpenAI providers that
--     use a differently-named header (we'd still capture it here).
-- =========================================
alter table public.request_logs
  add column if not exists provider_request_id text;

-- Partial index: most rows have no provider_request_id (errors, aborts);
-- a full index would mostly store nulls. This keeps lookups fast for the
-- support-debugging use case ("find the row matching this OpenAI request id").
create index if not exists request_logs_provider_request_id_idx
  on public.request_logs (provider_request_id)
  where provider_request_id is not null;
