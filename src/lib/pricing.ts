import { getModelPricing } from "../services/pricing.service";
import type { ModelPricingRow } from "../services/pricing.service";

export interface CostParams {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  // Anthropic cache *writes*, split by TTL (5m billed at 1.25x input, 1h at 2x).
  // Separate from inputTokens; 0/undefined for OpenAI (cache writes are free).
  cacheCreation5mInputTokens?: number;
  cacheCreation1hInputTokens?: number;
}

// LiteLLM stores per-token rates; arithmetic here uses per-1K convention.
// Multiply each DB rate by 1000 before passing to these helpers.
interface Rates {
  inputPer1K: number;
  outputPer1K: number;
  cachedPer1K: number;            // cache-read rate
  cacheWritePer1K: number;        // cache-write (Anthropic 5m TTL)
  cacheWrite1hPer1K: number;      // cache-write (Anthropic 1h TTL)
}

// OpenAI billing semantics: prompt_tokens_details.cached_tokens is a SUBSET of
// prompt_tokens. Subtract to get the uncached portion and bill each at its
// respective rate. Reasoning tokens are already inside outputTokens.
function openaiCost(rates: Rates, params: CostParams): number {
  const cached = Math.min(params.cachedInputTokens ?? 0, params.inputTokens);
  const uncachedInput = params.inputTokens - cached;
  return (
    (uncachedInput / 1000) * rates.inputPer1K +
    (cached / 1000) * rates.cachedPer1K +
    (params.outputTokens / 1000) * rates.outputPer1K
  );
}

// Anthropic billing semantics (post-normalization): the adapter folds
// cache_read_input_tokens INTO inputTokens, so cachedInputTokens is a subset
// (same shape as OpenAI). Subtract the cached portion, bill it at the
// cache-read rate, and bill the remainder at the standard input rate.
//
// cache_creation (cache *write*) tokens are billed SEPARATELY by Anthropic at a
// premium over the base input rate — 1.25x for the 5-minute TTL, 2x for the
// 1-hour TTL — and are NOT part of inputTokens. The write rates come from
// `rates` (toRates prefers the synced DB column for the 5m rate, falling back to
// the documented multipliers below); we don't re-derive them here.
//
// NOTE: reasoning tokens are intentionally NOT billed separately. Per OpenAI and
// Anthropic, reasoning/thinking tokens are charged at the output rate AND are
// already counted inside outputTokens — so output_cost_per_reasoning_token is
// stored for reference only. Adding a separate reasoning term here would
// double-charge them.
const CACHE_WRITE_5M_MULTIPLIER = 1.25;
const CACHE_WRITE_1H_MULTIPLIER = 2;
function anthropicCost(rates: Rates, params: CostParams): number {
  const cached = Math.min(params.cachedInputTokens ?? 0, params.inputTokens);
  const uncachedInput = params.inputTokens - cached;
  const cw5m = params.cacheCreation5mInputTokens ?? 0;
  const cw1h = params.cacheCreation1hInputTokens ?? 0;
  return (
    (uncachedInput / 1000) * rates.inputPer1K +
    (cached / 1000) * rates.cachedPer1K +
    (cw5m / 1000) * rates.cacheWritePer1K +
    (cw1h / 1000) * rates.cacheWrite1hPer1K +
    (params.outputTokens / 1000) * rates.outputPer1K
  );
}

function toRates(row: ModelPricingRow, provider: string): Rates {
  const inputPer1K = (row.input_cost_per_token ?? 0) * 1000;
  const outputPer1K = (row.output_cost_per_token ?? 0) * 1000;

  let cachedPer1K: number;
  if (row.cache_read_input_token_cost !== null) {
    cachedPer1K = row.cache_read_input_token_cost * 1000;
  } else if (provider === "anthropic") {
    cachedPer1K = inputPer1K * 0.1;   // Anthropic default: 10% of input
  } else {
    cachedPer1K = inputPer1K * 0.5;   // OpenAI default: 50% of input
  }

  // For the 5m TTL write rate: prefer the DB field when present.
  // cache_creation_input_token_cost from LiteLLM is the 5m rate.
  const cacheWritePer1K =
    row.cache_creation_input_token_cost !== null
      ? row.cache_creation_input_token_cost * 1000
      : inputPer1K * CACHE_WRITE_5M_MULTIPLIER;

  const cacheWrite1hPer1K = inputPer1K * CACHE_WRITE_1H_MULTIPLIER;

  return { inputPer1K, outputPer1K, cachedPer1K, cacheWritePer1K, cacheWrite1hPer1K };
}

export async function calculateCostUsd(params: CostParams): Promise<number | null> {
  const row = await getModelPricing(params.model);

  if (!row) {
    // getModelPricing already logs; nothing more to do here.
    return null;
  }

  const rates = toRates(row, params.provider);

  let cost: number;
  if (params.provider === "anthropic") {
    cost = anthropicCost(rates, params);
  } else {
    // openai and any future provider that follows OpenAI billing semantics.
    cost = openaiCost(rates, params);
  }

  // Round to 6 decimal places to fit numeric(12, 6) in request_logs.
  return Math.round(cost * 1_000_000) / 1_000_000;
}
