-- =============================================================================
-- routing_metrics — per-(provider, model) performance snapshot
--
-- Aggregated by the routing-metrics cron (src/jobs/routing-metrics-cron.ts)
-- from request_logs. One row per (provider, model), upserted on each sweep.
--
-- The routing engine reads this table (via a 30-second in-memory cache) to
-- replace hand-curated catalog values with live latency and success rate:
--   cheapest    → Live Pricing     (pricing.ts — unchanged)
--   fastest     → Live Latency     (average_latency_ms; fallback: catalog.avgLatencyMs)
--   best_quality→ Live Quality Score × Live Success Rate  (fallback: catalog.qualityScore)
--   balanced    → Live Pricing + Live Latency + Live Quality Score + Live Success Rate
--
-- average_latency_ms is nullable: a model with zero successful requests in the
-- window produces no avg (NULL) and the engine falls back to catalog.avgLatencyMs.
--
-- Migration 039 extends this table + refresh_routing_metrics with the live quality
-- signal (average_confidence, evaluation_count, live_quality_score). This file's
-- refresh_routing_metrics definition is superseded by 039's — apply both in order.
-- =============================================================================

create table if not exists public.routing_metrics (
  provider              text         not null,
  model                 text         not null,
  average_latency_ms    int,                        -- null when no ok rows in window
  success_rate          numeric(5,4) not null,       -- 0.0000–1.0000
  error_rate            numeric(5,4) not null,       -- 1 - success_rate
  availability          numeric(5,4) not null,       -- fraction of hours with >= 1 success
  request_count         int          not null,
  window_hours          int          not null,       -- lookback window used for this snapshot
  computed_at           timestamptz  not null default now(),
  unique (provider, model)
);

-- Engine cache refresh reads all rows; this index supports direct lookup by key.
create index if not exists routing_metrics_provider_model_idx
  on public.routing_metrics (provider, model);


-- =============================================================================
-- refresh_routing_metrics(p_window_hours int) → int
--
-- Aggregates the last p_window_hours of request_logs into routing_metrics via
-- a single INSERT ... ON CONFLICT DO UPDATE. Returns the count of rows upserted.
--
-- Called via supabase.rpc('refresh_routing_metrics', { p_window_hours }) from
-- src/services/routing-metrics.service.ts::runMetricsSweep().
--
-- Metrics:
--   average_latency_ms  avg of latency_ms on ok-status rows (null = no ok rows)
--   success_rate        ok rows / total rows
--   error_rate          error rows / total rows
--   availability        fraction of UTC hours in the window with >= 1 successful request
--   request_count       total rows in the window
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
     availability, request_count, window_hours, computed_at)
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
    now()                                                       as computed_at
  from public.request_logs
  where started_at >= v_since
  group by provider, model
  on conflict (provider, model) do update set
    average_latency_ms = excluded.average_latency_ms,
    success_rate       = excluded.success_rate,
    error_rate         = excluded.error_rate,
    availability       = excluded.availability,
    request_count      = excluded.request_count,
    window_hours       = excluded.window_hours,
    computed_at        = excluded.computed_at;

  get diagnostics v_upserted = row_count;
  return v_upserted;
end;
$$;
