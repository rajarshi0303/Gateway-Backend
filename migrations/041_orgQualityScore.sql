-- =============================================================================
-- Organization AI Quality Score — the platform's primary AI-quality KPI.
--
-- Aggregates the EXISTING per-response Response Score (request_logs.response_score,
-- migration 040) into org-scoped rollups at four levels — org, model, provider, and
-- feature-tag (metadata->>'feature') — over three trailing windows (1/7/30 days),
-- each alongside the immediately preceding window of equal length so the dashboard
-- can show a trend delta without a second live query.
--
-- This is NOT the same as routing_metrics.live_quality_score (migrations 032/039):
-- that is a GLOBAL, non-org-scoped signal derived from hallucination_confidence,
-- feeding the routing engine's model-selection heuristic. This table is org-scoped,
-- derived from response_score, and feeds the dashboard KPI. Complementary, separate
-- concerns — this migration does not touch routing_metrics.
--
-- No new per-response computation, no new LLM calls: response_score is already
-- computed and stored by the existing Response Score feature. This migration only
-- adds a background rollup of that existing column.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- org_quality_scores — one row per (org, dimension_type, dimension_value, window).
--
-- dimension_value is NOT NULL with an empty-string sentinel ('') for the org-level
-- row (dimension_type = 'org'), rather than a nullable column with two partial
-- unique indexes. This keeps the upsert a single INSERT ... ON CONFLICT statement
-- (Postgres requires one arbiter index per INSERT; NULL dimension_value would need
-- two different partial indexes and therefore two INSERT statements). The sentinel
-- is an internal storage detail only — the read layer (org-quality.service.ts)
-- never surfaces it; org-level rows are exposed with no dimensionValue field.
--
-- quality_score is a single DERIVATION SEAM (same pattern as
-- routing_metrics.live_quality_score, migration 039): today it is
-- avg(response_score) alone. Future quality signals (explicit user feedback,
-- task-completion detection, etc.) blend into that one SQL expression in
-- refresh_org_quality_scores below, without any schema change here.
--
-- scored_count / sample_count are always the true, ungated counts — sample-size
-- gating (deciding when a score is "confident enough" to show) is a READ-TIME
-- decision (env.ORG_QUALITY_MIN_SCORED_COUNT, applied in org-quality.service.ts),
-- not baked into this table. Any future consumer of this table must apply that
-- gate itself — do not treat a low-scored_count quality_score as reliable.
-- -----------------------------------------------------------------------------
create table if not exists public.org_quality_scores (
  clerk_org_id        text          not null references public.organizations(clerk_org_id) on delete cascade,
  dimension_type      text          not null check (dimension_type in ('org', 'model', 'provider', 'feature')),
  dimension_value     text          not null default '',   -- '' sentinel for dimension_type = 'org'
  window_days         int           not null check (window_days in (1, 7, 30)),
  quality_score       numeric(5,2),                          -- null when scored_count = 0
  scored_count        int           not null default 0,      -- current-period rows with response_score is not null
  sample_count        int           not null default 0,      -- current-period rows, total (coverage denominator)
  prev_quality_score  numeric(5,2),                           -- same metric, immediately preceding equal-length period
  prev_scored_count   int           not null default 0,
  computed_at         timestamptz   not null default now(),
  unique (clerk_org_id, dimension_type, dimension_value, window_days)
);

-- Dashboard read: fetch every row for one org in a single query.
create index if not exists org_quality_scores_org_idx
  on public.org_quality_scores (clerk_org_id);

alter table public.org_quality_scores enable row level security;

-- -----------------------------------------------------------------------------
-- Supports the sweep's all-org, time-bounded scan below. request_logs_org_started_idx
-- (clerk_org_id, started_at desc) doesn't help here — this query filters by
-- started_at only, across every org at once (mirroring refresh_routing_metrics'
-- all-(provider,model) sweep), not by a single org's rows.
-- -----------------------------------------------------------------------------
create index if not exists request_logs_started_at_idx
  on public.request_logs (started_at desc);

