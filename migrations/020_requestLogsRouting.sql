-- =========================================
-- request_logs: capture intelligent-routing decisions for `model: "auto"`.
--
--   requested_model — the model the caller asked for ("auto" when routing ran,
--     otherwise the concrete model they named). The resolved provider/model are
--     already stored in the existing `provider`/`model` columns.
--   routing_goal    — the goal that drove the decision: "rule" when an org rule
--     matched, else the applied goal ("cheapest"|"fastest"|"best_quality"|"balanced").
--   routing_reason  — human-readable explanation of why this model was selected.
--
-- All null on non-auto requests (routing didn't run), so existing rows remain
-- valid without backfill.
-- =========================================
alter table public.request_logs
  add column if not exists requested_model text,
  add column if not exists routing_goal    text,
  add column if not exists routing_reason  text;
