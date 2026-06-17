// Pre-flight request cost estimation — shared by the max_cost_per_request
// guardrail (which enforces the limit) and Cost-Aware Routing (which optimizes
// against it). Both MUST use the identical estimate, or they could disagree:
// cost-aware routing could "approve" a model the guardrail then blocks, or vice
// versa. Keeping the math in one place guarantees they never drift.
//
// Deliberately approximate (token estimate ~chars/4): good enough for a budget
// gate, NOT for billing. The authoritative cost is computed from the provider's
// reported usage after the call (see src/logging/request-log.ts).
import { estimatePromptTokens } from "../routing/estimate-tokens";
import { calculateCostUsd } from "./pricing";
import { getModelPricingSync } from "../services/pricing.service";

// Fallback output-token estimate when the request sets no cap and the model's
// max_output_tokens is unknown. Conservative but bounded.
const DEFAULT_OUTPUT_TOKENS = 1024;

function requestedMaxOutputTokens(body: Record<string, unknown>): number | null {
  const a = body.max_tokens;
  if (typeof a === "number" && Number.isFinite(a) && a > 0) return a;
  const b = body.max_completion_tokens;
  if (typeof b === "number" && Number.isFinite(b) && b > 0) return b;
  return null;
}

// Estimate the USD cost of a request against a concrete provider/model.
// Returns null when the model isn't priced — callers treat null as "can't
// estimate" (the guardrail fails open; cost-aware routing skips the candidate).
export async function estimateRequestCostUsd(args: {
  provider: string;
  model: string;
  body: Record<string, unknown>;
  content: unknown;
}): Promise<number | null> {
  const inputTokens = estimatePromptTokens(args.content);
  const outputTokens =
    requestedMaxOutputTokens(args.body) ??
    getModelPricingSync(args.model)?.max_output_tokens ??
    DEFAULT_OUTPUT_TOKENS;

  return calculateCostUsd({
    provider: args.provider,
    model: args.model,
    inputTokens,
    outputTokens,
  });
}
