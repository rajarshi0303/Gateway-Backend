-- =========================================
-- request_logs: capture token-detail breakdowns
--   cached_input_tokens — subset of input_tokens served from prompt cache
--                         (billed at ~50% of standard input rate by OpenAI)
--   reasoning_tokens    — subset of output_tokens spent on hidden reasoning
--                         on o-series / GPT-5 reasoning models
-- Both default to 0 so existing rows remain valid without backfill.
-- =========================================
alter table public.request_logs
  add column if not exists cached_input_tokens int not null default 0,
  add column if not exists reasoning_tokens    int not null default 0;
