import type {
  Guardrail,
  GuardrailResult,
  KeywordBlockingConfig,
  SafetyContext,
} from "../types";
import { noViolation } from "../types";
import { collectText } from "../detectors/prompt-injection";

export const keywordBlockingGuardrail: Guardrail = {
  type: "keyword_blocking",
  phase: "safety",
  checkInput(ctx: SafetyContext, cfg: unknown): GuardrailResult {
    const c = cfg as KeywordBlockingConfig;
    if (c.keywords.length === 0) return noViolation();

    const haystack = collectText(ctx.content).toLowerCase();
    let hits = 0;
    for (const kw of c.keywords) {
      if (haystack.includes(kw.toLowerCase())) hits++;
    }
    if (hits === 0) return noViolation();

    // Count only — don't echo the matched terms into the audit log.
    const reason = `${hits} blocked keyword(s) matched in request`;
    return {
      violations: [
        {
          guardrailType: "keyword_blocking",
          phase: "safety",
          action: c.action,
          reason,
        },
      ],
      blocked: c.action === "block",
    };
  },
};
