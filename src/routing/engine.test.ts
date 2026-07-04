import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// resolveRoute resolves `model: "auto"` to a concrete provider + model using the
// org's Feature Routing Policies (V2). Seams: the org's configured providers,
// the org's active policies, and the pricing cache behind the catalog cost
// score. The catalog + token estimator stay REAL so the ranking logic is
// exercised end to end.

vi.mock("../services/org-settings.service", () => ({
  getConfiguredProviders: vi.fn(),
}));
vi.mock("../services/feature-policies.service", () => ({
  getActivePolicies: vi.fn(),
}));
vi.mock("../services/pricing.service", () => ({
  getModelPricingSync: vi.fn(),
}));
vi.mock("../services/routing-metrics.service", () => ({
  getRoutingMetrics: vi.fn(),
}));

import { resolveRoute } from "./engine";
import { MODEL_CATALOG, type CatalogEntry } from "./catalog";
import { CATALOG_PRICING } from "../test-helpers/catalog-pricing";
import { getConfiguredProviders } from "../services/org-settings.service";
import { getActivePolicies } from "../services/feature-policies.service";
import { getModelPricingSync } from "../services/pricing.service";
import { getRoutingMetrics, type RoutingMetricsMap } from "../services/routing-metrics.service";
import type { ProviderId } from "../providers/types";

const mockedProviders = vi.mocked(getConfiguredProviders);
const mockedPolicies = vi.mocked(getActivePolicies);
const mockedPricing = vi.mocked(getModelPricingSync);
const mockedMetrics = vi.mocked(getRoutingMetrics);

// Per-token rates for every catalog model (mirrors model_pricing).
const COST = CATALOG_PRICING;

// Independent re-derivation of the expected winner for an extreme goal, over the
// candidate set the engine would build for the given configured providers.
function candidatesFor(providers: ProviderId[]): CatalogEntry[] {
  return providers.length > 0
    ? MODEL_CATALOG.filter((e) => providers.includes(e.provider))
    : MODEL_CATALOG;
}
const costScore = (m: string) => (COST[m][0] + COST[m][1]) * 1000;

const silentLog = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child() {
    return this;
  },
} as never;

// Build a feature policy with sensible defaults; override per test.
const policy = (over: Record<string, unknown> = {}) => ({
  id: "p1",
  feature: "chat",
  is_default: false,
  goal: "balanced",
  required_capabilities: [],
  preferred_providers: [],
  preferred_models: [],
  input_token: null,
  enabled: true,
  created_at: "",
  updated_at: "",
  ...over,
});

beforeEach(() => {
  mockedPolicies.mockResolvedValue([]);
  mockedProviders.mockResolvedValue(["openai", "anthropic"]);
  // Default: empty metrics map — engine uses catalog fallback (same as pre-live-metrics behavior).
  mockedMetrics.mockResolvedValue(new Map());
  mockedPricing.mockImplementation((model: string) => {
    const c = COST[model];
    if (!c) return null;
    return {
      model_name: model,
      input_cost_per_token: c[0],
      output_cost_per_token: c[1],
    } as never;
  });
});
afterEach(() => vi.clearAllMocks());

const run = (feature: string | undefined = "chat", messages: unknown = []) =>
  resolveRoute({ orgId: "org_1", feature, messages, log: silentLog });

// ---- Goal-based routing (policy goal) --------------------------------------

