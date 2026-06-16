import type {
  Guardrail,
  GuardrailResult,
  MaxCostPerRequestConfig,
  UsageContext,
} from "../types";
import { noViolation } from "../types";
import { estimatePromptTokens } from "../../routing/estimate-tokens";
import { calculateCostUsd } from "../../lib/pricing";
import { getModelPricingSync } from "../../services/pricing.service";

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

// Usage phase: runs AFTER routing so the estimate uses the actually-selected
// model's pricing. Fails open (allows) when the model isn't priced — we can't
// estimate, and the per-request cost is still logged after the call.
export const maxCostPerRequestGuardrail: Guardrail = {
  type: "max_cost_per_request",
  phase: "usage",
  async checkInput(ctx: UsageContext, cfg: unknown): Promise<GuardrailResult> {
    const c = cfg as MaxCostPerRequestConfig;

    const inputTokens = estimatePromptTokens(ctx.content);
    const outputTokens =
      requestedMaxOutputTokens(ctx.body) ??
      getModelPricingSync(ctx.model)?.max_output_tokens ??
      DEFAULT_OUTPUT_TOKENS;

    const estimated = await calculateCostUsd({
      provider: ctx.provider,
      model: ctx.model,
      inputTokens,
      outputTokens,
    });

    // Unknown pricing → can't estimate → allow (fail open for cost estimation).
    if (estimated === null) return noViolation();
    if (estimated <= c.limit_usd) return noViolation();

    return {
      violations: [
        {
          guardrailType: "max_cost_per_request",
          phase: "usage",
          action: "block",
          reason: `estimated cost $${estimated.toFixed(6)} exceeds limit $${c.limit_usd}`,
        },
      ],
      blocked: true,
    };
  },
};
