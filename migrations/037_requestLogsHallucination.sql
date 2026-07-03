-- =========================================
-- request_logs: capture the async Hallucination Detection verdict.
--
--   hallucination_confidence   — LLM-as-a-Judge confidence score 0–100 that the
--                                response is factually grounded / non-hallucinated.
--                                HIGH = trustworthy.
--   hallucination_risk         — derived risk level: low | medium | high (inverse
--                                of confidence).
--   hallucination_explanation  — short judge-authored rationale.
--   hallucination_evaluated_at — when the judge verdict was written.
--
-- All null unless the request was (a) from an org with Hallucination Detection
-- enabled, (b) selected by sampling, and (c) a successful completion. The verdict
-- is written by a background job AFTER the client response was returned (an
-- UPDATE keyed on gateway_request_id), so it never touches the request path.
-- Existing rows stay valid with no backfill.
-- =========================================
alter table public.request_logs
  add column if not exists hallucination_confidence   smallint,
  add column if not exists hallucination_risk         text,
  add column if not exists hallucination_explanation  text,
  add column if not exists hallucination_evaluated_at timestamptz;
