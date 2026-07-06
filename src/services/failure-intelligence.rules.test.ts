import { describe, it, expect } from "vitest";
import {
  buildFailureClusters,
  type FailureScan,
  type SignalRow,
  type HallucinationRow,
} from "./failure-intelligence.rules";

// Behavior-driven: assert the clusters a caller sees for real numbers, not internals.

function sig(
  key: string,
  count_cur: number,
  count_prev = 0,
  extra: Partial<SignalRow> = {},
): SignalRow {
  return {
    key,
    count_cur,
    count_prev,
    top_provider: "openai",
    top_model: "gpt-4o",
    models_affected: 1,
    ...extra,
  };
}

const NO_HALL: HallucinationRow = {
  count_cur: 0,
  count_prev: 0,
  top_provider: null,
  top_model: null,
  models_affected: 0,
};

function scan(partial: Partial<FailureScan>): FailureScan {
  const by_signal = partial.by_signal ?? [];
  const by_guardrail = partial.by_guardrail ?? [];
  const hallucination = partial.hallucination ?? NO_HALL;
  const failures_cur =
    by_signal.reduce((s, r) => s + r.count_cur, 0) +
    by_guardrail.reduce((s, r) => s + r.count_cur, 0) +
    hallucination.count_cur;
  const failures_prev =
    by_signal.reduce((s, r) => s + r.count_prev, 0) +
    by_guardrail.reduce((s, r) => s + r.count_prev, 0) +
    hallucination.count_prev;
  return {
    window: {
      from: "2026-07-01T00:00:00Z",
      to: "2026-07-08T00:00:00Z",
      prev_from: "2026-06-24T00:00:00Z",
      span_secs: 604800,
    },
    totals: partial.totals ?? { failures_cur, failures_prev },
    by_signal,
    by_guardrail,
    hallucination,
  };
}

describe("buildFailureClusters — signal → cluster mapping", () => {
  it("maps rate_limit to the Rate Limit Errors cluster with count and affected model", () => {
    const c = buildFailureClusters(scan({ by_signal: [sig("rate_limit", 12)] }), "7d");
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({
      id: "cluster:rate_limit",
      title: "Rate Limit Errors",
      count: 12,
      top_provider: "openai",
      top_model: "gpt-4o",
    });
    expect(c[0].root_cause).toMatch(/limit/i);
    expect(c[0].suggested_fix).toMatch(/TPM|RPM|fallback/i);
  });

  it("maps the 'auth' signal (401/403 split) to Authentication Errors, critical", () => {
    const c = buildFailureClusters(scan({ by_signal: [sig("auth", 3)] }), "7d");
    expect(c[0].title).toBe("Authentication Errors");
    expect(c[0].severity).toBe("critical"); // inherently critical
  });

  it("merges invalid_request and non-auth upstream_client_error into one Invalid Requests cluster", () => {
    const c = buildFailureClusters(
      scan({
        by_signal: [
          sig("invalid_request", 4, 0, { top_model: "gpt-4o" }),
          sig("upstream_client_error", 6, 0, { top_model: "gpt-4o-mini" }),
        ],
      }),
      "7d",
    );
    const invalid = c.filter((x) => x.id === "cluster:invalid");
    expect(invalid).toHaveLength(1);
    expect(invalid[0].count).toBe(10); // summed
    expect(invalid[0].top_model).toBe("gpt-4o-mini"); // larger contributor wins
  });

  it("maps token_limit to its own Token Limit Errors cluster", () => {
    const c = buildFailureClusters(scan({ by_signal: [sig("token_limit", 8)] }), "7d");
    expect(c[0].title).toBe("Token Limit Errors");
  });

  it("maps a guardrail block to its cluster", () => {
    const c = buildFailureClusters(
      scan({ by_guardrail: [sig("prompt_injection", 5)] }),
      "7d",
    );
    expect(c[0].id).toBe("cluster:prompt_injection");
    expect(c[0].title).toBe("Prompt Injection");
  });

  it("maps high-risk hallucinations to the Hallucinations cluster", () => {
    const c = buildFailureClusters(
      scan({
        hallucination: {
          count_cur: 9,
          count_prev: 2,
          top_provider: "anthropic",
          top_model: "claude-3-5-sonnet",
          models_affected: 2,
        },
      }),
      "7d",
    );
    expect(c[0].id).toBe("cluster:hallucination");
    expect(c[0].top_provider).toBe("anthropic");
  });

  it("folds an unknown signal into Other Failures rather than dropping it", () => {
    const c = buildFailureClusters(scan({ by_signal: [sig("some_new_type", 3)] }), "7d");
    expect(c[0].id).toBe("cluster:other");
  });
});

