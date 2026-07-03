import { z } from "zod";
import safeRegex from "safe-regex";
import type {
  NormalizedUsage,
  OpenAIShapedRequest,
} from "../providers/types";

// =========================================================================
// Org-level Guardrails — shared types + the canonical config schema.
//
// The engine runs in two phases (see engine.ts):
//   safety — before Intelligent Routing (no provider/model resolved yet)
//   output — after the provider response (PII only in V1)
// =========================================================================

export type GuardrailType =
  | "pii"
  | "prompt_injection"
  | "keyword_blocking"
  | "max_input_tokens"
  | "content_moderation"
  | "custom_regex";

export type GuardrailPhase = "safety" | "output";

export const PII_TYPES = ["email", "phone", "ssn", "credit_card", "ip"] as const;
export type PiiType = (typeof PII_TYPES)[number];

// Canonical moderation categories — OpenAI's omni-moderation category keys used
// verbatim so the score lookup needs no name mapping. "extremism" is not a native
// category; it's covered by "hate/threatening" + "illicit/violent" (documented in
// documentation/15-guardrails.md so the dashboard labels it honestly).
export const MODERATION_CATEGORIES = [
  "hate",
  "hate/threatening",
  "harassment",
  "harassment/threatening",
  "self-harm",
  "self-harm/intent",
  "self-harm/instructions",
  "sexual",
  "sexual/minors",
  "violence",
  "violence/graphic",
  "illicit",
  "illicit/violent",
] as const;
export type ModerationCategory = (typeof MODERATION_CATEGORIES)[number];

// ---- Canonical config schema (single source of truth) -------------------
// Used both to validate dashboard input (routes/guardrails.route.ts) and to
// defensively parse the stored jsonb row on the hot path (guardrails.service.ts)
// so a malformed row can never crash request processing.
//
// An action of "disabled" (or an absent block) means that guardrail is off and
// the engine skips it — identical to the master `enabled=false` short-circuit.

const piiConfigSchema = z.object({
  action: z.enum(["disabled", "detect", "mask", "block"]),
  // Which detectors to run; defaults to all when omitted.
  types: z.array(z.enum(PII_TYPES)).nonempty().optional(),
});

const promptInjectionConfigSchema = z.object({
  action: z.enum(["disabled", "warn", "block"]),
});

const keywordBlockingConfigSchema = z.object({
  action: z.enum(["disabled", "warn", "block"]),
  keywords: z.array(z.string().trim().min(1)).default([]),
});

const maxInputTokensConfigSchema = z.object({
  limit: z.number().int().positive(),
});

const contentModerationConfigSchema = z.object({
  action: z.enum(["disabled", "detect", "block"]),
  // Which categories to enforce; defaults to all when omitted.
  categories: z.array(z.enum(MODERATION_CATEGORIES)).nonempty().optional(),
  // Score at/above which a category counts as flagged (0–1). OpenAI returns a
  // per-category confidence score; this is the org's tunable sensitivity.
  threshold: z.number().min(0).max(1).default(0.5),
});

// ---- Custom regex rules -------------------------------------------------
// Admin-defined patterns (Employee IDs, internal project names, API keys,
// customer numbers, proprietary codes, …). Unlike the other guardrails this
// block holds a LIST of rules, each with its own action — so one config can
// mask Employee IDs while blocking API keys. Safety phase only.

export const MAX_CUSTOM_REGEX_RULES = 50;
export const MAX_CUSTOM_REGEX_PATTERN_LEN = 300;
// Flags an admin may set. `g` is forced internally for the masking pass so it's
// not required here. `y` (sticky) is excluded — it changes match semantics in a
// whole-content scan in surprising ways.
const CUSTOM_REGEX_FLAGS_RE = /^[gimsu]*$/;

