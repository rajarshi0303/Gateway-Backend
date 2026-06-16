import type {
  Guardrail,
  GuardrailResult,
  PromptInjectionConfig,
  SafetyContext,
} from "../types";
import { noViolation } from "../types";
import { collectText, scanPromptInjection } from "../detectors/prompt-injection";

export const promptInjectionGuardrail: Guardrail = {
  type: "prompt_injection",
  phase: "safety",
  checkInput(ctx: SafetyContext, cfg: unknown): GuardrailResult {
    const c = cfg as PromptInjectionConfig;
    const scan = scanPromptInjection(collectText(ctx.content));
    if (!scan.matched) return noViolation();

    const reason = `prompt injection patterns matched: ${scan.labels.join(", ")}`;
    return {
      violations: [
        {
          guardrailType: "prompt_injection",
          phase: "safety",
          action: c.action,
          reason,
        },
      ],
      blocked: c.action === "block",
    };
  },
};
