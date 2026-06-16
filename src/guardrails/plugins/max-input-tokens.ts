import type {
  Guardrail,
  GuardrailResult,
  MaxInputTokensConfig,
  SafetyContext,
} from "../types";
import { noViolation } from "../types";
import { estimatePromptTokens } from "../../routing/estimate-tokens";

// Safety phase: reject oversized requests BEFORE Intelligent Routing and any
// provider call, so an oversized prompt incurs zero provider cost. Uses the
// same ~4-chars/token estimate the routing engine uses (estimate, not exact).
export const maxInputTokensGuardrail: Guardrail = {
  type: "max_input_tokens",
  phase: "safety",
  checkInput(ctx: SafetyContext, cfg: unknown): GuardrailResult {
    const c = cfg as MaxInputTokensConfig;
    const estimated = estimatePromptTokens(ctx.content);
    if (estimated <= c.limit) return noViolation();

    return {
      violations: [
        {
          guardrailType: "max_input_tokens",
          phase: "safety",
          action: "block",
          reason: `estimated ${estimated} input tokens exceeds limit ${c.limit}`,
        },
      ],
      blocked: true,
    };
  },
};