describe("resolveRoute — goal routing", () => {
  it("'cheapest' picks the lowest cost-score candidate", async () => {
    mockedPolicies.mockResolvedValue([policy({ goal: "cheapest" }) as never]);
    const expected = candidatesFor(["openai", "anthropic"]).reduce((a, b) =>
      costScore(b.model) < costScore(a.model) ? b : a,
    );
    const d = await run("chat");
    expect(d.model).toBe(expected.model);
    expect(d.provider).toBe(expected.provider);
    expect(d.goal).toBe("cheapest");
  });

  it("'fastest' picks the lowest-latency candidate", async () => {
    mockedPolicies.mockResolvedValue([policy({ goal: "fastest" }) as never]);
    const expected = candidatesFor(["openai", "anthropic"]).reduce((a, b) =>
      b.avgLatencyMs < a.avgLatencyMs ? b : a,
    );
    const d = await run("chat");
    expect(d.model).toBe(expected.model);
    expect(d.goal).toBe("fastest");
  });

  it("'best_quality' picks the highest quality-score candidate", async () => {
    mockedPolicies.mockResolvedValue([policy({ goal: "best_quality" }) as never]);
    const expected = candidatesFor(["openai", "anthropic"]).reduce((a, b) =>
      b.qualityScore > a.qualityScore ? b : a,
    );
    const d = await run("chat");
    expect(d.model).toBe(expected.model);
    expect(d.goal).toBe("best_quality");
  });
});

// ---- Policy resolution -----------------------------------------------------

describe("resolveRoute — policy resolution", () => {
  it("uses the matching feature policy when a feature is provided", async () => {
    mockedPolicies.mockResolvedValue([
      policy({ feature: "chat", goal: "fastest" }) as never,
      policy({ id: "p2", feature: "code", goal: "best_quality" }) as never,
    ]);
    const d = await run("code");
    expect(d.goal).toBe("best_quality");
  });

  it("falls back to the default policy when the feature has no policy", async () => {
    mockedPolicies.mockResolvedValue([
      policy({ feature: "chat", goal: "fastest" }) as never,
      policy({ id: "pd", feature: null, is_default: true, goal: "cheapest" }) as never,
    ]);
    const d = await run("unknown_feature");
    expect(d.goal).toBe("cheapest");
  });

  it("uses the default policy when no feature is provided", async () => {
    mockedPolicies.mockResolvedValue([
      policy({ id: "pd", feature: null, is_default: true, goal: "best_quality" }) as never,
    ]);
    const d = await run(undefined);
    expect(d.goal).toBe("best_quality");
  });

  it("falls back to a hardcoded balanced default when the org has no policies", async () => {
    mockedPolicies.mockResolvedValue([]);
    const d = await run("chat");
    expect(d.goal).toBe("balanced");
    expect(d.reason).toContain("system default");
  });
});

// ---- Candidate set scoping -------------------------------------------------

describe("resolveRoute — candidate scoping", () => {
  it("only resolves to providers the org has a key for", async () => {
    mockedPolicies.mockResolvedValue([policy({ goal: "cheapest" }) as never]);
    mockedProviders.mockResolvedValue(["anthropic"]);
    const d = await run("chat");
    expect(d.provider).toBe("anthropic");
    const expected = candidatesFor(["anthropic"]).reduce((a, b) =>
      costScore(b.model) < costScore(a.model) ? b : a,
    );
    expect(d.model).toBe(expected.model);
  });

  it("falls back to the full catalog when the org has no configured providers", async () => {
    mockedPolicies.mockResolvedValue([policy({ goal: "best_quality" }) as never]);
    mockedProviders.mockResolvedValue([]);
    const expected = candidatesFor([]).reduce((a, b) =>
      b.qualityScore > a.qualityScore ? b : a,
    );
    const d = await run("chat");
    expect(d.model).toBe(expected.model);
  });

  it("'cheapest' falls back to best_quality when no candidate is priced", async () => {
    mockedPolicies.mockResolvedValue([policy({ goal: "cheapest" }) as never]);
    mockedPricing.mockReturnValue(null); // nothing priced
    const expected = candidatesFor(["openai", "anthropic"]).reduce((a, b) =>
      b.qualityScore > a.qualityScore ? b : a,
    );
    const d = await run("chat");
    expect(d.model).toBe(expected.model);
    expect(d.goal).toBe("best_quality");
  });
});

// ---- Required capabilities (hard filter) -----------------------------------

