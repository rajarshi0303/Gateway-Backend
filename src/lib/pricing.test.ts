import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPricingRow } from "../services/pricing.service";

// Replace the whole service module so its Supabase import never runs. pricing.ts
// only consumes `getModelPricing`; we control what it returns per test.
vi.mock("../services/pricing.service", () => ({
  getModelPricing: vi.fn(),
}));

import { getModelPricing } from "../services/pricing.service";
import { calculateCostUsd } from "./pricing";

const mockedGetModelPricing = vi.mocked(getModelPricing);

// Build a pricing row, defaulting the optional/nullable columns to null so each
// test only sets the rates it cares about.
function row(overrides: Partial<ModelPricingRow>): ModelPricingRow {
  return {
    model_name: "test-model",
    provider: "openai",
    mode: "chat",
    input_cost_per_token: null,
    output_cost_per_token: null,
    cache_creation_input_token_cost: null,
    cache_read_input_token_cost: null,
    output_cost_per_reasoning_token: null,
    max_input_tokens: null,
    max_output_tokens: null,
    supports_prompt_caching: false,
    supports_reasoning: false,
    ...overrides,
  };
}

beforeEach(() => {
  mockedGetModelPricing.mockReset();
});

describe("calculateCostUsd", () => {
  it("returns null when no pricing row exists", async () => {
    mockedGetModelPricing.mockResolvedValue(null);
    const cost = await calculateCostUsd({
      provider: "openai",
      model: "unknown",
      inputTokens: 100,
      outputTokens: 100,
    });
    expect(cost).toBeNull();
  });

  it("bills OpenAI cached tokens as a subset of input at the cache-read rate", async () => {
    // per-1K: input 0.002, output 0.008, cache-read 0.001
    mockedGetModelPricing.mockResolvedValue(
      row({
        provider: "openai",
        input_cost_per_token: 0.000002,
        output_cost_per_token: 0.000008,
        cache_read_input_token_cost: 0.000001,
      }),
    );

    const cost = await calculateCostUsd({
      provider: "openai",
      model: "gpt-test",
      inputTokens: 1000,
      cachedInputTokens: 400, // subset of the 1000 input tokens
      outputTokens: 500,
    });

    // uncached 600 @0.002 + cached 400 @0.001 + output 500 @0.008 (per-1K)
    // = 0.0012 + 0.0004 + 0.004 = 0.0056
    expect(cost).toBeCloseTo(0.0056, 9);
  });

  it("does not bill OpenAI cache-creation buckets (writes are free)", async () => {
    mockedGetModelPricing.mockResolvedValue(
      row({ provider: "openai", input_cost_per_token: 0.000002, output_cost_per_token: 0.000008 }),
    );
    const cost = await calculateCostUsd({
      provider: "openai",
      model: "gpt-test",
      inputTokens: 1000,
      outputTokens: 0,
      // These belong to the Anthropic path and must be ignored for OpenAI.
      cacheCreation5mInputTokens: 5000,
      cacheCreation1hInputTokens: 5000,
    });
    expect(cost).toBeCloseTo(0.002, 9); // 1000 input @0.002/1K only
  });

  it("bills Anthropic cache-read subset + separate 5m/1h write buckets with default multipliers", async () => {
    // per-1K: input 0.003, output 0.015. cache columns null → defaults:
    //   cache-read = 10% input = 0.0003, 5m write = 1.25x = 0.00375, 1h write = 2x = 0.006
    mockedGetModelPricing.mockResolvedValue(
      row({
        provider: "anthropic",
        input_cost_per_token: 0.000003,
        output_cost_per_token: 0.000015,
      }),
    );

    const cost = await calculateCostUsd({
      provider: "anthropic",
      model: "claude-test",
      inputTokens: 2000, // includes the 500 cached (subset)
      cachedInputTokens: 500,
      outputTokens: 1000,
      cacheCreation5mInputTokens: 300,
      cacheCreation1hInputTokens: 100,
    });

    // uncached 1500 @0.003 + cached 500 @0.0003 + 5m 300 @0.00375
    //   + 1h 100 @0.006 + output 1000 @0.015 (per-1K)
    // = 0.0045 + 0.00015 + 0.001125 + 0.0006 + 0.015 = 0.021375
    expect(cost).toBeCloseTo(0.021375, 9);
  });

  it("prefers the DB cache-creation 5m rate over the default multiplier", async () => {
    // DB 5m write rate per-1K = 0.004; default would be 1.25x input = 0.00375.
    mockedGetModelPricing.mockResolvedValue(
      row({
        provider: "anthropic",
        input_cost_per_token: 0.000003,
        cache_creation_input_token_cost: 0.000004,
      }),
    );
    const cost = await calculateCostUsd({
      provider: "anthropic",
      model: "claude-test",
      inputTokens: 0,
      outputTokens: 0,
      cacheCreation5mInputTokens: 1000,
    });
    expect(cost).toBeCloseTo(0.004, 9); // DB rate, not 0.00375
  });

  it("prefers the DB cache-read rate over the Anthropic default", async () => {
    // DB cache-read per-1K = 0.0005; default would be 10% input = 0.0003.
    mockedGetModelPricing.mockResolvedValue(
      row({
        provider: "anthropic",
        input_cost_per_token: 0.000003,
        cache_read_input_token_cost: 0.0000005,
      }),
    );
    const cost = await calculateCostUsd({
      provider: "anthropic",
      model: "claude-test",
      inputTokens: 1000,
      cachedInputTokens: 1000, // entirely cached
      outputTokens: 0,
    });
    expect(cost).toBeCloseTo(0.0005, 9); // DB rate, not 0.0003
  });

  it("rounds the result to 6 decimal places", async () => {
    // output-only so the math is a single term: 1000 @0.12345678/1K = 0.12345678
    mockedGetModelPricing.mockResolvedValue(
      row({ provider: "openai", output_cost_per_token: 0.00012345678 }),
    );
    const cost = await calculateCostUsd({
      provider: "openai",
      model: "gpt-test",
      inputTokens: 0,
      outputTokens: 1000,
    });
    expect(cost).toBe(0.123457); // 0.12345678 rounded to 6 dp
  });
});
