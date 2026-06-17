import type {
  Guardrail,
  GuardrailResult,
  MaxCostPerRequestConfig,
  UsageContext,
} from "../types";
import { noViolation } from "../types";
import { estimateRequestCostUsd } from "../../lib/cost-estimate";

// Usage phase: runs AFTER routing so the estimate uses the actually-selected
// model's pricing. Fails open (allows) when the model isn't priced — we can't
// estimate, and the per-request cost is still logged after the call.
//
// Cost-Aware Routing (when enabled) runs BEFORE this guardrail and may have
// already swapped to a cheaper model that fits under the limit — in which case
// this check passes. If it couldn't find a valid cheaper model, the selection is
// unchanged and this guardrail blocks exactly as it did before that feature.
export const maxCostPerRequestGuardrail: Guardrail = {
  type: "max_cost_per_request",
  phase: "usage",
  async checkInput(ctx: UsageContext, cfg: unknown): Promise<GuardrailResult> {
    const c = cfg as MaxCostPerRequestConfig;

    const estimated = await estimateRequestCostUsd({
      provider: ctx.provider,
      model: ctx.model,
      body: ctx.body,
      content: ctx.content,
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
