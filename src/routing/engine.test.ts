import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// resolveRoute resolves `model: "auto"` to a concrete provider + model.
// Seams: the org's configured providers, the org's routing rules, and the
// pricing cache that backs the catalog's cost score. The catalog + token
// estimator stay REAL so the ranking logic is exercised end to end.

vi.mock("../services/org-settings.service", () => ({
  getConfiguredProviders: vi.fn(),
}));
vi.mock("../services/routing-rules.service", () => ({
  getActiveRoutingRules: vi.fn(),
}));
vi.mock("../services/pricing.service", () => ({
  getModelPricingSync: vi.fn(),
}));

import { resolveRoute } from "./engine";
import { MODEL_CATALOG, type CatalogEntry } from "./catalog";
import { getConfiguredProviders } from "../services/org-settings.service";
import { getActiveRoutingRules } from "../services/routing-rules.service";
import { getModelPricingSync } from "../services/pricing.service";
import type { ProviderId } from "../providers/types";

const mockedProviders = vi.mocked(getConfiguredProviders);
const mockedRules = vi.mocked(getActiveRoutingRules);
const mockedPricing = vi.mocked(getModelPricingSync);

// Distinct (input,output) per-token cost for every catalog model, so the cost
// score (input+output)*1000 is unique and the cheapest/balanced winners are
// deterministic. Tuned so gpt-5.4-nano is the global cheapest and
// claude-haiku-4-5 the cheapest Anthropic model.
const COST: Record<string, [number, number]> = {
  "gpt-5.5": [5e-6, 15e-6],
  "gpt-5.4": [3e-6, 9e-6],
  "gpt-5.4-mini": [0.6e-6, 1.8e-6],
  "gpt-5.4-nano": [0.15e-6, 0.45e-6], // cheapest overall
  "gpt-4o": [2.5e-6, 10e-6],
  "gpt-4o-mini": [0.15e-6, 0.6e-6],
  o3: [10e-6, 40e-6],
  "o4-mini": [1.1e-6, 4.4e-6],
  "claude-opus-4-8": [15e-6, 75e-6],
  "claude-sonnet-4-6": [3e-6, 15e-6],
  "claude-haiku-4-5": [0.8e-6, 4e-6], // cheapest Anthropic
  "claude-fable-5": [5e-6, 25e-6],
};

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