const customRegexRuleSchema = z
  .object({
    // Stable id (dashboard uses it for editing; not surfaced in logs).
    id: z.string().trim().min(1),
    // Human label — also the source of the [REDACTED_<LABEL>] mask placeholder
    // and the redacted violation reason. Never the matched value.
    label: z.string().trim().min(1).max(64),
    pattern: z.string().min(1).max(MAX_CUSTOM_REGEX_PATTERN_LEN),
    flags: z.string().max(8).regex(CUSTOM_REGEX_FLAGS_RE).optional(),
    action: z.enum(["detect", "mask", "block"]),
    enabled: z.boolean().default(true),
  })
  .superRefine((rule, ctx) => {
    // (a) Must compile — rejects invalid syntax at save time (400) so a broken
    // pattern never reaches the request hot path.
    try {
      new RegExp(rule.pattern, rule.flags);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["pattern"],
        message: `Invalid regular expression: ${
          err instanceof Error ? err.message : String(err)
        }`,
      });
      return;
    }
    // (b) ReDoS guard — reject catastrophic-backtracking-prone patterns. Runs on
    // save AND on the defensive hot-path re-parse of the stored row (a stored
    // config that no longer passes is treated as off, per the fail-open service).
    if (!safeRegex(rule.pattern)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["pattern"],
        message:
          "Pattern is too complex or unsafe (possible catastrophic backtracking)",
      });
    }
  });

const customRegexConfigSchema = z.object({
  rules: z.array(customRegexRuleSchema).max(MAX_CUSTOM_REGEX_RULES).default([]),
});

export const guardrailConfigSchema = z
  .object({
    pii: piiConfigSchema.optional(),
    prompt_injection: promptInjectionConfigSchema.optional(),
    keyword_blocking: keywordBlockingConfigSchema.optional(),
    max_input_tokens: maxInputTokensConfigSchema.optional(),
    content_moderation: contentModerationConfigSchema.optional(),
    custom_regex: customRegexConfigSchema.optional(),
  })
  .strict();

export type GuardrailConfig = z.infer<typeof guardrailConfigSchema>;
export type PiiConfig = z.infer<typeof piiConfigSchema>;
export type PromptInjectionConfig = z.infer<typeof promptInjectionConfigSchema>;
export type KeywordBlockingConfig = z.infer<typeof keywordBlockingConfigSchema>;
export type MaxInputTokensConfig = z.infer<typeof maxInputTokensConfigSchema>;
export type ContentModerationConfig = z.infer<typeof contentModerationConfigSchema>;
export type CustomRegexConfig = z.infer<typeof customRegexConfigSchema>;
export type CustomRegexRule = z.infer<typeof customRegexRuleSchema>;

// ---- Engine result + context types --------------------------------------

export interface Violation {
  guardrailType: GuardrailType;
  phase: GuardrailPhase;
  // The action actually taken: detect | warn | mask | block.
  action: string;
  // Human-readable and REDACTED — never the matched PII value or blocked content.
  reason: string;
}

// What a single guardrail returns. `blocked` short-circuits the request.
export interface GuardrailResult {
  violations: Violation[];
  blocked: boolean;
  // Safety phase: PII-masked content to forward instead of the original. The
  // route writes it back to the correct request field (chat `messages` /
  // responses `input`), so plugins stay agnostic of the field name.
  maskedContent?: unknown;
  // Output phase (non-streaming only): masked response text.
  transformedOutput?: string;
}

// Safety phase — provider/model not yet resolved. `content` is the user-supplied
// content to inspect: chat-completions `messages` or the Responses API `input`
// (string or array). Detectors handle both shapes.
export interface SafetyContext {
  body: OpenAIShapedRequest;
  content: unknown;
}

// Output phase.
export interface OutputContext {
  text: string;
  usage: NormalizedUsage | null;
  // true → detect-only (streamed bytes already sent cannot be masked/blocked).
  streaming: boolean;
}

// A guardrail plugin. Safety guardrails implement `checkInput`; output
// guardrails implement `checkOutput`. `cfg` is the guardrail's own config block
// (already confirmed present + active by the engine). Checks may be async.
export interface Guardrail {
  type: GuardrailType;
  phase: GuardrailPhase;
  checkInput?(
    ctx: SafetyContext,
    cfg: unknown,
  ): GuardrailResult | Promise<GuardrailResult>;
  checkOutput?(
    ctx: OutputContext,
    cfg: unknown,
  ): GuardrailResult | Promise<GuardrailResult>;
}

const EMPTY_RESULT: GuardrailResult = { violations: [], blocked: false };

// Helper for plugins that found nothing.
export function noViolation(): GuardrailResult {
  return EMPTY_RESULT;
}
