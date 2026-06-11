// Per-1K-token USD prices. Keep in sync with each provider's published pricing.
//
// OpenAI source: https://developers.openai.com/api/docs/pricing (gpt-5.x rates
// verified directly) and https://openai.com/api/pricing (gpt-4.x / o-series
// rates last verified 2026-05-25 via third-party aggregator).
//
// Anthropic source: https://www.anthropic.com/pricing — values below reflect
// training data as of 2026-01 and SHOULD be re-verified against the live page
// before relying on cost_usd for billing. Anthropic publishes per-1M tokens;
// values here are divided by 1000 to match the per-1K convention.
//
// `cached` is the rate for prompt-cache hits. By the NormalizedUsage contract,
// cachedInputTokens is always a SUBSET of inputTokens regardless of provider:
//   - OpenAI reports it that way natively (prompt_tokens_details.cached_tokens
//     ⊆ prompt_tokens). Default cached rate is 50% of input.
//   - Anthropic reports cache_read_input_tokens separately, but the adapter
//     (toNormalizedUsage) folds it into inputTokens so the same subset rule
//     holds. Default cached rate is 10% of input — Anthropic's published
//     cache-read discount.
// Both cost formulas therefore subtract the cached subset and bill it at the
// cached rate. Legacy models that predate prompt caching ignore the cached rate.
interface ModelPrice {
  input: number;
  output: number;
  cached?: number;
}

const OPENAI_PRICES_PER_1K: Record<string, ModelPrice> = {
  // --- GPT-5 series ---
  "gpt-5.5":        { input: 0.005,    output: 0.03,    cached: 0.0005 },
  "gpt-5.5-pro":    { input: 0.03,     output: 0.18 },
  "gpt-5.4":        { input: 0.0025,   output: 0.015,   cached: 0.00025 },
  "gpt-5.4-mini":   { input: 0.00075,  output: 0.0045,  cached: 0.000075 },
  "gpt-5.4-nano":   { input: 0.0002,   output: 0.00125, cached: 0.00002 },
  "gpt-5.4-pro":    { input: 0.03,     output: 0.18 },

  // --- GPT-4.1 series ---
  "gpt-4.1":        { input: 0.002,    output: 0.008,   cached: 0.0005 },
  "gpt-4.1-mini":   { input: 0.0002,   output: 0.0008,  cached: 0.0001 },
  "gpt-4.1-nano":   { input: 0.00005,  output: 0.0002,  cached: 0.000025 },

  // --- GPT-4o series ---
  "gpt-4o":                 { input: 0.0025,   output: 0.01,   cached: 0.00125 },
  "gpt-4o-2024-08-06":      { input: 0.0025,   output: 0.01,   cached: 0.00125 },
  "gpt-4o-2024-11-20":      { input: 0.0025,   output: 0.01,   cached: 0.00125 },
  "gpt-4o-mini":            { input: 0.00015,  output: 0.0006, cached: 0.000075 },
  "gpt-4o-mini-2024-07-18": { input: 0.00015,  output: 0.0006, cached: 0.000075 },
  "chatgpt-4o-latest":      { input: 0.005,    output: 0.015 },

  // --- Legacy GPT-4 / GPT-3.5 (no prompt caching) ---
  "gpt-4-turbo":    { input: 0.01,     output: 0.03 },
  "gpt-4":          { input: 0.03,     output: 0.06 },
  "gpt-3.5-turbo":  { input: 0.0005,   output: 0.001 },

  // --- GPT-4o date-versioned aliases ---
  "gpt-4o-2024-05-13":       { input: 0.005,    output: 0.015 }, // first GA price (no caching at launch)

  // --- GPT-4.1 date-versioned aliases ---
  "gpt-4.1-2025-04-14":      { input: 0.002,    output: 0.008,   cached: 0.0005 },
  "gpt-4.1-mini-2025-04-14": { input: 0.0002,   output: 0.0008,  cached: 0.0001 },
  "gpt-4.1-nano-2025-04-14": { input: 0.00005,  output: 0.0002,  cached: 0.000025 },

  // --- o-series reasoning models ---
  "o1":                  { input: 0.015,    output: 0.06,   cached: 0.0075 },
  "o1-2024-12-17":       { input: 0.015,    output: 0.06,   cached: 0.0075 },
  "o1-mini":             { input: 0.00055,  output: 0.0022, cached: 0.000275 }, // explicit cached rate
  "o1-mini-2024-09-12":  { input: 0.00055,  output: 0.0022, cached: 0.000275 },
  "o1-pro":              { input: 0.15,     output: 0.6,    cached: 0.075 },
  "o3":                  { input: 0.002,    output: 0.008,  cached: 0.0005 },
  "o3-2025-04-16":       { input: 0.002,    output: 0.008,  cached: 0.0005 },
  "o3-mini":             { input: 0.0011,   output: 0.0044, cached: 0.00055 },
  "o3-pro":              { input: 0.02,     output: 0.08 },
  "o4-mini":             { input: 0.0011,   output: 0.0044, cached: 0.000275 },
  "o4-mini-2025-04-16":  { input: 0.0011,   output: 0.0044, cached: 0.000275 },
};

