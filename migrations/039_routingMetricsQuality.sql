-- =============================================================================
-- routing_metrics — live quality signal (Live Quality Score)
--
-- Extends the per-(provider, model) snapshot (migration 032) with a live quality
-- score derived from real production traffic, so the routing engine can prefer
-- models that produce the most trustworthy responses instead of relying solely
-- on the hand-curated catalog.qualityScore.
--
-- Today the signal is Hallucination Detection: request_logs.hallucination_confidence
-- (migration 037) is a 0-100 LLM-as-a-Judge trustworthiness score (HIGH = good),
-- the same scale and polarity as catalog.qualityScore. Only sampled, successful
-- requests are evaluated; unevaluated rows have a NULL confidence and are ignored
-- by the aggregation below.
--
-- New columns (all nullable / defaulted → existing rows stay valid, no backfill):
--   average_confidence   avg hallucination_confidence over evaluated rows in window
--   evaluation_count     count of evaluated rows in window (gate for the engine)
--   live_quality_score   derived quality score (NULL when no evaluation data)
--   quality_computed_at  when quality was last derived (NULL until first data)
--
-- The routing engine consumes ONLY live_quality_score (+ evaluation_count as the
-- min-sample gate) and stays unaware of how it's derived. live_quality_score is a
-- single derivation seam: future signals (Groundedness, Cross-Model Verification,
-- Human/AI Evaluations, Benchmarks, Citation Verification, Internal Scoring) blend
-- into the one SQL expression below without touching the engine.
-- =============================================================================

alter table public.routing_metrics
  add column if not exists average_confidence  numeric(5,2),
  add column if not exists evaluation_count    int not null default 0,
  add column if not exists live_quality_score  numeric(5,2),
  add column if not exists quality_computed_at  timestamptz;


-- =============================================================================
-- refresh_routing_metrics(p_window_hours int) → int
--
-- Re-created to additionally aggregate the live quality signal. Latency /
-- reliability / availability aggregation is unchanged from migration 032.
--
-- Quality metrics (evaluated rows only — hallucination_confidence IS NOT NULL):
--   average_confidence   avg(hallucination_confidence)         (NULL when none)
--   evaluation_count     count of rows with a verdict
--   live_quality_score   DERIVATION SEAM — today = average_confidence
--   quality_computed_at  now() when >= 1 evaluated row, else NULL
-- =============================================================================
create or replace function public.refresh_routing_metrics(
  p_window_hours int default 24
)
returns int
language plpgsql
as $$
declare
  v_since    timestamptz := now() - (p_window_hours || ' hours')::interval;
  v_upserted int;
begin
  insert into public.routing_metrics
    (provider, model, average_latency_ms, success_rate, error_rate,
     availability, request_count, window_hours, computed_at,
     average_confidence, evaluation_count, live_quality_score, quality_computed_at)
  select
    provider,
    model,
    avg(latency_ms) filter (where status = 'ok')::int          as average_latency_ms,
    round(
      count(*) filter (where status = 'ok')::numeric
      / nullif(count(*), 0),
      4
    )                                                           as success_rate,
    round(
      count(*) filter (where status = 'error')::numeric
      / nullif(count(*), 0),
      4
    )                                                           as error_rate,
    round(
      count(distinct date_trunc('hour', started_at))
        filter (where status = 'ok')::numeric
      / nullif(count(distinct date_trunc('hour', started_at)), 0),
      4
    )                                                           as availability,
    count(*)::int                                               as request_count,
    p_window_hours                                              as window_hours,
    now()                                                       as computed_at,
    -- ── Live quality signal (evaluated rows only) ─────────────────────────────
    round(
      avg(hallucination_confidence)
        filter (where hallucination_confidence is not null),
      2
    )                                                           as average_confidence,
    count(*) filter (where hallucination_confidence is not null)::int
                                                                as evaluation_count,
    -- live_quality_score: single derivation seam. Today = avg confidence, which is
    -- already a 0-100 trustworthiness score on the same scale/polarity as
    -- catalog.qualityScore. Future quality signals blend into THIS expression.
    round(
      avg(hallucination_confidence)
        filter (where hallucination_confidence is not null),
      2
    )                                                           as live_quality_score,
    case
      when count(*) filter (where hallucination_confidence is not null) > 0
      then now()
    end                                                         as quality_computed_at
  from public.request_logs
  where started_at >= v_since
  group by provider, model
  on conflict (provider, model) do update set
    average_latency_ms  = excluded.average_latency_ms,
    success_rate        = excluded.success_rate,
    error_rate          = excluded.error_rate,
    availability        = excluded.availability,
    request_count       = excluded.request_count,
    window_hours        = excluded.window_hours,
    computed_at         = excluded.computed_at,
    average_confidence  = excluded.average_confidence,
    evaluation_count    = excluded.evaluation_count,
    live_quality_score  = excluded.live_quality_score,
    quality_computed_at = excluded.quality_computed_at;

  get diagnostics v_upserted = row_count;
  return v_upserted;
end;
$$;