beforeEach(() => {
  mockedRules.mockResolvedValue([]);
  mockedProviders.mockResolvedValue(["openai", "anthropic"]);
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

const run = (routing: Record<string, unknown> = {}, messages: unknown = []) =>
  resolveRoute({ orgId: "org_1", routing, messages, log: silentLog });

// ---- Goal-based routing (no rules) ----------------------------------------

describe("resolveRoute — goal routing", () => {
  it("'cheapest' picks the lowest cost-score candidate", async () => {
    const expected = candidatesFor(["openai", "anthropic"]).reduce((a, b) =>
      costScore(b.model) < costScore(a.model) ? b : a,
    );
    const d = await run({ goal: "cheapest" });
    expect(d.model).toBe(expected.model);
    expect(d.provider).toBe(expected.provider);
    expect(d.goal).toBe("cheapest");
  });

  it("'fastest' picks the lowest-latency candidate", async () => {
    const expected = candidatesFor(["openai", "anthropic"]).reduce((a, b) =>
      b.avgLatencyMs < a.avgLatencyMs ? b : a,
    );
    const d = await run({ goal: "fastest" });
    expect(d.model).toBe(expected.model);
    expect(d.goal).toBe("fastest");
  });

  it("'best_quality' picks the highest quality-score candidate", async () => {
    const expected = candidatesFor(["openai", "anthropic"]).reduce((a, b) =>
      b.qualityScore > a.qualityScore ? b : a,
    );
    const d = await run({ goal: "best_quality" });
    expect(d.model).toBe(expected.model);
    expect(d.goal).toBe("best_quality");
  });

  it("an unknown/absent goal falls back to the balanced system default", async () => {
    const d = await run({ goal: "nonsense" });
    expect(d.goal).toBe("balanced");
    expect(d.reason).toContain("system default");
  });

  it("an explicit 'balanced' goal is NOT flagged as the system default", async () => {
    const d = await run({ goal: "balanced" });
    expect(d.goal).toBe("balanced");
    expect(d.reason).not.toContain("system default");
  });
});

// ---- Candidate set scoping -------------------------------------------------

describe("resolveRoute — candidate scoping", () => {
  it("only resolves to providers the org has a key for", async () => {
    mockedProviders.mockResolvedValue(["anthropic"]);
    const d = await run({ goal: "cheapest" });
    expect(d.provider).toBe("anthropic");
    // Cheapest Anthropic model, not the globally-cheapest OpenAI one.
    const expected = candidatesFor(["anthropic"]).reduce((a, b) =>
      costScore(b.model) < costScore(a.model) ? b : a,
    );
    expect(d.model).toBe(expected.model);
  });

  it("falls back to the full catalog when the org has no configured providers", async () => {
    mockedProviders.mockResolvedValue([]);
    const expected = candidatesFor([]).reduce((a, b) =>
      b.qualityScore > a.qualityScore ? b : a,
    );
    const d = await run({ goal: "best_quality" });
    expect(d.model).toBe(expected.model);
  });

  it("'cheapest' falls back to best_quality when no candidate is priced", async () => {
    mockedPricing.mockReturnValue(null); // nothing priced
    const expected = candidatesFor(["openai", "anthropic"]).reduce((a, b) =>
      b.qualityScore > a.qualityScore ? b : a,
    );
    const d = await run({ goal: "cheapest" });
    expect(d.model).toBe(expected.model);
    expect(d.goal).toBe("best_quality");
  });
});

// ---- Org routing rules (win over goals) ------------------------------------

describe("resolveRoute — org routing rules", () => {
  const rule = (over: Record<string, unknown> = {}) => ({
    id: "r1",
    enabled: true,
    condition: { field: "task", operator: "eq", value: "code" },
    action: { model: "claude-sonnet-4-6", provider: "anthropic" },
    created_at: "",
    updated_at: "",
    ...over,
  });

  it("a matching task rule wins over the routing goal", async () => {
    mockedRules.mockResolvedValue([rule() as never]);
    const d = await run({ goal: "cheapest", task: "code" });
    expect(d.provider).toBe("anthropic");
    expect(d.model).toBe("claude-sonnet-4-6");
    expect(d.goal).toBe("rule");
    expect(d.reason).toContain("matched rule: task eq code");
  });

  it("does not fire a task rule when the request supplies no task", async () => {
    mockedRules.mockResolvedValue([rule() as never]);
    const d = await run({ goal: "fastest" }); // no task → rule skipped
    expect(d.goal).toBe("fastest");
  });

  it("skips a rule whose action model is not in the catalog (degrades to goal)", async () => {
    mockedRules.mockResolvedValue([
      rule({ action: { model: "ghost-model", provider: "openai" } }) as never,
    ]);
    const d = await run({ goal: "fastest", task: "code" });
    expect(d.goal).toBe("fastest"); // bad rule ignored
  });

  it("skips a rule resolving to a provider the org has not configured", async () => {
    mockedProviders.mockResolvedValue(["openai"]); // no anthropic key
    mockedRules.mockResolvedValue([rule() as never]); // routes to anthropic
    const d = await run({ goal: "fastest", task: "code" });
    expect(d.provider).toBe("openai");
    expect(d.goal).toBe("fastest");
  });

  it("evaluates a prompt_tokens rule against the estimated prompt size", async () => {
    // ~4 chars/token → a 400-char message ≈ 100 tokens, which is > 50.
    const big = "x".repeat(400);
    mockedRules.mockResolvedValue([
      rule({
        condition: { field: "prompt_tokens", operator: "gt", value: 50 },
        action: { model: "claude-haiku-4-5", provider: "anthropic" },
      }) as never,
    ]);
    const d = await run({ goal: "cheapest" }, [{ role: "user", content: big }]);
    expect(d.model).toBe("claude-haiku-4-5");
    expect(d.goal).toBe("rule");
  });

  it("does not match a prompt_tokens rule when the estimate is under the threshold", async () => {
    mockedRules.mockResolvedValue([
      rule({
        condition: { field: "prompt_tokens", operator: "gt", value: 100000 },
        action: { model: "claude-haiku-4-5", provider: "anthropic" },
      }) as never,
    ]);
    const d = await run({ goal: "fastest" }, [{ role: "user", content: "hi" }]);
    expect(d.goal).toBe("fastest");
  });
});
