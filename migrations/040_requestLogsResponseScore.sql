-- =============================================================================
-- request_logs — Response Score
--
-- A per-response 0-100 quality score for a single delivered chat completion. It
-- blends the quality signals the gateway already records into one at-a-glance
-- number (HIGH = better). Distinct from routing_metrics.live_quality_score
-- (migration 039), which is a per-(provider, model) 24h AGGREGATE consumed by the
-- routing engine — this is per single response and shown on the request row.
--
-- V1 blends three components, each 0-100, weighted and re-normalized over the
-- components actually present (a missing signal never lowers the score):
--   Reliability      from status + retry_count
--   Latency          from latency_ms vs a fixed band
--   Trustworthiness  from hallucination_confidence (migration 037), when present
--
-- Write model (single source of truth is src/scoring/response-score.ts):
--   * The BASE score (Reliability + Latency) is written synchronously on the
--     terminal request_logs INSERT for a delivered chat response — so it never
--     races the row's own creation.
--   * For sampled + successfully-judged requests, the async Hallucination job
--     RE-WRITES response_score with Trustworthiness folded in, in the SAME UPDATE
--     that stores the hallucination_* columns.
--
-- New columns (all nullable / defaulted → existing rows stay valid, no backfill):
--   response_score           0-100 smallint, HIGH = better; NULL until scored
--   response_score_breakdown component sub-scores + weights + raw inputs + version
--   response_scored_at       when the score was last written
--
-- NULL response_score means "not scored": errored, guardrail-blocked, preflight,
-- client-disconnected, or pre-existing rows. Chat completions only in V1
-- (mirrors Hallucination Detection); the Responses API route is not scored.
-- =============================================================================

alter table public.request_logs
  add column if not exists response_score           smallint,
  add column if not exists response_score_breakdown jsonb,
  add column if not exists response_scored_at        timestamptz;