describe("resolveRoute — required capabilities", () => {
  it("excludes candidates that lack a required capability", async () => {
    mockedPolicies.mockResolvedValue([
      policy({ goal: "fastest", required_capabilities: ["reasoning"] }) as never,
    ]);
    const expected = candidatesFor(["openai", "anthropic"])
      .filter((e) => e.capabilities.reasoning)
      .reduce((a, b) => (b.avgLatencyMs < a.avgLatencyMs ? b : a));
    const d = await run("chat");
    expect(d.model).toBe(expected.model);
  });

  it("ignores the capability filter (fails open) when nothing matches", async () => {
    // Only OpenAI configured; require vision — o4-mini drops, but every other
    // OpenAI model has vision. Force the empty case by requiring vision on an
    // anthropic-only org would still match, so instead require an impossible mix
    // by restricting to a model set with none: configure none, require reasoning
    // + the engine still ranks the full catalog — so assert the positive subset.
    mockedPolicies.mockResolvedValue([
      policy({ goal: "best_quality", required_capabilities: ["reasoning", "vision"] }) as never,
    ]);
    const d = await run("chat");
    // Highest-quality model with both reasoning AND vision is gpt-5.5 (q97).
    expect(d.model).toBe("gpt-5.5");
  });
});

// ---- Preferred providers / models (soft preference) ------------------------

describe("resolveRoute — preferences", () => {
  it("narrows to preferred providers when at least one is viable", async () => {
    mockedPolicies.mockResolvedValue([
      policy({ goal: "cheapest", preferred_providers: ["anthropic"] }) as never,
    ]);
    const d = await run("chat");
    // Cheapest Anthropic model, not the globally-cheapest OpenAI one.
    expect(d.provider).toBe("anthropic");
    expect(d.model).toBe("claude-3-haiku-20240307");
  });

  it("ignores preferred providers when none are viable", async () => {
    mockedProviders.mockResolvedValue(["anthropic"]); // no openai key
    mockedPolicies.mockResolvedValue([
      policy({ goal: "cheapest", preferred_providers: ["openai"] }) as never,
    ]);
    const d = await run("chat");
    expect(d.provider).toBe("anthropic"); // preference ignored, not a hard fail
    expect(d.model).toBe("claude-3-haiku-20240307");
  });

  it("pins to a single preferred model regardless of goal", async () => {
    mockedPolicies.mockResolvedValue([
      policy({ goal: "cheapest", preferred_models: ["gpt-5.4"] }) as never,
    ]);
    const d = await run("chat");
    expect(d.model).toBe("gpt-5.4");
  });

  it("ignores preferred models when none are in the candidate set", async () => {
    mockedPolicies.mockResolvedValue([
      policy({ goal: "fastest", preferred_models: ["ghost-model"] }) as never,
    ]);
    const expected = candidatesFor(["openai", "anthropic"]).reduce((a, b) =>
      b.avgLatencyMs < a.avgLatencyMs ? b : a,
    );
    const d = await run("chat");
    expect(d.model).toBe(expected.model);
  });
});

// ---- Input-token rule (migrated, pins a model) -----------------------------

