import type {
  ContentModerationConfig,
  Guardrail,
  GuardrailResult,
  SafetyContext,
} from "../types";
import { noViolation } from "../types";
import { collectText } from "../detectors/prompt-injection";
import { describeModerationFlags, scanModeration } from "../detectors/moderation";

// Safety phase: classify the request content for hate / violence / sexual /
// harassment / self-harm / etc. via OpenAI's moderations endpoint. The detector
// fails open (returns nothing flagged) on any error, so an outage never blocks.
export const contentModerationGuardrail: Guardrail = {
  type: "content_moderation",
  phase: "safety",
  async checkInput(ctx: SafetyContext, cfg: unknown): Promise<GuardrailResult> {
    const c = cfg as ContentModerationConfig;
    const scan = await scanModeration(collectText(ctx.content), {
      categories: c.categories,
      threshold: c.threshold,
    });
    if (scan.flagged.length === 0) return noViolation();

    // Redacted: category names + scores only, never the scanned content.
    const reason = `content flagged: ${describeModerationFlags(scan)}`;
    return {
      violations: [
        {
          guardrailType: "content_moderation",
          phase: "safety",
          action: c.action,
          reason,
        },
      ],
      blocked: c.action === "block",
    };
  },
};
