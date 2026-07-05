// =========================================================================
// AI Cost Insights — deterministic rule engine.
//
// Pure, I/O-free. Given the aggregates returned by the insights_scan() SQL
// function (current window + preceding equal-length window, per model/provider/
// feature) plus the org's recent cost anomalies, it produces a ranked list of
// human-readable insights. Every title/body is rendered from a fixed template
// filled with the computed numbers — there is NO LLM and NO network. Identical
// input always yields identical output, so this is fully unit-testable.
//
// "feature" is the product's project-like dimension (request_logs.metadata.feature).
// =========================================================================

export type InsightKind =
  | "trend"
  | "comparison"
  | "top_spender"
  | "anomaly"
  | "optimization";

export type InsightSeverity = "info" | "warning" | "critical";
export type InsightDimension = "model" | "provider" | "feature";

export interface Insight {
  id: string;
  kind: InsightKind;
  severity: InsightSeverity;
  title: string;
  body: string;
  dimension?: InsightDimension;
  metric?: number | null; // the headline number (e.g. cost delta USD)
  delta_pct?: number | null; // period-over-period % change, when defined
}

/** One dimension key's current vs previous cost & request counts (from insights_scan). */
export interface DimensionRow {
  key: string;
  cost_cur: number;
  cost_prev: number;
  requests_cur: number;
  requests_prev: number;
}

export interface InsightsScan {
  window: { from: string; to: string; prev_from: string; span_secs: number };
  totals: {
    requests_cur: number;
    requests_prev: number;
    cost_cur: number;
    cost_prev: number;
    tokens_cur: number;
    tokens_prev: number;
  };
  by_model: DimensionRow[];
  by_provider: DimensionRow[];
  by_feature: DimensionRow[];
}

/** Minimal anomaly shape consumed here (subset of budget.service CostAnomalyRow). */
export interface AnomalyInput {
  anomaly_date: string;
  spend_usd: number;
  baseline_avg_usd: number;
  ratio: number | null;
}

export type RangeKey = "24h" | "7d" | "30d" | "90d";

// ── Thresholds (tuned to avoid noise on small orgs) ────────────────────────────
const MIN_DELTA_PCT = 20; // a trend must move at least this much to surface
const TREND_MIN_COST_USD = 1; // ...and the dimension must spend at least this now-or-then
const WARNING_INCREASE_PCT = 50; // a cost increase this large reads as a warning
const COMPARISON_MIN_RATIO = 2; // "A costs Nx more than B" needs at least this ratio
const COMPARISON_MIN_COST_USD = 1; // both sides must be meaningful
const CONCENTRATION_PCT = 70; // one model owning this share of spend → optimization hint
const CONCENTRATION_MIN_COST_USD = 5; // ...only worth flagging above this total spend
const MAX_INSIGHTS = 8;

// Human phrasing for each range window (used in titles/bodies).
const PERIOD_LABEL: Record<RangeKey, string> = {
  "24h": "in the last 24h",
  "7d": "this week",
  "30d": "this month",
  "90d": "this quarter",
};

function usd(n: number): string {
  return `$${n.toFixed(2)}`;
}

/** Percent change prev→cur, or null when there's no positive baseline to divide by. */
function deltaPct(cur: number, prev: number): number | null {
  if (prev <= 0) return null;
  return ((cur - prev) / prev) * 100;
}

const SEVERITY_RANK: Record<InsightSeverity, number> = { critical: 2, warning: 1, info: 0 };

/**
 * Build the ranked insight list. Pure — same inputs always produce the same output.
 * `anomalies` is the org's recent cost_anomalies (may be empty).
 */