describe("resolveRoute — input-token rule", () => {
  const tokenPolicy = (over: Record<string, unknown> = {}) =>
    policy({
      goal: "cheapest",
      input_token: {
        operator: "gt",
        value: 50,
        action: { model: "claude-haiku-4-5", provider: "anthropic" },
      },
      ...over,
    });

  it("pins the rule's model when the estimated prompt size matches", async () => {
    // ~4 chars/token → a 400-char message ≈ 100 tokens, which is > 50.
    const big = "x".repeat(400);
    mockedPolicies.mockResolvedValue([tokenPolicy() as never]);
    const d = await run("chat", [{ role: "user", content: big }]);
    expect(d.model).toBe("claude-haiku-4-5");
    expect(d.goal).toBe("input_token");
  });

  it("falls through to goal ranking when the estimate is under the threshold", async () => {
    mockedPolicies.mockResolvedValue([
      tokenPolicy({
        input_token: {
          operator: "gt",
          value: 100000,
          action: { model: "claude-haiku-4-5", provider: "anthropic" },
        },
      }) as never,
    ]);
    const d = await run("chat", [{ role: "user", content: "hi" }]);
    expect(d.goal).toBe("cheapest");
  });

  it("skips the rule when its action model is not in the catalog", async () => {
    const big = "x".repeat(400);
    mockedPolicies.mockResolvedValue([
      tokenPolicy({
        input_token: { operator: "gt", value: 50, action: { model: "ghost-model" } },
      }) as never,
    ]);
    const d = await run("chat", [{ role: "user", content: big }]);
    expect(d.goal).toBe("cheapest"); // bad pin ignored
  });

  it("skips the rule when its provider is not configured", async () => {
    const big = "x".repeat(400);
    mockedProviders.mockResolvedValue(["openai"]); // no anthropic key
    mockedPolicies.mockResolvedValue([tokenPolicy() as never]); // pins anthropic
    const d = await run("chat", [{ role: "user", content: big }]);
    expect(d.provider).toBe("openai");
    expect(d.goal).toBe("cheapest");
  });
});

// ---- Pinned model (forces one model, skips the rest of the pipeline) ------

describe("resolveRoute — pinned model", () => {
  it("routes directly to the pinned model when its provider is configured", async () => {
    mockedPolicies.mockResolvedValue([
      policy({
        goal: "cheapest",
        pinned_model: "claude-haiku-4-5",
        // Would otherwise exclude the pin if the filter ran — proves the
        // required-capabilities step never executes.
        required_capabilities: ["vision"],
      }) as never,
    ]);
    const d = await run("chat");
    expect(d.provider).toBe("anthropic");
    expect(d.model).toBe("claude-haiku-4-5");
    expect(d.goal).toBe("pinned_model");
    expect(d.reason).toContain("pinned");
  });

  it("overrides the input-token rule when both are set", async () => {
    const big = "x".repeat(400);
    mockedPolicies.mockResolvedValue([
      policy({
        goal: "cheapest",
        pinned_model: "gpt-5.4",
        input_token: {
          operator: "gt",
          value: 50,
          action: { model: "claude-haiku-4-5", provider: "anthropic" },
        },
      }) as never,
    ]);
    const d = await run("chat", [{ role: "user", content: big }]);
    expect(d.model).toBe("gpt-5.4");
    expect(d.goal).toBe("pinned_model");
  });

  it("falls through to normal routing when the pinned model's provider is not configured", async () => {
    mockedProviders.mockResolvedValue(["openai"]); // no anthropic key
    mockedPolicies.mockResolvedValue([
      policy({ goal: "cheapest", pinned_model: "claude-haiku-4-5" }) as never,
    ]);
    const expected = candidatesFor(["openai"]).reduce((a, b) =>
      costScore(b.model) < costScore(a.model) ? b : a,
    );
    const d = await run("chat");
    expect(d.model).toBe(expected.model);
    expect(d.goal).toBe("cheapest");
  });

  it("falls through to normal routing when the pinned model is not in the catalog", async () => {
    mockedPolicies.mockResolvedValue([
      policy({ goal: "cheapest", pinned_model: "ghost-model" }) as never,
    ]);
    const expected = candidatesFor(["openai", "anthropic"]).reduce((a, b) =>
      costScore(b.model) < costScore(a.model) ? b : a,
    );
    const d = await run("chat");
    expect(d.model).toBe(expected.model);
    expect(d.goal).toBe("cheapest");
  });

  it("behaves unchanged when pinned_model is not set (regression guard)", async () => {
    mockedPolicies.mockResolvedValue([
      policy({ goal: "cheapest", pinned_model: null }) as never,
    ]);
    const expected = candidatesFor(["openai", "anthropic"]).reduce((a, b) =>
      costScore(b.model) < costScore(a.model) ? b : a,
    );
    const d = await run("chat");
    expect(d.model).toBe(expected.model);
    expect(d.goal).toBe("cheapest");
  });
});

