import { supabase } from "../config/supabase";
import { createLogger } from "../lib/logger";
import { listRecentAnomalies } from "./budget.service";
import {
  buildInsights,
  type Insight,
  type InsightsScan,
  type DimensionRow,
  type RangeKey,
} from "./insights.rules";

// =========================================================================
// AI Cost Insights service — on-demand, deterministic.
//
// Aggregates the current + preceding window via the insights_scan() SQL function
// (one round trip), then runs the pure rule engine (insights.rules.ts) to render
// human-readable insights. No LLM, no writes, no background work. Mirrors the read
// conventions of cost-anomaly/cost-forecast services (supabase.rpc, Number()
// coercion of PostgREST/jsonb numerics, abortSignal passthrough).
// =========================================================================

const log = createLogger();

/** Supported dashboard ranges → window length in ms. Mirrors the frontend RANGES. */
const RANGES: Record<RangeKey, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  "90d": 90 * 24 * 60 * 60 * 1000,
};

export const DEFAULT_RANGE: RangeKey = "7d";

export function parseRange(raw: string | null | undefined): RangeKey {
  return raw && raw in RANGES ? (raw as RangeKey) : DEFAULT_RANGE;
}

export interface InsightFilters {
  provider?: string | null;
  model?: string | null;
  env?: string | null;
  feature?: string | null;
}

/** True when any dimension filter is active (anomalies are org-day level, so we omit
 *  them from a filtered view to avoid mismatched context). */
function hasFilter(f: InsightFilters): boolean {
  return Boolean(f.provider || f.model || f.env || f.feature);
}

function num(v: unknown): number {
  return v == null ? 0 : Number(v);
}

/** Coerce one raw insights_scan dimension row (jsonb numerics) into a typed row. */
function toDimRow(r: Record<string, unknown>): DimensionRow {
  return {
    key: String(r.key),
    cost_cur: num(r.cost_cur),
    cost_prev: num(r.cost_prev),
    requests_cur: num(r.requests_cur),
    requests_prev: num(r.requests_prev),
  };
}

function toScan(raw: Record<string, unknown>): InsightsScan {
  const totals = (raw.totals ?? {}) as Record<string, unknown>;
  const win = (raw.window ?? {}) as Record<string, unknown>;
  const rows = (v: unknown): DimensionRow[] =>
    Array.isArray(v) ? v.map((x) => toDimRow(x as Record<string, unknown>)) : [];
  return {
    window: {
      from: String(win.from ?? ""),
      to: String(win.to ?? ""),
      prev_from: String(win.prev_from ?? ""),
      span_secs: num(win.span_secs),
    },
    totals: {
      requests_cur: num(totals.requests_cur),
      requests_prev: num(totals.requests_prev),
      cost_cur: num(totals.cost_cur),
      cost_prev: num(totals.cost_prev),
      tokens_cur: num(totals.tokens_cur),
      tokens_prev: num(totals.tokens_prev),
    },
    by_model: rows(raw.by_model),
    by_provider: rows(raw.by_provider),
    by_feature: rows(raw.by_feature),
  };
}

/**
 * Compute the org's cost insights for the given range + optional filters. Returns a
 * ranked, capped list (may be empty for a low-volume org). Throws on a DB error so
 * the route surfaces a 500 (matches the budgets read path).
 */
export async function getInsights(
  orgId: string,
  range: RangeKey,
  filters: InsightFilters = {},
  signal?: AbortSignal,
): Promise<Insight[]> {
  const to = new Date();
  const from = new Date(to.getTime() - RANGES[range]);

  const rpc = supabase.rpc("insights_scan", {
    p_org_id: orgId,
    p_from: from.toISOString(),
    p_to: to.toISOString(),
    p_provider: filters.provider ?? null,
    p_model: filters.model ?? null,
    p_env: filters.env ?? null,
    p_feature: filters.feature ?? null,
  });

  const { data, error } = await (signal ? rpc.abortSignal(signal) : rpc);
  if (error) {
    log.error("insights", "insights_scan RPC failed", { org: orgId, error: error.message });
    throw error;
  }
  if (!data) return [];

  const scan = toScan(data as Record<string, unknown>);

  // Recent anomalies are org-day level and unfiltered; include them only in the
  // unfiltered view so a dimension-scoped panel doesn't show org-wide spikes.
  let anomalies: Awaited<ReturnType<typeof listRecentAnomalies>> = [];
  if (!hasFilter(filters)) {
    try {
      anomalies = await listRecentAnomalies(orgId, 3, signal);
    } catch (err) {
      // Anomalies are supplementary — a failure here must not drop the whole panel.
      log.error("insights", "Failed to read recent anomalies", {
        org: orgId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return buildInsights(scan, range, anomalies);
}
