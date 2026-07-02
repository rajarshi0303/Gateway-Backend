import { beforeEach, describe, expect, it, vi } from "vitest";

// Behavior tests for the What-If cost simulation. The cost arithmetic runs for
// REAL (calculateCostUsd is exercised end-to-end); the only mocked seams are the
// Supabase client (the whatif_* RPCs) and the pricing lookup that feeds rates in.

vi.mock("../config/supabase", () => ({
  supabase: { rpc: vi.fn() },
}));

vi.mock("./pricing.service", () => ({
  getModelPricing: vi.fn(),
}));

import { computeWhatIf, getWhatIfFacets, isWhatIfError } from "./whatif.service";
import { supabase } from "../config/supabase";
import { getModelPricing } from "./pricing.service";

const mockedRpc = vi.mocked(supabase.rpc);
const mockedGetPricing = vi.mocked(getModelPricing);

// A cheap OpenAI target: $0.40 / 1M input, $1.60 / 1M output. cache_read null →
// pricing.ts applies the OpenAI 50%-of-input default for cached tokens.
const TARGET_PRICING = {
  model_name: "gpt-4.1-mini",
  provider: "openai",
  mode: "chat",
  input_cost_per_token: 0.0000004,
  output_cost_per_token: 0.0000016,
  cache_creation_input_token_cost: null,
  cache_read_input_token_cost: null,
  output_cost_per_reasoning_token: null,
  max_input_tokens: null,
  max_output_tokens: null,
  supports_prompt_caching: false,
  supports_reasoning: false,
} as const;

const PARAMS = {
  orgId: "org_1",
  feature: "chat",
  currentModel: "gpt-5",
  targetModel: "gpt-4.1-mini",
  from: new Date("2026-07-01T00:00:00Z"),
  to: new Date("2026-07-03T00:00:00Z"),
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("computeWhatIf", () => {
  it("prices the aggregated token sums against the target model and returns savings", async () => {
    mockedGetPricing.mockResolvedValue({ ...TARGET_PRICING });
    mockedRpc.mockResolvedValue({
      data: {
        baseline_cost_usd: 3.75,
        request_count: 120,
        input_tokens: 1_000_000,
        cached_input_tokens: 0,
        output_tokens: 500_000,
        cache_creation_input_tokens: 0,
      },
      error: null,
    } as any);

    const result = await computeWhatIf(PARAMS);
    expect(isWhatIfError(result)).toBe(false);
    if (isWhatIfError(result)) return;

    // counterfactual = (1,000,000/1000)*0.0004 + (500,000/1000)*0.0016 = 0.4 + 0.8 = 1.20
    expect(result.counterfactual).toBe(1.2);
    expect(result.baseline).toBe(3.75);
    expect(result.savings).toBe(2.55);
    expect(result.requestCount).toBe(120);
    expect(result.currentModel).toBe("gpt-5");
    expect(result.targetModel).toBe("gpt-4.1-mini");

    // Slice was aggregated for the authenticated org, feature, and current model.
    expect(mockedRpc).toHaveBeenCalledWith("whatif_token_sums", {
      p_org_id: "org_1",
      p_feature: "chat",
      p_model: "gpt-5",
      p_from: PARAMS.from.toISOString(),
      p_to: PARAMS.to.toISOString(),
    });
  });

  it("reports a signed negative saving when the target is more expensive (extra cost)", async () => {
    mockedGetPricing.mockResolvedValue({ ...TARGET_PRICING });
    mockedRpc.mockResolvedValue({
      data: {
        baseline_cost_usd: 0.5,
        request_count: 10,
        input_tokens: 1_000_000,
        cached_input_tokens: 0,
        output_tokens: 500_000,
        cache_creation_input_tokens: 0,
      },
      error: null,
    } as any);

    const result = await computeWhatIf(PARAMS);
    if (isWhatIfError(result)) throw new Error("unexpected error result");
    // counterfactual 1.2 > baseline 0.5 → negative savings, not hidden.
    expect(result.savings).toBe(-0.7);
  });

  it("returns unpriced_target and never aggregates when the target has no pricing", async () => {
    mockedGetPricing.mockResolvedValue(null);

    const result = await computeWhatIf(PARAMS);
    expect(result).toEqual({ error: "unpriced_target" });
    expect(mockedRpc).not.toHaveBeenCalled();
  });

  it("treats an empty slice as a $0 result", async () => {
    mockedGetPricing.mockResolvedValue({ ...TARGET_PRICING });
    mockedRpc.mockResolvedValue({
      data: {
        baseline_cost_usd: 0,
        request_count: 0,
        input_tokens: 0,
        cached_input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      error: null,
    } as any);

    const result = await computeWhatIf(PARAMS);
    if (isWhatIfError(result)) throw new Error("unexpected error result");
    expect(result).toMatchObject({ baseline: 0, counterfactual: 0, savings: 0, requestCount: 0 });
  });

  it("fails safe to a $0 result when the aggregation RPC errors", async () => {
    mockedGetPricing.mockResolvedValue({ ...TARGET_PRICING });
    mockedRpc.mockResolvedValue({ data: null, error: { message: "db down" } } as any);

    const result = await computeWhatIf(PARAMS);
    if (isWhatIfError(result)) throw new Error("unexpected error result");
    expect(result).toMatchObject({ baseline: 0, counterfactual: 0, savings: 0, requestCount: 0 });
  });
});

describe("getWhatIfFacets", () => {
  it("maps the RPC rows to feature/models pairs", async () => {
    mockedRpc.mockResolvedValue({
      data: [
        { feature: "chat", models: ["gpt-5", "claude-sonnet-4"] },
        { feature: "summarize", models: ["gpt-4.1-mini"] },
      ],
      error: null,
    } as any);

    const facets = await getWhatIfFacets("org_1", PARAMS.from, PARAMS.to);
    expect(facets).toEqual([
      { feature: "chat", models: ["gpt-5", "claude-sonnet-4"] },
      { feature: "summarize", models: ["gpt-4.1-mini"] },
    ]);
  });

  it("fails open to an empty list on RPC error", async () => {
    mockedRpc.mockResolvedValue({ data: null, error: { message: "db down" } } as any);
    const facets = await getWhatIfFacets("org_1", PARAMS.from, PARAMS.to);
    expect(facets).toEqual([]);
  });
});