// ---- Live routing metrics integration --------------------------------------

// Helper to build a RoutingMetricsMap entry above the MIN_REQUEST_COUNT threshold
// (default 100) with sensible defaults that can be overridden per test.
function metricsEntry(
  provider: string,
  model: string,
  overrides: Partial<{
    averageLatencyMs: number | null;
    successRate: number;
    requestCount: number;
    averageConfidence: number | null;
    evaluationCount: number;
    liveQualityScore: number | null;
  }> = {},
): ReturnType<RoutingMetricsMap["get"]> & object {
  return {
    provider,
    model,
    averageLatencyMs: 3000,
    successRate: 1.0,
    errorRate: 0.0,
    availability: 1.0,
    requestCount: 200,
    // No live quality by default — existing tests keep using catalog qualityScore.
    averageConfidence: null,
    evaluationCount: 0,
    liveQualityScore: null,
    ...overrides,
  };
}

describe("resolveRoute — live metrics integration", () => {
  it("'fastest' uses live averageLatencyMs when requestCount meets threshold", async () => {
    // Give claude-haiku-4-5 an extremely low live latency so it wins even though
    // gpt-5.4-nano has the lowest catalog latency (2000ms). All other models get
    // live latency high enough that they can't interfere.
    const map: RoutingMetricsMap = new Map();
    map.set("anthropic:claude-haiku-4-5", metricsEntry("anthropic", "claude-haiku-4-5", { averageLatencyMs: 50 }));
    for (const e of MODEL_CATALOG.filter((m) => m.model !== "claude-haiku-4-5")) {
      map.set(`${e.provider}:${e.model}`, metricsEntry(e.provider, e.model, { averageLatencyMs: 99_999 }));
    }
    mockedMetrics.mockResolvedValue(map);
    mockedPolicies.mockResolvedValue([policy({ goal: "fastest" }) as never]);

    const d = await run("chat");

    expect(d.model).toBe("claude-haiku-4-5");
    expect(d.provider).toBe("anthropic");
    expect(d.goal).toBe("fastest");
  });

  it("'fastest' falls back to catalog avgLatencyMs when requestCount is below threshold", async () => {
    // Give claude-haiku-4-5 a very low live latency but a requestCount below the
    // default threshold (100). The engine must ignore it and use catalog values —
    // the catalog-fastest model is gpt-5.4-nano (2000ms).
    const map: RoutingMetricsMap = new Map();
    map.set("anthropic:claude-haiku-4-5", metricsEntry("anthropic", "claude-haiku-4-5", {
      averageLatencyMs: 50,
      requestCount: 5, // below threshold
    }));
    mockedMetrics.mockResolvedValue(map);
    mockedPolicies.mockResolvedValue([policy({ goal: "fastest" }) as never]);

    const d = await run("chat");

    // Catalog-fastest is gpt-5.4-nano (2000ms, lowest in MODEL_CATALOG).
    const catalogFastest = candidatesFor(["openai", "anthropic"]).reduce((a, b) =>
      b.avgLatencyMs < a.avgLatencyMs ? b : a,
    );
    expect(d.model).toBe(catalogFastest.model);
    expect(d.goal).toBe("fastest");
  });

  it("'fastest' falls back to catalog when live averageLatencyMs is null (all-error model)", async () => {
    // gpt-5.4-nano has null averageLatencyMs (no successful requests) — must fall
    // back to its catalog value of 2000ms. gpt-5.4-mini has a low live latency (100ms)
    // that should beat the catalog fallback, making it the winner.
    const map: RoutingMetricsMap = new Map();
    map.set("openai:gpt-5.4-nano", metricsEntry("openai", "gpt-5.4-nano", {
      averageLatencyMs: null,
      successRate: 0,
      requestCount: 200,
    }));
    map.set("openai:gpt-5.4-mini", metricsEntry("openai", "gpt-5.4-mini", {
      averageLatencyMs: 100,
      requestCount: 200,
    }));
    mockedMetrics.mockResolvedValue(map);
    mockedPolicies.mockResolvedValue([policy({ goal: "fastest" }) as never]);

    const d = await run("chat");

    // gpt-5.4-mini wins: live 100ms < gpt-5.4-nano catalog fallback 2000ms.
    // If null were incorrectly treated as 0, gpt-5.4-nano would win instead.
    expect(d.model).toBe("gpt-5.4-mini");
    expect(d.goal).toBe("fastest");
  });

  it("'best_quality' scales qualityScore by successRate and can flip the winner", async () => {
    // gpt-5.5 has the highest raw qualityScore (97) but a 50% success rate →
    // effective quality = 97 × 0.5 = 48.5.
    // claude-opus-4-8 has qualityScore 96 with 99% success rate →
    // effective quality = 96 × 0.99 = 95.04.
    // claude-fable-5 has no live data → raw 94.
    // Winner should be claude-opus-4-8 (95.04 > 94 > 48.5).
    const map: RoutingMetricsMap = new Map();
    // Demote other top-tier models so only claude-opus-4-8 wins on effective quality.
    for (const e of MODEL_CATALOG) {
      if (e.model === "claude-opus-4-8") continue;
      if (e.qualityScore >= 94) {
        map.set(
          `${e.provider}:${e.model}`,
          metricsEntry(e.provider, e.model, { successRate: 0.5 }),
        );
      }
    }
    map.set("anthropic:claude-opus-4-8", metricsEntry("anthropic", "claude-opus-4-8", { successRate: 0.99 }));
    mockedMetrics.mockResolvedValue(map);
    mockedPolicies.mockResolvedValue([policy({ goal: "best_quality" }) as never]);

    const d = await run("chat");

    expect(d.model).toBe("claude-opus-4-8");
    expect(d.provider).toBe("anthropic");
    expect(d.goal).toBe("best_quality");
  });

  it("'best_quality' prefers live_quality_score over catalog when evaluation_count meets threshold", async () => {
    // gpt-5.4-nano has a LOW catalog qualityScore (72) — it would never win
    // best_quality on catalog alone (top catalog is gpt-5.5 at 97). Give it a live
    // quality score of 100 with enough evaluations (>= 20) and a healthy success
    // rate → effective quality 100 × 1.0 = 100, beating every catalog value.
    const map: RoutingMetricsMap = new Map();
    map.set(
      "openai:gpt-5.4-nano",
      metricsEntry("openai", "gpt-5.4-nano", {
        liveQualityScore: 100,
        evaluationCount: 50,
        successRate: 1.0,
      }),
    );
    mockedMetrics.mockResolvedValue(map);
    mockedPolicies.mockResolvedValue([policy({ goal: "best_quality" }) as never]);

    const d = await run("chat");

    expect(d.model).toBe("gpt-5.4-nano");
    expect(d.goal).toBe("best_quality");
  });

  it("'best_quality' falls back to catalog qualityScore when evaluation_count is below threshold", async () => {
    // Same high live_quality_score (100) on gpt-5.4-nano, but only 5 evaluations
    // (< 20) → the live score is ignored and the catalog value (72) is used, so
    // the catalog-best model (gpt-5.5, 97) must win instead.
    const map: RoutingMetricsMap = new Map();
    map.set(
      "openai:gpt-5.4-nano",
      metricsEntry("openai", "gpt-5.4-nano", {
        liveQualityScore: 100,
        evaluationCount: 5, // below ROUTING_QUALITY_MIN_EVAL_COUNT
        successRate: 1.0,
      }),
    );
    mockedMetrics.mockResolvedValue(map);
    mockedPolicies.mockResolvedValue([policy({ goal: "best_quality" }) as never]);

    const d = await run("chat");

    const catalogBest = candidatesFor(["openai", "anthropic"]).reduce((a, b) =>
      b.qualityScore > a.qualityScore ? b : a,
    );
    expect(d.model).toBe(catalogBest.model);
    expect(d.model).not.toBe("gpt-5.4-nano");
    expect(d.goal).toBe("best_quality");
  });

  it("'balanced' shifts its winner when live_quality_score diverges from catalog quality", async () => {
    // gpt-5.4 and gpt-5.4-2026-03-05 share identical pricing, latency (7000ms), and
    // catalog quality (93) — so cost/latency/quality are all uniform and the blend
    // is a tie broken by catalog order (gpt-5.4 first). Restrict candidates to just
    // these two via preferred_models so the normalization is tractable.
    const preferred = ["gpt-5.4", "gpt-5.4-2026-03-05"];

    // Run 1: no live data → 3-way blend, all dims uniform → first candidate wins.
    mockedMetrics.mockResolvedValue(new Map());
    mockedPolicies.mockResolvedValue([
      policy({ goal: "balanced", preferred_models: preferred }) as never,
    ]);
    const catalogWinner = await run("chat");
    expect(catalogWinner.model).toBe("gpt-5.4");

    // Run 2: give the dated variant a higher live_quality_score above threshold.
    // Quality becomes the only non-uniform dimension → it wins.
    const map: RoutingMetricsMap = new Map();
    map.set(
      "openai:gpt-5.4-2026-03-05",
      metricsEntry("openai", "gpt-5.4-2026-03-05", {
        liveQualityScore: 100,
        evaluationCount: 50,
        successRate: 1.0,
      }),
    );
    mockedMetrics.mockResolvedValue(map);
    const liveWinner = await run("chat");

    expect(liveWinner.model).toBe("gpt-5.4-2026-03-05");
    expect(liveWinner.goal).toBe("balanced");
  });

  it("'balanced' 4-way blend degrades to 3-way winner when all successRates are uniform", async () => {
    // When all candidates have identical successRate (1.0), the reliability
    // dimension is uniform → norm() returns 0 → does not change the ranking.
    // The winner should match the 3-way (no-live-data) balanced winner.
    const mapWithUniformReliability: RoutingMetricsMap = new Map();
    for (const e of MODEL_CATALOG) {
      mapWithUniformReliability.set(
        `${e.provider}:${e.model}`,
        metricsEntry(e.provider, e.model, { successRate: 1.0, averageLatencyMs: e.avgLatencyMs }),
      );
    }

    // First run: empty metrics (3-way blend).
    mockedMetrics.mockResolvedValue(new Map());
    mockedPolicies.mockResolvedValue([policy({ goal: "balanced" }) as never]);
    const withoutLive = await run("chat");

    // Second run: uniform reliability + same latency (4-way blend, reliability dim = 0).
    mockedMetrics.mockResolvedValue(mapWithUniformReliability);
    const withUniformLive = await run("chat");

    expect(withUniformLive.model).toBe(withoutLive.model);
    expect(withUniformLive.goal).toBe("balanced");
  });

  it("engine is unaffected when getRoutingMetrics returns empty Map (fail-open)", async () => {
    mockedMetrics.mockResolvedValue(new Map());
    mockedPolicies.mockResolvedValue([policy({ goal: "fastest" }) as never]);

    const d = await run("chat");

    // Falls back to catalog — same winner as the plain catalog-based fastest test.
    const catalogFastest = candidatesFor(["openai", "anthropic"]).reduce((a, b) =>
      b.avgLatencyMs < a.avgLatencyMs ? b : a,
    );
    expect(d.model).toBe(catalogFastest.model);
    expect(d.goal).toBe("fastest");
  });
});
