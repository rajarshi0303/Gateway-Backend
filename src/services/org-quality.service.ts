// Organization AI Quality Score service — reads/writes org_quality_scores, the
// dashboard's primary AI-quality KPI table (migration 041).
//
// Two responsibilities, same split as routing-metrics.service.ts:
//   runQualitySweep()      — aggregation write, called by org-quality-cron.ts.
//   getOrgQualityScores()  — dashboard read, called by org-quality.route.ts.
//
// Unlike routing_metrics (read on every auto-route request — a genuine hot path),
// this is read on dashboard load only, so getOrgQualityScores() intentionally has
// NO in-memory cache: a plain indexed `where clerk_org_id = $1` select is already
// cheap, and skipping the cache avoids an extra staleness dimension for a KPI that
// only refreshes once a day anyway. getOrgQualityScores() still fails open — a DB
// error returns a fully-populated "no data" shape rather than throwing, so the
// dashboard degrades gracefully instead of erroring.
import { supabase } from "../config/supabase";
import { env } from "../config/env";
import { createLogger } from "../lib/logger";

const log = createLogger();

// ── Types ─────────────────────────────────────────────────────────────────────

const WINDOW_DAYS = [1, 7, 30] as const;
type WindowDays = (typeof WINDOW_DAYS)[number];

// Sentinel used in org_quality_scores.dimension_value for the org-level row (see
// migration 041's comment on why a NOT NULL sentinel is used instead of NULL).
const ORG_DIMENSION_SENTINEL = "";

export interface QualityWindow {
  score: number | null;
  scoredCount: number;
  sampleCount: number;
  prevScore: number | null;
  delta: number | null;
  insufficientData: boolean;
}

export interface DimensionQuality {
  dimensionValue: string;
  today: QualityWindow;
  sevenDay: QualityWindow;
  thirtyDay: QualityWindow;
}

export interface OrgQualityScores {
  org: { today: QualityWindow; sevenDay: QualityWindow; thirtyDay: QualityWindow };
  byModel: DimensionQuality[];
  byProvider: DimensionQuality[];
  byFeature: DimensionQuality[];
  computedAt: string | null;
}

interface QualityScoreRow {
  dimension_type: "org" | "model" | "provider" | "feature";
  dimension_value: string;
  window_days: number;
  quality_score: number | string | null;
  scored_count: number;
  sample_count: number;
  prev_quality_score: number | string | null;
  prev_scored_count: number;
  computed_at: string;
}

// ── Read path ─────────────────────────────────────────────────────────────────

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function toWindow(row: QualityScoreRow | undefined): QualityWindow {
  const score = row?.quality_score != null ? Number(row.quality_score) : null;
  const prevScore = row?.prev_quality_score != null ? Number(row.prev_quality_score) : null;
  const scoredCount = row?.scored_count ?? 0;
  return {
    score,
    scoredCount,
    sampleCount: row?.sample_count ?? 0,
    prevScore,
    delta: score != null && prevScore != null ? round2(score - prevScore) : null,
    insufficientData: scoredCount < env.ORG_QUALITY_MIN_SCORED_COUNT,
  };
}

function emptyOrgQualityScores(): OrgQualityScores {
  const empty = toWindow(undefined);
  return {
    org: { today: empty, sevenDay: empty, thirtyDay: empty },
    byModel: [],
    byProvider: [],
    byFeature: [],
    computedAt: null,
  };
}

/**
 * Reads all org_quality_scores rows for one org and shapes them into the
 * dashboard response: the org-level KPI (all 3 windows) plus model/provider/
 * feature drilldowns (each with all 3 windows). Fails open on DB error — returns
 * the same "no data" shape a brand-new org would see, never throws.
 */
export async function getOrgQualityScores(
  orgId: string,
  signal?: AbortSignal,
): Promise<OrgQualityScores> {
  const query = supabase.from("org_quality_scores").select("*").eq("clerk_org_id", orgId);
  const { data, error } = await (signal ? query.abortSignal(signal) : query);

  if (error) {
    log.error("org-quality", "Failed to load org_quality_scores from DB", {
      org: orgId,
      error: error.message,
    });
    return emptyOrgQualityScores(); // fail open
  }

  const rows = (data ?? []) as QualityScoreRow[];

  // dimension_type:dimension_value → { 1: row, 7: row, 30: row }
  const byKey = new Map<string, Partial<Record<WindowDays, QualityScoreRow>>>();
  let computedAt: string | null = null;
  for (const row of rows) {
    const key = `${row.dimension_type}:${row.dimension_value}`;
    const entry = byKey.get(key) ?? {};
    entry[row.window_days as WindowDays] = row;
    byKey.set(key, entry);
    if (!computedAt || row.computed_at > computedAt) computedAt = row.computed_at;
  }

  function windowsFor(dimensionType: string, dimensionValue: string) {
    const entry = byKey.get(`${dimensionType}:${dimensionValue}`);
    return {
      today: toWindow(entry?.[1]),
      sevenDay: toWindow(entry?.[7]),
      thirtyDay: toWindow(entry?.[30]),
    };
  }

  function drilldown(dimensionType: "model" | "provider" | "feature"): DimensionQuality[] {
    const values = new Set(
      rows.filter((r) => r.dimension_type === dimensionType).map((r) => r.dimension_value),
    );
    return Array.from(values).map((dimensionValue) => ({
      dimensionValue,
      ...windowsFor(dimensionType, dimensionValue),
    }));
  }

  return {
    org: windowsFor("org", ORG_DIMENSION_SENTINEL),
    byModel: drilldown("model"),
    byProvider: drilldown("provider"),
    byFeature: drilldown("feature"),
    computedAt,
  };
}

// ── Write path ────────────────────────────────────────────────────────────────

export interface QualitySweepResult {
  rowsUpserted: number;
  durationMs: number;
}

/**
 * Aggregates request_logs.response_score into org_quality_scores for all three
 * windows (Today/7d/30d) via refresh_org_quality_scores, once per window. Throws
 * on any DB error — the cron job catches and logs the failure.
 */
export async function runQualitySweep(): Promise<QualitySweepResult> {
  const start = Date.now();
  let rowsUpserted = 0;

  for (const windowDays of WINDOW_DAYS) {
    const { data, error } = await supabase.rpc("refresh_org_quality_scores", {
      p_window_days: windowDays,
    });

    if (error) {
      throw new Error(`org_quality_scores sweep failed (window=${windowDays}): ${error.message}`);
    }

    rowsUpserted += typeof data === "number" ? data : 0;
  }

  return { rowsUpserted, durationMs: Date.now() - start };
}
