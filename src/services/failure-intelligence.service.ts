import { supabase } from "../config/supabase";
import { createLogger } from "../lib/logger";
import {
  buildFailureClusters,
  type FailureCluster,
  type FailureScan,
  type SignalRow,
  type HallucinationRow,
  type RangeKey,
} from "./failure-intelligence.rules";

// =========================================================================
// AI Failure Intelligence service — on-demand, deterministic.
//
// Aggregates the current + preceding window via the failure_scan() SQL function
// (one round trip), then runs the pure rule engine (failure-intelligence.rules.ts)
// to produce ranked, actionable failure clusters. No LLM, no writes, no background
// work. Mirrors the read conventions of insights.service.ts (supabase.rpc, Number()
// coercion of PostgREST/jsonb numerics, abortSignal passthrough, throw-on-error).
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

export interface FailureFilters {
  provider?: string | null;
  model?: string | null;
  env?: string | null;
  feature?: string | null;
}

/** True when a metadata-only filter (env/feature) is active. guardrail_violations
 *  carry no metadata, so we drop guardrail-sourced clusters from a scoped view to
 *  avoid mismatched context (mirrors how insights omits anomalies under filters). */
function hasMetadataFilter(f: FailureFilters): boolean {
  return Boolean(f.env || f.feature);
}

function num(v: unknown): number {
  return v == null ? 0 : Number(v);
}

function str(v: unknown): string | null {
  return v == null ? null : String(v);
}

function toSignalRow(r: Record<string, unknown>): SignalRow {
  return {
    key: String(r.key),
    count_cur: num(r.count_cur),
    count_prev: num(r.count_prev),
    top_provider: str(r.top_provider),
    top_model: str(r.top_model),
    models_affected: num(r.models_affected),
  };
}

function toHallucination(r: Record<string, unknown> | null | undefined): HallucinationRow {
  const h = (r ?? {}) as Record<string, unknown>;
  return {
    count_cur: num(h.count_cur),
    count_prev: num(h.count_prev),
    top_provider: str(h.top_provider),
    top_model: str(h.top_model),
    models_affected: num(h.models_affected),
  };
}

function toScan(raw: Record<string, unknown>): FailureScan {
  const totals = (raw.totals ?? {}) as Record<string, unknown>;
  const win = (raw.window ?? {}) as Record<string, unknown>;
  const rows = (v: unknown): SignalRow[] =>
    Array.isArray(v) ? v.map((x) => toSignalRow(x as Record<string, unknown>)) : [];
  return {
    window: {
      from: String(win.from ?? ""),
      to: String(win.to ?? ""),
      prev_from: String(win.prev_from ?? ""),
      span_secs: num(win.span_secs),
    },
    totals: {
      failures_cur: num(totals.failures_cur),
      failures_prev: num(totals.failures_prev),
    },
    by_signal: rows(raw.by_signal),
    by_guardrail: rows(raw.by_guardrail),
    hallucination: toHallucination(raw.hallucination as Record<string, unknown>),
  };
}

/**
 * Compute the org's failure clusters for the given range + optional filters. Returns
 * a ranked, capped list (may be empty for a low-failure org). Throws on a DB error
 * so the route surfaces a 500 (matches the insights read path).
 */
export async function getFailureClusters(
  orgId: string,
  range: RangeKey,
  filters: FailureFilters = {},
  signal?: AbortSignal,
): Promise<FailureCluster[]> {
  const to = new Date();
  const from = new Date(to.getTime() - RANGES[range]);

  const rpc = supabase.rpc("failure_scan", {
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
    log.error("failures", "failure_scan RPC failed", { org: orgId, error: error.message });
    throw error;
  }
  if (!data) return [];

  const scan = toScan(data as Record<string, unknown>);
  return buildFailureClusters(scan, range, !hasMetadataFilter(filters));
}
