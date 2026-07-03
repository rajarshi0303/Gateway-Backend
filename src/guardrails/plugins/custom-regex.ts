import type {
  CustomRegexConfig,
  Guardrail,
  GuardrailResult,
  SafetyContext,
} from "../types";
import { noViolation } from "../types";
import { scanCustomRegex } from "../detectors/custom-regex";

// Safety phase: run the org's admin-defined regex rules over the request content.
// Each rule carries its own action; block wins over mask wins over detect. A
// `mask` match rewrites the forwarded content (the engine writes it back to the
// correct request field). The violation reason is redacted — rule labels +
// counts only, never the matched value.
export const customRegexGuardrail: Guardrail = {
  type: "custom_regex",
  phase: "safety",
  checkInput(ctx: SafetyContext, cfg: unknown): GuardrailResult {
    const c = cfg as CustomRegexConfig;
    const rules = c.rules.filter((r) => r.enabled !== false);
    if (rules.length === 0) return noViolation();

    const scan = scanCustomRegex(ctx.content, rules);
    if (scan.total === 0) return noViolation();

    // Effective action reflects the strongest thing that actually happened.
    const action = scan.blocked ? "block" : scan.didMask ? "mask" : "detect";
    const violation = {
      guardrailType: "custom_regex" as const,
      phase: "safety" as const,
      action,
      reason: `custom rule(s) matched: ${scan.describe()}`,
    };

    if (scan.blocked) return { violations: [violation], blocked: true };
    if (scan.didMask) {
      return { violations: [violation], blocked: false, maskedContent: scan.masked };
    }
    return { violations: [violation], blocked: false };
  },
};
