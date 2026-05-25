// Per-1K-token USD prices. Keep in sync with OpenAI's published pricing.
// Source: https://developers.openai.com/api/docs/pricing (gpt-5.x rates
// verified directly from this page) and https://openai.com/api/pricing
// (gpt-4.x / o-series rates last verified 2026-05-25 via third-party
// aggregator since the official page didn't render those SKUs).
//
// `cached` is the rate for prompt-cache hits (prompt_tokens_details.cached_tokens).
// If omitted, defaults to 50% of `input` — OpenAI's standard cache discount.
// Legacy models (gpt-4, gpt-4-turbo, gpt-3.5-turbo, chatgpt-4o-latest) predate
// prompt caching, so their cached_tokens will always be 0 — the default rate
// is unused for those entries.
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

  // --- o-series reasoning models ---
  "o1":             { input: 0.015,    output: 0.06,   cached: 0.0075 },
  "o1-mini":        { input: 0.00055,  output: 0.0022 },
  "o1-pro":         { input: 0.15,     output: 0.6,    cached: 0.075 },
  "o3":             { input: 0.002,    output: 0.008,  cached: 0.0005 },
  "o3-mini":        { input: 0.0011,   output: 0.0044, cached: 0.00055 },
  "o3-pro":         { input: 0.02,     output: 0.08 },
  "o4-mini":        { input: 0.0011,   output: 0.0044, cached: 0.000275 },
};

// One-shot warn-set so an unknown model logs once, not per request.
const warnedMissingPrice = new Set<string>();

export function calculateCostUsd(params: {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}): number | null {
  if (params.provider !== "openai") return null;
  const price = OPENAI_PRICES_PER_1K[params.model];
  if (!price) {
    if (!warnedMissingPrice.has(params.model)) {
      warnedMissingPrice.add(params.model);
      console.warn(
        `[pricing] No price entry for openai model "${params.model}" — ` +
          `cost_usd will be NULL until the table is updated.`,
      );
    }
    return null;
  }

  // Cached tokens are a subset of inputTokens. Bill them at the cached rate
  // and the remainder at the standard input rate. Clamp to inputTokens to
  // guard against a misreporting upstream.
  const cachedRate = price.cached ?? price.input * 0.5;
  const cached = Math.min(params.cachedInputTokens ?? 0, params.inputTokens);
  const uncachedInput = params.inputTokens - cached;

  // Reasoning tokens are already counted inside outputTokens by OpenAI and
  // billed at the standard output rate, so no separate term is needed.
  const cost =
    (uncachedInput / 1000) * price.input +
    (cached / 1000) * cachedRate +
    (params.outputTokens / 1000) * price.output;

  // Round to 6 decimal places to fit numeric(12, 6).
  return Math.round(cost * 1_000_000) / 1_000_000;
}