export function buildInsights(
  scan: InsightsScan,
  range: RangeKey,
  anomalies: AnomalyInput[] = [],
): Insight[] {
  const period = PERIOD_LABEL[range];
  const out: Insight[] = [];

  // 1. Anomalies — most recent first, surfaced as critical. Already detected by the
  //    daily sweep; we only render them here.
  for (const a of anomalies.slice(0, 3)) {
    if (a.ratio == null) continue;
    out.push({
      id: `anomaly:${a.anomaly_date}`,
      kind: "anomaly",
      severity: a.ratio >= 10 ? "critical" : "warning",
      title: `AI spending was ${a.ratio.toFixed(1)}× normal on ${a.anomaly_date}`,
      body: `Spent ${usd(a.spend_usd)} that day versus a typical ${usd(a.baseline_avg_usd)}/day.`,
      metric: a.spend_usd,
      delta_pct: null,
    });
  }

  // 2. Per-dimension spend trends (model, provider, feature). One insight per
  //    dimension key whose spend moved at least MIN_DELTA_PCT and clears the floor.
  const trendDims: Array<{ dim: InsightDimension; rows: DimensionRow[]; noun: string }> = [
    { dim: "model", rows: scan.by_model, noun: "usage" },
    { dim: "provider", rows: scan.by_provider, noun: "usage" },
    { dim: "feature", rows: scan.by_feature, noun: "spend" },
  ];
  for (const { dim, rows, noun } of trendDims) {
    for (const r of rows) {
      if (dim === "feature" && r.key === "(unset)") continue; // untagged bucket isn't a "project"
      const pct = deltaPct(r.cost_cur, r.cost_prev);
      if (pct == null) continue;
      if (Math.max(r.cost_cur, r.cost_prev) < TREND_MIN_COST_USD) continue;
      if (Math.abs(pct) < MIN_DELTA_PCT) continue;
      const rose = pct >= 0;
      const mag = Math.round(Math.abs(pct));
      out.push({
        id: `trend:${dim}:${r.key}`,
        kind: "trend",
        dimension: dim,
        severity: rose && pct >= WARNING_INCREASE_PCT ? "warning" : "info",
        title: `${r.key} ${noun} ${rose ? "increased" : "dropped"} ${mag}% ${period}`,
        body: `Spend went from ${usd(r.cost_prev)} to ${usd(r.cost_cur)} ${period}.`,
        metric: r.cost_cur - r.cost_prev,
        delta_pct: Math.round(pct * 10) / 10,
      });
    }
  }

  // 3. Comparison — top feature costs materially more than the next feature.
  const feats = scan.by_feature.filter((f) => f.key !== "(unset)");
  if (feats.length >= 2) {
    const [a, b] = feats; // already ordered by current cost desc
    if (b.cost_cur >= COMPARISON_MIN_COST_USD && a.cost_cur >= b.cost_cur * COMPARISON_MIN_RATIO) {
      const ratio = b.cost_cur > 0 ? a.cost_cur / b.cost_cur : 0;
      out.push({
        id: `comparison:feature:${a.key}:${b.key}`,
        kind: "comparison",
        dimension: "feature",
        severity: "info",
        title: `${a.key} requests cost ${ratio.toFixed(1)}× more than ${b.key}`,
        body: `${a.key}: ${usd(a.cost_cur)} vs ${b.key}: ${usd(b.cost_cur)} ${period}.`,
        metric: a.cost_cur - b.cost_cur,
        delta_pct: null,
      });
    }
  }

  // 4. Top spender — most expensive feature (the "project") this window.
  const topFeat = feats[0];
  if (topFeat && topFeat.cost_cur > 0) {
    const share =
      scan.totals.cost_cur > 0 ? (topFeat.cost_cur / scan.totals.cost_cur) * 100 : 0;
    out.push({
      id: `top_spender:feature:${topFeat.key}`,
      kind: "top_spender",
      dimension: "feature",
      severity: "info",
      title: `Most expensive feature: ${topFeat.key}`,
      body: `${usd(topFeat.cost_cur)} spent ${period} (${Math.round(share)}% of total).`,
      metric: topFeat.cost_cur,
      delta_pct: null,
    });
  }

  // 5. Optimization — spend concentrated in a single model. Deterministic hint only
  //    (no pricing lookup); phrased as a review prompt, never a firm claim.
  const topModel = scan.by_model[0];
  if (topModel && scan.totals.cost_cur >= CONCENTRATION_MIN_COST_USD) {
    const share = (topModel.cost_cur / scan.totals.cost_cur) * 100;
    if (share >= CONCENTRATION_PCT) {
      out.push({
        id: `optimization:model:${topModel.key}`,
        kind: "optimization",
        dimension: "model",
        severity: "info",
        title: `Spend is concentrated in ${topModel.key} (${Math.round(share)}%)`,
        body: `${topModel.key} drove ${usd(topModel.cost_cur)} of ${usd(scan.totals.cost_cur)} ${period} — worth checking if a cheaper model fits.`,
        metric: topModel.cost_cur,
        delta_pct: null,
      });
    }
  }

  // Rank: severity desc, then absolute headline metric desc. Cap the list.
  out.sort((x, y) => {
    const s = SEVERITY_RANK[y.severity] - SEVERITY_RANK[x.severity];
    if (s !== 0) return s;
    return Math.abs(y.metric ?? 0) - Math.abs(x.metric ?? 0);
  });
  return out.slice(0, MAX_INSIGHTS);
}