describe("buildFailureClusters — severity escalation", () => {
  it("escalates an info cluster to warning on a sharp spike above the floor", () => {
    // invalid is info by default; +150% over prev, count above the floor.
    const c = buildFailureClusters(scan({ by_signal: [sig("invalid_request", 10, 4)] }), "7d");
    expect(c[0].delta_pct).toBe(150);
    expect(c[0].severity).toBe("warning");
  });

  it("does not escalate a small spike below the count floor", () => {
    const c = buildFailureClusters(scan({ by_signal: [sig("invalid_request", 3, 1)] }), "7d");
    expect(c[0].severity).toBe("info");
  });

  it("escalates a dominant, materially large cluster to critical", () => {
    // rate_limit is warning by default; 30 of 30 failures (100% share) and >= 25.
    const c = buildFailureClusters(scan({ by_signal: [sig("rate_limit", 30)] }), "7d");
    expect(c[0].severity).toBe("critical");
  });

  it("keeps an inherently-critical cluster critical regardless of share", () => {
    const c = buildFailureClusters(
      scan({ by_signal: [sig("configuration", 1), sig("rate_limit", 100)] }),
      "7d",
    );
    const config = c.find((x) => x.id === "cluster:configuration");
    expect(config!.severity).toBe("critical");
  });
});

describe("buildFailureClusters — trend", () => {
  it("reports null delta and flat trend when there is no baseline", () => {
    const c = buildFailureClusters(scan({ by_signal: [sig("timeout", 5, 0)] }), "7d");
    expect(c[0].delta_pct).toBeNull();
    expect(c[0].trend).toBe("flat");
  });

  it("reports an up trend on an increase", () => {
    const c = buildFailureClusters(scan({ by_signal: [sig("timeout", 20, 10)] }), "7d");
    expect(c[0].trend).toBe("up");
    expect(c[0].delta_pct).toBe(100);
  });

  it("reports a down trend on a decrease", () => {
    const c = buildFailureClusters(scan({ by_signal: [sig("timeout", 5, 10)] }), "7d");
    expect(c[0].trend).toBe("down");
    expect(c[0].delta_pct).toBe(-50);
  });

  it("treats a tiny change as flat", () => {
    const c = buildFailureClusters(scan({ by_signal: [sig("timeout", 21, 20)] }), "7d");
    expect(c[0].trend).toBe("flat"); // 5% < TREND_FLAT_PCT
  });
});

describe("buildFailureClusters — ranking, filters, and empties", () => {
  it("returns an empty list when there are no current failures", () => {
    expect(buildFailureClusters(scan({}), "7d")).toEqual([]);
  });

  it("ignores a cluster that only existed in the previous window", () => {
    const c = buildFailureClusters(scan({ by_signal: [sig("timeout", 0, 8)] }), "7d");
    expect(c).toEqual([]);
  });

  it("ranks critical clusters ahead of larger non-critical ones", () => {
    const c = buildFailureClusters(
      scan({ by_signal: [sig("rate_limit", 8), sig("auth", 2)] }),
      "7d",
    );
    expect(c[0].id).toBe("cluster:auth"); // critical first despite lower count
    expect(c[1].id).toBe("cluster:rate_limit");
  });

  it("omits guardrail-sourced clusters when guardrails are excluded (filtered view)", () => {
    const c = buildFailureClusters(
      scan({ by_signal: [sig("rate_limit", 4)], by_guardrail: [sig("pii", 9)] }),
      "7d",
      false,
    );
    expect(c.map((x) => x.id)).toEqual(["cluster:rate_limit"]);
  });

  it("computes share_pct against total failures", () => {
    const c = buildFailureClusters(
      scan({ by_signal: [sig("rate_limit", 3), sig("timeout", 1)] }),
      "7d",
    );
    const rl = c.find((x) => x.id === "cluster:rate_limit");
    expect(rl!.share_pct).toBe(75); // 3 of 4
  });
});
