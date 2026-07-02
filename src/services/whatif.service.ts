// What-If Cost Calculator service — read-only cost simulation for the Cost
// Governance dashboard.
//
// Answers: "if all <feature> traffic that ran on <currentModel> had instead run
// on <targetModel>, how much would we have spent?" It re-prices a historical
// slice of request_logs against a different model WITHOUT touching the request
// path and WITHOUT duplicating any cost math.
//
// How it stays cheap and correct:
//   - Aggregation happens in Postgres (whatif_token_sums RPC, migration 035),
//     returning the slice's baseline spend + token SUMS — never raw rows.
//   - Per-request cost is LINEAR in token counts, so pricing the summed tokens
//     once equals summing the per-row costs. We therefore feed the aggregated
//     sums straight into the single-sourced calculateCostUsd (src/lib/pricing.ts)
//     for the target model — one call, no per-row replay, no formula copy.
//
// Assumptions (surfaced in the UI): token counts are reused as-is from the
// source model. Tokenizers, output verbosity, cache behavior and reasoning
// tokens differ across models, so this is a directional estimate. For
// reasoning-model sources it slightly OVERSTATES the target cost (reasoning
// tokens are billed at output rate and won't recur on a non-reasoning target),
// so real savings are >= what we show — a conservative, safe direction.
import { supabase } from "../config/supabase";
import { getModelPricing } from "./pricing.service";
import { calculateCostUsd } from "../lib/pricing";
import { createLogger } from "../lib/logger";

const log = createLogger();

// ── Types ───────────────────────────────────────────────────────────────────

/** Shape returned by the whatif_token_sums() SQL function (numbers may arrive as strings). */
interface TokenSumsResult {
  baseline_cost_usd: number;
  request_count: number;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
}

export interface WhatIfFacet {
  feature: string;
  models: string[];
}

export interface WhatIfParams {
  orgId: string;
  feature: string;
  currentModel: string;
  targetModel: string;
  from: Date;
  to: Date;
}

export interface WhatIfResult {
  feature: string;
  currentModel: string;
  targetModel: string;
  // Actual USD billed for the slice (sum of stored cost_usd).
  baseline: number;
  // Estimated USD had the slice run on targetModel.
  counterfactual: number;
  // baseline - counterfactual. Signed: negative means the target is MORE
  // expensive (shown as extra cost, never hidden).
  savings: number;
  requestCount: number;
}

// The target model isn't in model_pricing — we cannot price the counterfactual.
// The route maps this to a 422 so the UI can prompt for a different model.
export type WhatIfError = { error: "unpriced_target" };

export function isWhatIfError(r: WhatIfResult | WhatIfError): r is WhatIfError {
  return "error" in r;
}

// ── Facets ──────────────────────────────────────────────────────────────────

/**
 * Distinct (feature, models) pairs present in request_logs for the window —
 * drives the What-If feature + current-model dropdowns. Fails open to [] on any
 * DB error (logged) so the panel degrades to an empty picker rather than erroring.
 */
export async function getWhatIfFacets(
  orgId: string,
  from: Date,
  to: Date,
  signal?: AbortSignal,
): Promise<WhatIfFacet[]> {
  const query = supabase.rpc("whatif_facets", {
    p_org_id: orgId,
    p_from: from.toISOString(),
    p_to: to.toISOString(),
  });
  const { data, error } = await (signal ? query.abortSignal(signal) : query);

  if (error) {
    log.error("whatif", "whatif_facets RPC failed", { org: orgId, error: error.message });
    return [];
  }

  const rows = (data as Array<{ feature: string; models: string[] }> | null) ?? [];
  return rows.map((r) => ({ feature: r.feature, models: r.models ?? [] }));
}

// ── Cost simulation ───────────────────────────────────────────────────────────

/**
 * Re-price a historical (feature, currentModel) slice against targetModel.
 * Returns a WhatIfError when the target model has no pricing row. On a DB error
 * the baseline slice reads as empty (zeros), matching the "no traffic" case.
 */
export async function computeWhatIf(
  params: WhatIfParams,
  signal?: AbortSignal,
): Promise<WhatIfResult | WhatIfError> {
  const { orgId, feature, currentModel, targetModel, from, to } = params;

  // Resolve the target model's provider + confirm it's priced before doing any
  // aggregation work — a stale/typo'd target should fail fast and clearly.
  const targetPricing = await getModelPricing(targetModel);
  if (!targetPricing) {
    return { error: "unpriced_target" };
  }

  const query = supabase.rpc("whatif_token_sums", {
    p_org_id: orgId,
    p_feature: feature,
    p_model: currentModel,
    p_from: from.toISOString(),
    p_to: to.toISOString(),
  });
  const { data, error } = await (signal ? query.abortSignal(signal) : query);

  if (error) {
    log.error("whatif", "whatif_token_sums RPC failed", { org: orgId, error: error.message });
    // Fail-safe empty slice: report zeros rather than throwing a raw DB error at
    // the user. The route still returns 200 with a $0 result.
    return { feature, currentModel, targetModel, baseline: 0, counterfactual: 0, savings: 0, requestCount: 0 };
  }

  const sums = data as TokenSumsResult | null;
  const baseline = Number(sums?.baseline_cost_usd ?? 0);
  const requestCount = Number(sums?.request_count ?? 0);
  const inputTokens = Number(sums?.input_tokens ?? 0);
  const cachedInputTokens = Number(sums?.cached_input_tokens ?? 0);
  const outputTokens = Number(sums?.output_tokens ?? 0);
  const cacheCreationInputTokens = Number(sums?.cache_creation_input_tokens ?? 0);

  // Price the aggregated token sums for the target model in one call. Anthropic
  // cache-creation tokens map to the 5m TTL bucket (the stored total); it's 0 for
  // OpenAI sources, so this term contributes nothing for them.
  const counterfactual =
    (await calculateCostUsd({
      provider: targetPricing.provider,
      model: targetModel,
      inputTokens,
      cachedInputTokens,
      outputTokens,
      cacheCreation5mInputTokens: cacheCreationInputTokens,
    })) ?? 0;

  return {
    feature,
    currentModel,
    targetModel,
    baseline: round2(baseline),
    counterfactual: round2(counterfactual),
    savings: round2(baseline - counterfactual),
    requestCount,
  };
}

// Round to cents for display. The underlying cost figures keep 6dp precision
// (numeric(12,6)); the What-If result is a decision aid, not a billing record.
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
