-- =========================================
-- request_logs: capture Anthropic prompt-cache WRITE tokens
--   cache_creation_input_tokens — prompt tokens written to the cache this
--     request. Distinct from cached_input_tokens (cache *reads*): writes are a
--     separate, premium-priced bucket (Anthropic bills 1.25x input for the 5m
--     TTL, 2x for 1h) and are NOT part of input_tokens. Stored as the sum of
--     both TTL buckets; the per-TTL split drives cost but only the total is
--     persisted (cost_usd already reflects the exact premium per bucket).
--     Always 0 for OpenAI rows (OpenAI does not charge for cache writes).
-- Defaults to 0 so existing rows remain valid without backfill.
-- =========================================
alter table public.request_logs
  add column if not exists cache_creation_input_tokens int not null default 0;
