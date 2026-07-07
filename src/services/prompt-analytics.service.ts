import { supabase } from "../config/supabase";
import { createLogger } from "../lib/logger";
import {
  buildPromptAnalytics,
  type PromptAnalytics,
  type PromptAnalyticsScan,
  type PromptRow,
  type RangeKey,
} from "./prompt-analytics.rules";

// =========================================================================
// Prompt Analytics service — on-demand, deterministic.
//
// Aggregates the current + preceding window via the prompt_analytics_scan() SQL
// function (one round trip), then runs the pure rule engine
// (prompt-analytics.rules.ts) to compute per-prompt metrics and leaderboards. No LLM,
// no writes, no background work. Mirrors the read conventions of the insights service
// (supabase.rpc, Number() coercion of PostgREST/jsonb numerics, abortSignal
// passthrough, throw-on-error so the route surfaces a 500).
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

export interface PromptAnalyticsFilters {
  provider?: string | null;
  model?: string | null;
  env?: string | null;
  feature?: string | null;
  /** When set, the scan additionally returns the per-version breakdown for this prompt. */
  prompt_name?: string | null;
}

function num(v: unknown): number {
  return v == null ? 0 : Number(v);
}

/** Coerce one raw scan row (jsonb numerics) into a typed PromptRow. */
function toRow(r: Record<string, unknown>): PromptRow {
  return {
    key: String(r.key),
    requests_cur: num(r.requests_cur),
    requests_prev: num(r.requests_prev),
    cost_sum: num(r.cost_sum),
    cost_count: num(r.cost_count),
    latency_sum: num(r.latency_sum),
    latency_count: num(r.latency_count),
    score_sum: num(r.score_sum),
    score_count: num(r.score_count),
    ok_count: num(r.ok_count),
    error_count: num(r.error_count),
    halluc_high: num(r.halluc_high),
    halluc_evaluated: num(r.halluc_evaluated),
  };
}

function toScan(raw: Record<string, unknown>): PromptAnalyticsScan {
  const totals = (raw.totals ?? {}) as Record<string, unknown>;
  const win = (raw.window ?? {}) as Record<string, unknown>;
  const rows = (v: unknown): PromptRow[] =>
    Array.isArray(v) ? v.map((x) => toRow(x as Record<string, unknown>)) : [];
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
      tagged_cur: num(totals.tagged_cur),
      untagged_cur: num(totals.untagged_cur),
    },
    by_prompt: rows(raw.by_prompt),
    by_version: rows(raw.by_version),
  };
}

/**
 * Compute the org's prompt analytics for the given range + optional filters. Returns
 * the metrics view (may have an empty prompt list for a low-volume or untagged org).
 * Throws on a DB error so the route surfaces a 500 (matches the insights read path).
 */
export async function getPromptAnalytics(
  orgId: string,
  range: RangeKey,
  filters: PromptAnalyticsFilters = {},
  signal?: AbortSignal,
): Promise<PromptAnalytics> {
  const to = new Date();
  const from = new Date(to.getTime() - RANGES[range]);

  const rpc = supabase.rpc("prompt_analytics_scan", {
    p_org_id: orgId,
    p_from: from.toISOString(),
    p_to: to.toISOString(),
    p_provider: filters.provider ?? null,
    p_model: filters.model ?? null,
    p_env: filters.env ?? null,
    p_feature: filters.feature ?? null,
    p_prompt_name: filters.prompt_name ?? null,
  });

  const { data, error } = await (signal ? rpc.abortSignal(signal) : rpc);
  if (error) {
    log.error("prompt-analytics", "prompt_analytics_scan RPC failed", {
      org: orgId,
      error: error.message,
    });
    throw error;
  }

  const scan = toScan((data ?? {}) as Record<string, unknown>);
  return buildPromptAnalytics(scan, range);
}
