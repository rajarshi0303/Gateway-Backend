import { z } from "zod";
import type {
  NormalizedUsage,
  OpenAIShapedRequest,
  ProviderId,
} from "../providers/types";

// =========================================================================
// Org-level Guardrails — shared types + the canonical config schema.
//
// The engine runs in three phases (see engine.ts):
//   safety — before Intelligent Routing (no provider/model resolved yet)
//   usage  — after routing (depends on the resolved provider/model)
//   output — after the provider response (PII only in V1)
// =========================================================================

export type GuardrailType =
  | "pii"
  | "prompt_injection"
  | "keyword_blocking"
  | "max_input_tokens"
  | "max_cost_per_request";

export type GuardrailPhase = "safety" | "usage" | "output";

export const PII_TYPES = ["email", "phone", "ssn", "credit_card", "ip"] as const;
export type PiiType = (typeof PII_TYPES)[number];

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

const maxCostPerRequestConfigSchema = z.object({
  limit_usd: z.number().positive(),
  // Cost-Aware Routing (opt-in). When true, an over-limit `model: "auto"` request
  // tries cheaper candidate models instead of being blocked outright; it's only
  // blocked when no candidate fits under the limit. Absent/false → no overhead.
  cost_aware_routing: z.boolean().optional(),
  // Optional ordered candidate models to try. When omitted, candidates derive
  // from the routing catalog (the org's configured providers), cheapest-first.
  // Each must be a catalog model — validated at write time (guardrails.route.ts).
  candidates: z.array(z.string().min(1)).nonempty().optional(),
});

export const guardrailConfigSchema = z
  .object({
    pii: piiConfigSchema.optional(),
    prompt_injection: promptInjectionConfigSchema.optional(),
    keyword_blocking: keywordBlockingConfigSchema.optional(),
    max_input_tokens: maxInputTokensConfigSchema.optional(),
    max_cost_per_request: maxCostPerRequestConfigSchema.optional(),
  })
  .strict();

export type GuardrailConfig = z.infer<typeof guardrailConfigSchema>;
export type PiiConfig = z.infer<typeof piiConfigSchema>;
export type PromptInjectionConfig = z.infer<typeof promptInjectionConfigSchema>;
export type KeywordBlockingConfig = z.infer<typeof keywordBlockingConfigSchema>;
export type MaxInputTokensConfig = z.infer<typeof maxInputTokensConfigSchema>;
export type MaxCostPerRequestConfig = z.infer<typeof maxCostPerRequestConfigSchema>;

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

// Usage phase — Intelligent Routing has resolved the concrete provider + model.
export interface UsageContext {
  body: OpenAIShapedRequest;
  content: unknown;
  model: string;
  provider: ProviderId;
}

// Output phase.
export interface OutputContext {
  text: string;
  usage: NormalizedUsage | null;
  // true → detect-only (streamed bytes already sent cannot be masked/blocked).
  streaming: boolean;
}

// A guardrail plugin. Safety + usage guardrails implement `checkInput`; output
// guardrails implement `checkOutput`. `cfg` is the guardrail's own config block
// (already confirmed present + active by the engine). Checks may be async (the
// cost guardrail awaits pricing).
export interface Guardrail {
  type: GuardrailType;
  phase: GuardrailPhase;
  checkInput?(
    ctx: SafetyContext | UsageContext,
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