-- =============================================================================
-- refresh_org_quality_scores(p_window_days int) → int
--
-- Aggregates request_logs.response_score into org_quality_scores for ONE window
-- width, across every org/model/provider/feature at once via GROUPING SETS — one
-- scan of the union of the current + previous period, not four separate scans.
-- Called three times per sweep tick (p_window_days = 1, 7, 30) by
-- org-quality.service.ts::runQualitySweep().
--
-- "Today" (p_window_days = 1) is a ROLLING trailing 24h from now(), not the
-- UTC-calendar-day-so-far. This is a deliberate difference from cost_anomaly_scan's
-- "complete previous UTC day" convention: it keeps all three windows (1/7/30)
-- consistently "trailing N days from now" so "Today" never reads as a
-- near-empty partial day right after UTC midnight. Do not "fix" this to match
-- cost_anomaly_scan without discussing the dashboard UX first.
--
-- Only status is irrelevant here (unlike cost aggregations) — response_score
-- itself is already null for errored/blocked/unscored rows, so filtering on
-- "response_score is not null" is the correct scored-rows predicate; sample_count
-- intentionally counts ALL rows (including unscored ones) as the coverage
-- denominator, so the UI can show e.g. "340 of 512 requests scored".
-- =============================================================================
create or replace function public.refresh_org_quality_scores(
  p_window_days int
)
returns int
language plpgsql
as $$
declare
  v_period_start      timestamptz := now() - (p_window_days || ' days')::interval;
  v_prev_period_start timestamptz := now() - (2 * p_window_days || ' days')::interval;
  v_upserted          int;
begin
  with agg as (
    select
      clerk_org_id,
      model,
      provider,
      metadata ->> 'feature'                                 as feature,
      grouping(model)                                        as g_model,
      grouping(provider)                                     as g_provider,
      grouping(metadata ->> 'feature')                        as g_feature,
      avg(response_score) filter (
        where started_at >= v_period_start and response_score is not null
      )                                                       as score,
      count(*) filter (
        where started_at >= v_period_start and response_score is not null
      )                                                       as scored_count,
      count(*) filter (where started_at >= v_period_start)   as sample_count,
      avg(response_score) filter (
        where started_at < v_period_start and response_score is not null
      )                                                       as prev_score,
      count(*) filter (
        where started_at < v_period_start and response_score is not null
      )                                                       as prev_scored_count
    from public.request_logs
    where started_at >= v_prev_period_start
    group by grouping sets (
      (clerk_org_id),
      (clerk_org_id, model),
      (clerk_org_id, provider),
      (clerk_org_id, metadata ->> 'feature')
    )
  ),
  tagged as (
    select
      clerk_org_id,
      case
        when g_model = 0    then 'model'
        when g_provider = 0 then 'provider'
        when g_feature = 0  then 'feature'
        else 'org'
      end                                                     as dimension_type,
      case
        when g_model = 0    then model
        when g_provider = 0 then provider
        when g_feature = 0  then feature
        else ''
      end                                                     as dimension_value,
      score, scored_count, sample_count, prev_score, prev_scored_count
    from agg
    -- Exclude the "no feature tag" bucket (feature grouping set, feature is null) —
    -- an untagged request isn't a meaningful "feature" drilldown row.
    where not (g_feature = 0 and feature is null)
  )
  insert into public.org_quality_scores (
    clerk_org_id, dimension_type, dimension_value, window_days,
    quality_score, scored_count, sample_count,
    prev_quality_score, prev_scored_count, computed_at
  )
  select
    clerk_org_id,
    dimension_type,
    dimension_value,
    p_window_days,
    round(score, 2),
    scored_count,
    sample_count,
    round(prev_score, 2),
    prev_scored_count,
    now()
  from tagged
  on conflict (clerk_org_id, dimension_type, dimension_value, window_days) do update set
    quality_score      = excluded.quality_score,
    scored_count        = excluded.scored_count,
    sample_count        = excluded.sample_count,
    prev_quality_score  = excluded.prev_quality_score,
    prev_scored_count   = excluded.prev_scored_count,
    computed_at         = excluded.computed_at;

  get diagnostics v_upserted = row_count;
  return v_upserted;
end;
$$;