const ANTHROPIC_PRICES_PER_1K: Record<string, ModelPrice> = {
  // --- Claude 4 family ---
  "claude-opus-4-7":            { input: 0.015,   output: 0.075,   cached: 0.0015 },
  "claude-opus-4-6":            { input: 0.015,   output: 0.075,   cached: 0.0015 },
  "claude-opus-4-5":            { input: 0.015,   output: 0.075,   cached: 0.0015 },
  "claude-sonnet-4-6":          { input: 0.003,   output: 0.015,   cached: 0.0003 },
  "claude-sonnet-4-5":          { input: 0.003,   output: 0.015,   cached: 0.0003 },
  "claude-haiku-4-5":           { input: 0.001,   output: 0.005,   cached: 0.0001 },
  "claude-haiku-4-5-20251001":  { input: 0.001,   output: 0.005,   cached: 0.0001 },

  // --- Claude 3.7 / 3.5 family ---
  "claude-3-7-sonnet-latest":    { input: 0.003,   output: 0.015,   cached: 0.0003 },
  "claude-3-7-sonnet-20250219":  { input: 0.003,   output: 0.015,   cached: 0.0003 },
  "claude-3-5-sonnet-latest":    { input: 0.003,   output: 0.015,   cached: 0.0003 },
  "claude-3-5-sonnet-20241022": { input: 0.003,   output: 0.015,   cached: 0.0003 },
  "claude-3-5-sonnet-20240620": { input: 0.003,   output: 0.015,   cached: 0.0003 },
  "claude-3-5-haiku-latest":    { input: 0.0008,  output: 0.004,   cached: 0.00008 },
  "claude-3-5-haiku-20241022":  { input: 0.0008,  output: 0.004,   cached: 0.00008 },

  // --- Claude 3 family ---
  "claude-3-opus-latest":       { input: 0.015,   output: 0.075,   cached: 0.0015 },
  "claude-3-opus-20240229":     { input: 0.015,   output: 0.075,   cached: 0.0015 },
  "claude-3-sonnet-20240229":   { input: 0.003,   output: 0.015,   cached: 0.0003 },
  "claude-3-haiku-20240307":    { input: 0.00025, output: 0.00125, cached: 0.00003 },
};

// One-shot warn-set so an unknown model logs once, not per request.
const warnedMissingPrice = new Set<string>();

export interface CostParams {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}

// OpenAI billing semantics: prompt_tokens_details.cached_tokens is a SUBSET of
// prompt_tokens. Subtract to get the uncached portion and bill each at its
// respective rate. Reasoning tokens are already inside outputTokens.
function openaiCost(price: ModelPrice, params: CostParams): number {
  const cachedRate = price.cached ?? price.input * 0.5;
  const cached = Math.min(params.cachedInputTokens ?? 0, params.inputTokens);
  const uncachedInput = params.inputTokens - cached;
  return (
    (uncachedInput / 1000) * price.input +
    (cached / 1000) * cachedRate +
    (params.outputTokens / 1000) * price.output
  );
}

// Anthropic billing semantics (post-normalization): the adapter folds
// cache_read_input_tokens INTO inputTokens, so cachedInputTokens is a subset
// (same shape as OpenAI). Subtract the cached portion, bill it at the
// cache-read rate, and bill the remainder at the standard input rate.
// cache_creation tokens are not tracked here, so cache-warm requests undercount
// by the write premium (1.25x for 5m TTL, 2x for 1h) — acceptable for v1.
function anthropicCost(price: ModelPrice, params: CostParams): number {
  const cacheReadRate = price.cached ?? price.input * 0.1;
  const cached = Math.min(params.cachedInputTokens ?? 0, params.inputTokens);
  const uncachedInput = params.inputTokens - cached;
  return (
    (uncachedInput / 1000) * price.input +
    (cached / 1000) * cacheReadRate +
    (params.outputTokens / 1000) * price.output
  );
}

export function calculateCostUsd(params: CostParams): number | null {
  let table: Record<string, ModelPrice>;
  let formula: (price: ModelPrice, params: CostParams) => number;

  if (params.provider === "openai") {
    table = OPENAI_PRICES_PER_1K;
    formula = openaiCost;
  } else if (params.provider === "anthropic") {
    table = ANTHROPIC_PRICES_PER_1K;
    formula = anthropicCost;
  } else {
    return null;
  }

  const price = table[params.model];
  if (!price) {
    const warnKey = `${params.provider}:${params.model}`;
    if (!warnedMissingPrice.has(warnKey)) {
      warnedMissingPrice.add(warnKey);
      console.warn(
        `[pricing] No price entry for ${params.provider} model "${params.model}" — ` +
          `cost_usd will be NULL until the table is updated.`,
      );
    }
    return null;
  }

  // Round to 6 decimal places to fit numeric(12, 6).
  return Math.round(formula(price, params) * 1_000_000) / 1_000_000;
}
