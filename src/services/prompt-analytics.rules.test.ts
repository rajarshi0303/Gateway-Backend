import { describe, it, expect } from "vitest";
import {
  buildPromptAnalytics,
  type PromptAnalyticsScan,
  type PromptRow,
} from "./prompt-analytics.rules";

// Behavior-driven: assert the metrics/leaderboards a caller sees for real numbers.

/** Build a PromptRow; sensible defaults so each test sets only what it exercises. */
function row(key: string, over: Partial<PromptRow> = {}): PromptRow {
  return {
    key,
    requests_cur: 0,
    requests_prev: 0,
    cost_sum: 0,
    cost_count: 0,
    latency_sum: 0,
    latency_count: 0,
    score_sum: 0,
    score_count: 0,
    ok_count: 0,
    error_count: 0,
    halluc_high: 0,
    halluc_evaluated: 0,
    ...over,
  };
}

function scan(partial: Partial<PromptAnalyticsScan>): PromptAnalyticsScan {
  return {
    window: {
      from: "2026-07-01T00:00:00Z",
      to: "2026-07-08T00:00:00Z",
      prev_from: "2026-06-24T00:00:00Z",
      span_secs: 604800,
    },
    totals: { requests_cur: 0, requests_prev: 0, tagged_cur: 0, untagged_cur: 0 },
    by_prompt: [],
    by_version: [],
    ...partial,
  };
}

describe("buildPromptAnalytics — per-prompt metrics", () => {
  it("computes averages and rates from raw aggregates", () => {
    const s = scan({
      by_prompt: [
        row("Customer Support Bot", {
          requests_cur: 100,
          requests_prev: 80,
          cost_sum: 0.3, // 100 priced rows
          cost_count: 100,
          latency_sum: 62000,
          latency_count: 100, // 620ms avg
          score_sum: 9200,
          score_count: 100, // 92 quality
          ok_count: 97,
          error_count: 3,
          halluc_high: 1,
          halluc_evaluated: 50,
        }),
      ],
    });
    const p = buildPromptAnalytics(s, "7d").prompts[0];
    expect(p.name).toBe("Customer Support Bot");
    expect(p.usage).toBe(100);
    expect(p.avg_cost).toBe(0.003);
    expect(p.avg_latency_ms).toBe(620);
    expect(p.quality_score).toBe(92);
    expect(p.success_rate).toBe(97);
    expect(p.failure_rate).toBe(3);
    expect(p.hallucination_rate).toBe(2); // 1 / 50 evaluated
    expect(p.trend).toBe("up"); // 100 vs 80
    expect(p.trend_pct).toBe(25);
  });

  it("returns null metrics when their denominators are zero", () => {
    // A prompt with only errored requests: no priced rows, no score, none evaluated.
    const s = scan({
      by_prompt: [
        row("Broken Prompt", {
          requests_cur: 4,
          cost_sum: 0,
          cost_count: 0,
          latency_sum: 4000,
          latency_count: 4,
          score_sum: 0,
          score_count: 0,
          ok_count: 0,
          error_count: 4,
          halluc_high: 0,
          halluc_evaluated: 0,
        }),
      ],
    });
    const p = buildPromptAnalytics(s, "7d").prompts[0];
    expect(p.avg_cost).toBeNull();
    expect(p.quality_score).toBeNull();
    expect(p.hallucination_rate).toBeNull(); // no evaluated rows
    expect(p.failure_rate).toBe(100);
    expect(p.avg_latency_ms).toBe(1000);
  });

  it("marks a prompt with no previous-window usage as 'new'", () => {
    const s = scan({ by_prompt: [row("Fresh Prompt", { requests_cur: 12, requests_prev: 0 })] });
    const p = buildPromptAnalytics(s, "7d").prompts[0];
    expect(p.trend).toBe("new");
    expect(p.trend_pct).toBeNull();
  });
});

describe("buildPromptAnalytics — leaderboards", () => {
  const busy = row("Busy", {
    requests_cur: 50,
    cost_sum: 5,
    cost_count: 50,
    latency_sum: 25000,
    latency_count: 50, // 500ms
    ok_count: 45,
    error_count: 5, // 10% failure
    halluc_high: 5,
    halluc_evaluated: 50, // 10%
  });
  const slowExpensive = row("Slow", {
    requests_cur: 20,
    cost_sum: 20,
    cost_count: 20,
    latency_sum: 60000,
    latency_count: 20, // 3000ms
    ok_count: 10,
    error_count: 10, // 50% failure
    halluc_high: 10,
    halluc_evaluated: 20, // 50%
  });
  // High rates but tiny volume — must be excluded from rate/latency/cost boards.
  const noisy = row("Noisy", {
    requests_cur: 1,
    cost_sum: 99,
    cost_count: 1,
    latency_sum: 99000,
    latency_count: 1, // 99s
    ok_count: 0,
    error_count: 1, // 100% failure
    halluc_high: 1,
    halluc_evaluated: 1, // 100%
  });

  it("ranks top prompts by usage (no volume floor)", () => {
    const a = buildPromptAnalytics(scan({ by_prompt: [slowExpensive, busy, noisy] }), "7d");
    expect(a.top_prompts.map((p) => p.name)).toEqual(["Busy", "Slow", "Noisy"]);
  });

  it("ranks slowest / most-expensive / failure / hallucination boards, excluding low-volume noise", () => {
    const a = buildPromptAnalytics(scan({ by_prompt: [busy, slowExpensive, noisy] }), "7d");
    // "Noisy" has the worst rates but only 1 request → dropped by the volume floor.
    expect(a.slowest_prompts.map((p) => p.name)).toEqual(["Slow", "Busy"]);
    expect(a.most_expensive_prompts.map((p) => p.name)).toEqual(["Slow", "Busy"]);
    expect(a.highest_failure_prompts.map((p) => p.name)).toEqual(["Slow", "Busy"]);
    expect(a.highest_hallucination_prompts.map((p) => p.name)).toEqual(["Slow", "Busy"]);
    expect(a.slowest_prompts.some((p) => p.name === "Noisy")).toBe(false);
  });
});

describe("buildPromptAnalytics — totals & versions", () => {
  it("reports tag coverage and passes through the window/range", () => {
    const a = buildPromptAnalytics(
      scan({ totals: { requests_cur: 200, requests_prev: 150, tagged_cur: 120, untagged_cur: 80 } }),
      "30d",
    );
    expect(a.range).toBe("30d");
    expect(a.totals.coverage_pct).toBe(60); // 120 / 200
    expect(a.totals.untagged).toBe(80);
    expect(a.window.from).toBe("2026-07-01T00:00:00Z");
  });

  it("maps the per-version breakdown for the drilldown", () => {
    const a = buildPromptAnalytics(
      scan({
        by_version: [
          row("v2", { requests_cur: 30, score_sum: 2850, score_count: 30 }),
          row("v1", { requests_cur: 10, score_sum: 800, score_count: 10 }),
        ],
      }),
      "7d",
    );
    expect(a.versions.map((v) => v.version)).toEqual(["v2", "v1"]);
    expect(a.versions[0].quality_score).toBe(95);
  });

  it("returns empty prompts/leaderboards for an org with no tagged data", () => {
    const a = buildPromptAnalytics(scan({}), "7d");
    expect(a.prompts).toEqual([]);
    expect(a.top_prompts).toEqual([]);
    expect(a.slowest_prompts).toEqual([]);
    expect(a.versions).toEqual([]);
  });
});
