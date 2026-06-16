import type {
  Guardrail,
  GuardrailResult,
  OutputContext,
  PiiConfig,
  SafetyContext,
  Violation,
} from "../types";
import { PII_TYPES, noViolation } from "../types";
import { describePiiCounts, scanPii, scanPiiInContent } from "../detectors/pii";

function resolveTypes(cfg: PiiConfig) {
  return cfg.types && cfg.types.length > 0 ? cfg.types : PII_TYPES;
}

// Safety phase: scan (and for "mask", redact) the request messages.
export const piiInputGuardrail: Guardrail = {
  type: "pii",
  phase: "safety",
  checkInput(ctx: SafetyContext, cfg: unknown): GuardrailResult {
    const c = cfg as PiiConfig;
    const types = resolveTypes(c);
    const scan = scanPiiInContent(ctx.content, types);
    if (scan.total === 0) return noViolation();

    const reason = `PII detected in request: ${describePiiCounts(scan.counts)}`;
    const violation: Violation = {
      guardrailType: "pii",
      phase: "safety",
      action: c.action,
      reason,
    };

    if (c.action === "block") {
      return { violations: [violation], blocked: true };
    }
    if (c.action === "mask") {
      return {
        violations: [violation],
        blocked: false,
        maskedContent: scan.masked,
      };
    }
    // detect
    return { violations: [violation], blocked: false };
  },
};

// Output phase: scan the response text. Streaming is detect-only (bytes already
// sent can't be retracted); non-streaming supports mask/block.
export const piiOutputGuardrail: Guardrail = {
  type: "pii",
  phase: "output",
  checkOutput(ctx: OutputContext, cfg: unknown): GuardrailResult {
    const c = cfg as PiiConfig;
    const types = resolveTypes(c);
    const scan = scanPii(ctx.text, types);
    if (scan.total === 0) return noViolation();

    // On streams, force detect-only regardless of the configured action.
    const effectiveAction = ctx.streaming ? "detect" : c.action;
    const reason = `PII detected in response: ${describePiiCounts(scan.counts)}`;
    const violation: Violation = {
      guardrailType: "pii",
      phase: "output",
      action: effectiveAction,
      reason,
    };

    if (effectiveAction === "block") {
      return { violations: [violation], blocked: true };
    }
    if (effectiveAction === "mask") {
      return {
        violations: [violation],
        blocked: false,
        transformedOutput: scan.masked,
      };
    }
    return { violations: [violation], blocked: false };
  },
};
