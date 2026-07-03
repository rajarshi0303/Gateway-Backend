import { z } from "zod";

// =========================================================================
// Hallucination Detection — shared types + judge-output schema.
//
// V1 is an LLM-as-a-Judge producing a Confidence Score (0–100), a Risk Level,
// and a short explanation. CONFIDENCE SEMANTICS: HIGH = trustworthy (the
// response is factually grounded / non-hallucinated); risk is the inverse.
// =========================================================================

export const RISK_LEVELS = ["low", "medium", "high"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

// The judge is asked to return strict JSON. We validate defensively: clamp the
// confidence into [0,100] and coerce it to an integer, require a known risk
// level, and cap the explanation length so a verbose judge can't bloat the row.
export const MAX_EXPLANATION_LEN = 1000;

export const verdictSchema = z.object({
  confidence: z
    .number()
    .min(0)
    .max(100)
    .transform((n) => Math.round(n)),
  risk: z.enum(RISK_LEVELS),
  explanation: z
    .string()
    .trim()
    .max(MAX_EXPLANATION_LEN)
    .or(z.string().transform((s) => s.slice(0, MAX_EXPLANATION_LEN))),
});

export type HallucinationVerdict = z.infer<typeof verdictSchema>;

// Per-org configuration (from org_hallucination_settings). null everywhere the
// feature is off for the org.
export interface HallucinationConfig {
  enabled: boolean;
  // Percentage of successful responses to evaluate. Any integer 1–100 (the DB
  // CHECK enforces the range — migration 038).
  sampleRate: number;
}

// Sampling rate is any whole percentage in [1, 100]. The dashboard offers a few
// presets as quick-picks, but the value is free-form; the DB CHECK constraint
// (migration 038) and this schema are the source of truth for the valid range.
export const MIN_SAMPLE_RATE = 1;
export const MAX_SAMPLE_RATE = 100;

export const sampleRateSchema = z
  .number()
  .int()
  .min(MIN_SAMPLE_RATE)
  .max(MAX_SAMPLE_RATE);

export function isValidSampleRate(n: unknown): n is number {
  return (
    typeof n === "number" &&
    Number.isInteger(n) &&
    n >= MIN_SAMPLE_RATE &&
    n <= MAX_SAMPLE_RATE
  );
}
