// Per-1K-token USD prices. Keep in sync with OpenAI's published pricing.
// Source: https://openai.com/api/pricing
const OPENAI_PRICES_PER_1K: Record<string, { input: number; output: number }> = {
  "gpt-4o": { input: 0.0025, output: 0.01 },
  "gpt-4o-2024-08-06": { input: 0.0025, output: 0.01 },
  "gpt-4o-2024-11-20": { input: 0.0025, output: 0.01 },
  "gpt-4o-mini": { input: 0.00015, output: 0.0006 },
  "gpt-4o-mini-2024-07-18": { input: 0.00015, output: 0.0006 },
};

export function calculateCostUsd(params: {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}): number | null {
  if (params.provider !== "openai") return null;
  const price = OPENAI_PRICES_PER_1K[params.model];
  if (!price) return null;
  const cost = (params.inputTokens / 1000) * price.input + (params.outputTokens / 1000) * price.output;
  // Round to 6 decimal places to fit numeric(12, 6).
  return Math.round(cost * 1_000_000) / 1_000_000;
}
