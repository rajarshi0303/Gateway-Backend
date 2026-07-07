// =========================================================================
// Prompt Analytics — deterministic rule engine.
//
// Pure, I/O-free. Given the raw aggregates returned by the prompt_analytics_scan()
// SQL function (current window + preceding equal-length window, per prompt_name and,
// in drilldown, per prompt_version), it computes the per-prompt metrics and ranked
// leaderboards the dashboard renders. Every number is derived arithmetically from the
// scan — there is NO LLM and NO network. Identical input always yields identical
// output, so this is fully unit-testable.
//
// "prompt_name" / "prompt_version" are platform-only tags on request_logs.metadata;
// rows without a prompt_name are excluded from per-prompt aggregation upstream (in the
// SQL) and surface only via totals.untagged.
// =========================================================================

export type RangeKey = "24h" | "7d" | "30d" | "90d";
export type Trend = "up" | "down" | "flat" | "new";

/** One prompt's (or version's) raw current-vs-previous aggregates from the scan. */
export interface PromptRow {
  key: string;
  requests_cur: number;
  requests_prev: number;
  cost_sum: number;
  cost_count: number;
  latency_sum: number;
  latency_count: number;
  score_sum: number;
  score_count: number;
  ok_count: number;
  error_count: number;
  halluc_high: number;
  halluc_evaluated: number;
}

export interface PromptAnalyticsScan {
  window: { from: string; to: string; prev_from: string; span_secs: number };
  totals: {
    requests_cur: number;
    requests_prev: number;
    tagged_cur: number;
    untagged_cur: number;
  };
  by_prompt: PromptRow[];
  by_version: PromptRow[];
}

/** Computed metrics common to a prompt and a prompt version. */
export interface PromptMetricsBase {
  usage: number; // current-window request count
  trend: Trend; // usage direction vs the previous window
  trend_pct: number | null; // usage % change (null when no baseline)
  avg_cost: number | null; // USD per request, over priced rows
  total_cost: number; // USD this window
  avg_latency_ms: number | null;
  quality_score: number | null; // 0–100, avg(response_score)
  success_rate: number | null; // % of requests with status='ok'
  failure_rate: number | null; // % of requests with status='error'
  hallucination_rate: number | null; // % of evaluated rows judged high-risk
  evaluated_count: number; // rows with a hallucination verdict (rate denominator)
}

export interface PromptMetrics extends PromptMetricsBase {
  name: string;
}
export interface PromptVersionMetrics extends PromptMetricsBase {
  version: string;
}

export interface PromptAnalytics {
  range: RangeKey;
  window: PromptAnalyticsScan["window"];
  totals: {
    requests: number;
    requests_prev: number;
    tagged: number;
    untagged: number;
    coverage_pct: number | null; // tagged / requests, % (null when no requests)
  };
  prompts: PromptMetrics[]; // full table, ranked by usage desc
  top_prompts: PromptMetrics[]; // by usage
  slowest_prompts: PromptMetrics[]; // by avg latency
  most_expensive_prompts: PromptMetrics[]; // by total cost
  highest_failure_prompts: PromptMetrics[]; // by failure rate
  highest_hallucination_prompts: PromptMetrics[]; // by hallucination rate
  versions: PromptVersionMetrics[]; // populated only in the drilldown
}

// ── Tunables ────────────────────────────────────────────────────────────────
const LEADERBOARD_SIZE = 5;
// A rate/latency/cost leaderboard needs enough volume to be meaningful — a single
// slow or failed request shouldn't top the board. The usage board has no floor.
const MIN_REQUESTS_FOR_RATE_RANK = 5;

function round(n: number, dp: number): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}

/** Average, or null when there's nothing to average. */
function avg(sum: number, count: number, dp: number): number | null {
  return count > 0 ? round(sum / count, dp) : null;
}

/** Percentage numer/denom (0–100), or null when there's no denominator. */
function pct(numer: number, denom: number): number | null {
  return denom > 0 ? round((numer / denom) * 100, 2) : null;
}

/** Usage trend prev→cur: "new" when there was no prior baseline but there is now. */
function trendOf(cur: number, prev: number): { trend: Trend; trend_pct: number | null } {
  if (prev <= 0) return { trend: cur > 0 ? "new" : "flat", trend_pct: null };
  const p = ((cur - prev) / prev) * 100;
  const trend: Trend = p > 1 ? "up" : p < -1 ? "down" : "flat";
  return { trend, trend_pct: round(p, 1) };
}

function toMetrics(r: PromptRow): PromptMetricsBase {
  const { trend, trend_pct } = trendOf(r.requests_cur, r.requests_prev);
  return {
    usage: r.requests_cur,
    trend,
    trend_pct,
    avg_cost: avg(r.cost_sum, r.cost_count, 6),
    total_cost: round(r.cost_sum, 6),
    avg_latency_ms: r.latency_count > 0 ? Math.round(r.latency_sum / r.latency_count) : null,
    quality_score: avg(r.score_sum, r.score_count, 1),
    success_rate: pct(r.ok_count, r.requests_cur),
    failure_rate: pct(r.error_count, r.requests_cur),
    hallucination_rate: pct(r.halluc_high, r.halluc_evaluated),
    evaluated_count: r.halluc_evaluated,
  };
}

/** Sort by a metric desc, pushing null/ineligible metrics to the bottom, taking top N. */
function rank(
  prompts: PromptMetrics[],
  metric: (p: PromptMetrics) => number | null,
  { requireVolume = false }: { requireVolume?: boolean } = {},
): PromptMetrics[] {
  return prompts
    .filter((p) => {
      const v = metric(p);
      if (v == null) return false;
      if (requireVolume && p.usage < MIN_REQUESTS_FOR_RATE_RANK) return false;
      return true;
    })
    .sort((a, b) => (metric(b) as number) - (metric(a) as number))
    .slice(0, LEADERBOARD_SIZE);
}

/**
 * Build the prompt analytics view. Pure — same inputs always produce the same output.
 * `prompts` is the full ranked-by-usage table; the leaderboards are convenience slices.
 */
export function buildPromptAnalytics(
  scan: PromptAnalyticsScan,
  range: RangeKey,
): PromptAnalytics {
  const prompts: PromptMetrics[] = scan.by_prompt
    .map((r) => ({ name: r.key, ...toMetrics(r) }))
    .sort((a, b) => b.usage - a.usage);

  const versions: PromptVersionMetrics[] = scan.by_version
    .map((r) => ({ version: r.key, ...toMetrics(r) }))
    .sort((a, b) => b.usage - a.usage);

  const t = scan.totals;
  return {
    range,
    window: scan.window,
    totals: {
      requests: t.requests_cur,
      requests_prev: t.requests_prev,
      tagged: t.tagged_cur,
      untagged: t.untagged_cur,
      coverage_pct: pct(t.tagged_cur, t.requests_cur),
    },
    prompts,
    top_prompts: prompts.slice(0, LEADERBOARD_SIZE),
    slowest_prompts: rank(prompts, (p) => p.avg_latency_ms, { requireVolume: true }),
    most_expensive_prompts: rank(prompts, (p) => p.total_cost, { requireVolume: true }),
    highest_failure_prompts: rank(prompts, (p) => p.failure_rate, { requireVolume: true }),
    highest_hallucination_prompts: rank(prompts, (p) => p.hallucination_rate, {
      requireVolume: true,
    }),
    versions,
  };
}
