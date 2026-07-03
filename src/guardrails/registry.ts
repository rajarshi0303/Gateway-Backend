import type { Guardrail } from "./types";
import { piiInputGuardrail, piiOutputGuardrail } from "./plugins/pii";
import { promptInjectionGuardrail } from "./plugins/prompt-injection";
import { keywordBlockingGuardrail } from "./plugins/keyword-blocking";
import { maxInputTokensGuardrail } from "./plugins/max-input-tokens";
import { contentModerationGuardrail } from "./plugins/content-moderation";
import { customRegexGuardrail } from "./plugins/custom-regex";

// The plugin registry. Adding a guardrail = implement the Guardrail interface
// and add it here (tagged with its phase). The engine iterates this list,
// filtered by phase, and only invokes a guardrail when its config block is
// present and active. Order within a phase is the evaluation order.
export const GUARDRAILS: Guardrail[] = [
  // ── Safety phase (before Intelligent Routing) ──
  piiInputGuardrail,
  promptInjectionGuardrail,
  keywordBlockingGuardrail,
  customRegexGuardrail,
  maxInputTokensGuardrail,
  contentModerationGuardrail,
  // ── Output phase (after the provider response) ──
  piiOutputGuardrail,
];
