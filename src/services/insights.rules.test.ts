import { describe, it, expect } from "vitest";
import {
  buildInsights,
  type InsightsScan,
  type AnomalyInput,
  type DimensionRow,
} from "./insights.rules";

// Behavior-driven: assert the insights a caller sees for real numbers, not internals.

function row(key: string, cost_cur: number, cost_prev: number, req = 10): DimensionRow {
  return { key, cost_cur, cost_prev, requests_cur: req, requests_prev: req };
}

function scan(partial: Partial<InsightsScan>): InsightsScan {
  return {
    window: { from: "2026-07-01T00:00:00Z", to: "2026-07-08T00:00:00Z", prev_from: "2026-06-24T00:00:00Z", span_secs: 604800 },
    totals: { requests_cur: 0, requests_prev: 0, cost_cur: 0, cost_prev: 0, tokens_cur: 0, tokens_prev: 0 },
    by_model: [],
    by_provider: [],
    by_feature: [],
    ...partial,
  };
}

describe("buildInsights — trends", () => {
  it("flags a model whose spend rose past the delta threshold", () => {
    const s = scan({ by_model: [row("gpt-5", 14.3, 10)], totals: { ...scan({}).totals, cost_cur: 14.3, cost_prev: 10 } });
    const trend = buildInsights(s, "7d").find((i) => i.id === "trend:model:gpt-5");
    expect(trend).toBeDefined();
    expect(trend!.title).toBe("gpt-5 usage increased 43% this week");
    expect(trend!.delta_pct).toBe(43);
    expect(trend!.kind).toBe("trend");
  });

  it("flags a drop with 'dropped' phrasing", () => {
    const s = scan({ by_provider: [row("anthropic", 7.3, 10)] });
    const trend = buildInsights(s, "7d").find((i) => i.id === "trend:provider:anthropic");
    expect(trend!.title).toBe("anthropic usage dropped 27% this week");
    expect(trend!.severity).toBe("info");
  });

  it("marks a large increase as a warning", () => {
    const s = scan({ by_feature: [row("search", 20, 10)] });
    const trend = buildInsights(s, "7d").find((i) => i.id === "trend:feature:search");
    expect(trend!.severity).toBe("warning"); // +100% >= WARNING_INCREASE_PCT
  });

  it("ignores sub-threshold moves and sub-floor spend", () => {
    const small = scan({ by_model: [row("gpt-5", 0.1, 0.05)] }); // below $1 floor
    const tiny = scan({ by_model: [row("gpt-5", 10.5, 10)] }); // +5% < 20%
    expect(buildInsights(small, "7d").some((i) => i.kind === "trend")).toBe(false);
    expect(buildInsights(tiny, "7d").some((i) => i.kind === "trend")).toBe(false);
  });

  it("omits a delta when the previous window had no spend", () => {
    const s = scan({ by_model: [row("gpt-5", 12, 0)] });
    expect(buildInsights(s, "7d").some((i) => i.id === "trend:model:gpt-5")).toBe(false);
  });

  it("does not treat the untagged '(unset)' feature bucket as a trend", () => {
    const s = scan({ by_feature: [row("(unset)", 50, 10)] });
    expect(buildInsights(s, "7d").some((i) => i.dimension === "feature" && i.kind === "trend")).toBe(false);
  });

  it("uses range-appropriate period wording", () => {
    const daily = buildInsights(scan({ by_model: [row("gpt-5", 14.3, 10)] }), "24h").find((i) => i.kind === "trend");
    expect(daily!.title).toContain("in the last 24h");
  });
});

describe("buildInsights — comparison & top spender", () => {
  it("reports a feature costing multiples of the next feature", () => {
    const s = scan({ by_feature: [row("search", 30, 30), row("chat", 10, 10)], totals: { ...scan({}).totals, cost_cur: 40 } });
    const cmp = buildInsights(s, "7d").find((i) => i.kind === "comparison");
    expect(cmp!.title).toBe("search requests cost 3.0× more than chat");
  });

  it("names the most expensive feature with its share of total", () => {
    const s = scan({ by_feature: [row("customer-support-ai", 60, 60), row("chat", 40, 40)], totals: { ...scan({}).totals, cost_cur: 100 } });
    const top = buildInsights(s, "7d").find((i) => i.kind === "top_spender");
    expect(top!.title).toBe("Most expensive feature: customer-support-ai");
    expect(top!.body).toContain("60% of total");
  });

  it("does not compare when the ratio is below threshold", () => {
    const s = scan({ by_feature: [row("search", 12, 12), row("chat", 10, 10)] });
    expect(buildInsights(s, "7d").some((i) => i.kind === "comparison")).toBe(false);
  });
});

describe("buildInsights — anomalies & optimization", () => {
  it("renders a recent anomaly as a critical insight when the ratio is large", () => {
    const anomalies: AnomalyInput[] = [
      { anomaly_date: "2026-06-30", spend_usd: 420, baseline_avg_usd: 18, ratio: 23.3 },
    ];
    const first = buildInsights(scan({}), "7d", anomalies)[0];
    expect(first.kind).toBe("anomaly");
    expect(first.severity).toBe("critical");
    expect(first.title).toBe("AI spending was 23.3× normal on 2026-06-30");
  });

  it("flags spend concentrated in one model as an optimization hint", () => {
    const s = scan({ by_model: [row("gpt-5", 80, 80), row("gpt-4o-mini", 10, 10)], totals: { ...scan({}).totals, cost_cur: 90 } });
    const opt = buildInsights(s, "7d").find((i) => i.kind === "optimization");
    expect(opt).toBeDefined();
    expect(opt!.title).toContain("Spend is concentrated in gpt-5");
  });
});

describe("buildInsights — ranking & bounds", () => {
  it("orders critical anomalies ahead of info insights and caps the list", () => {
    const anomalies: AnomalyInput[] = [{ anomaly_date: "2026-06-30", spend_usd: 420, baseline_avg_usd: 18, ratio: 23.3 }];
    const s = scan({
      by_model: Array.from({ length: 12 }, (_, i) => row(`m${i}`, 100 - i, 10)),
      totals: { ...scan({}).totals, cost_cur: 1000, cost_prev: 120 },
    });
    const res = buildInsights(s, "7d", anomalies);
    expect(res.length).toBeLessThanOrEqual(8);
    expect(res[0].severity).toBe("critical");
  });

  it("returns an empty list for an org with no data", () => {
    expect(buildInsights(scan({}), "7d")).toEqual([]);
  });
});
