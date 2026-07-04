// Routing metrics service — reads live performance data from the routing_metrics
// table and exposes it to the routing engine via a short-lived in-memory cache.
//
// Two responsibilities:
//   getRoutingMetrics()  — cache-backed read, called on every auto-route request.
//   runMetricsSweep()    — aggregation write, called by routing-metrics-cron.ts.
//
// getRoutingMetrics() always fails open: on any DB error it returns an empty Map
// so the routing engine falls back to catalog values rather than failing the request.
import { supabase } from "../config/supabase";
import { env } from "../config/env";
import { createLogger } from "../lib/logger";

const log = createLogger();

// ── Types ─────────────────────────────────────────────────────────────────────

export interface RoutingMetricsRow {
  provider: string;
  model: string;
  // null when no successful requests existed in the aggregation window (all errors).
  // The engine falls back to catalog.avgLatencyMs in this case.
  averageLatencyMs: number | null;
  successRate: number; // 0–1
  errorRate: number;   // 0–1
  availability: number; // fraction of hours in window with >= 1 successful request
  requestCount: number;
  // ── Live quality signal (see migration 039) ──────────────────────────────────
  // null when no requests were evaluated for quality in the aggregation window.
  averageConfidence: number | null;
  // Count of evaluated (hallucination-judged) rows in the window. The engine gates
  // on this before trusting liveQualityScore. 0 when nothing was evaluated.
  evaluationCount: number;
  // Derived live quality score (0–100, same scale as catalog.qualityScore). null
  // when no evaluation data exists. The engine reads ONLY this — it stays unaware
  // of how the score is derived (today: hallucination confidence).
  liveQualityScore: number | null;
}

// Keyed by `${provider}:${model}` for O(1) engine lookups.
export type RoutingMetricsMap = Map<string, RoutingMetricsRow>;

// ── In-memory cache (global — routing metrics are not org-specific) ───────────

interface CacheEntry {
  value: RoutingMetricsMap;
  expiresAt: number;
}

let cacheEntry: CacheEntry | null = null;

// ── Read path ─────────────────────────────────────────────────────────────────

/**
 * Returns a snapshot of live routing metrics from in-memory cache.
 *
 * Cache TTL is ROUTING_METRICS_CACHE_TTL_MS (default 30 s). On DB error or
 * exception, returns an empty Map without caching — the engine falls back to
 * catalog values and the next call retries the DB.
 */
export async function getRoutingMetrics(): Promise<RoutingMetricsMap> {
  if (cacheEntry && cacheEntry.expiresAt > Date.now()) {
    return cacheEntry.value;
  }

  try {
    const { data, error } = await supabase
      .from("routing_metrics")
      .select(
        "provider, model, average_latency_ms, success_rate, error_rate, availability, request_count, average_confidence, evaluation_count, live_quality_score",
      );

    if (error) {
      log.error("routing-metrics", "Failed to load routing_metrics from DB", {
        error: error.message,
      });
      return new Map(); // fail open — not cached; next call retries
    }

    const map: RoutingMetricsMap = new Map();
    for (const row of data ?? []) {
      const key = `${row.provider}:${row.model}`;
      map.set(key, {
        provider: row.provider,
        model: row.model,
        averageLatencyMs:
          row.average_latency_ms != null ? Number(row.average_latency_ms) : null,
        successRate: Number(row.success_rate),
        errorRate: Number(row.error_rate),
        availability: Number(row.availability),
        requestCount: row.request_count,
        averageConfidence:
          row.average_confidence != null ? Number(row.average_confidence) : null,
        evaluationCount: row.evaluation_count ?? 0,
        liveQualityScore:
          row.live_quality_score != null ? Number(row.live_quality_score) : null,
      });
    }

    cacheEntry = {
      value: map,
      expiresAt: Date.now() + env.ROUTING_METRICS_CACHE_TTL_MS,
    };
    return map;
  } catch (err) {
    log.error("routing-metrics", "Unexpected error loading routing_metrics", {
      error: err instanceof Error ? err.message : String(err),
    });
    return new Map(); // fail open
  }
}

// ── Write path ────────────────────────────────────────────────────────────────

export interface MetricsSweepResult {
  modelsUpserted: number;
  durationMs: number;
}

/**
 * Aggregates the last ROUTING_METRICS_WINDOW_HOURS of request_logs into
 * routing_metrics via the refresh_routing_metrics Postgres function, then
 * invalidates the in-memory cache so the next engine read picks up fresh data.
 *
 * Throws on DB error — the cron job catches and logs the failure.
 */
export async function runMetricsSweep(): Promise<MetricsSweepResult> {
  const start = Date.now();

  const { data, error } = await supabase.rpc("refresh_routing_metrics", {
    p_window_hours: env.ROUTING_METRICS_WINDOW_HOURS,
  });

  if (error) {
    throw new Error(`routing_metrics sweep failed: ${error.message}`);
  }

  // Invalidate cache — the engine will load fresh data on the next auto-route request.
  cacheEntry = null;

  const modelsUpserted = typeof data === "number" ? data : 0;
  return { modelsUpserted, durationMs: Date.now() - start };
}

// ── Test helper ───────────────────────────────────────────────────────────────

/** Reset the cache — used in tests to ensure a clean state between cases. */
export function _resetCacheForTesting(): void {
  cacheEntry = null;
}
