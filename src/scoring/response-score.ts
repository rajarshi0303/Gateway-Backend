// =========================================================================
// Response Score — a per-response 0-100 quality score for a single delivered
// chat completion (HIGH = better). Pure and I/O-free (same spirit as the
// guardrails/routing engines): the callers own DB reads/writes and pass in the
// signals they already have. This module is the single source of truth for the
// scoring math.
//
// The score is a weighted blend of component sub-scores, each 0-100,
// RE-NORMALIZED over only the components that are present — so a signal that
// wasn't measured (e.g. an unsampled trustworthiness check) never lowers the
// score, it simply doesn't count.
//
//   final = round( Σ(componentᵢ · weightᵢ) / Σ(weightᵢ present) )
//
// V1 components:
//   Reliability      status + retryCount           (always present)
//   Latency          latencyMs vs a fixed band      (always present)
//   Trustworthiness  hallucination_confidence 0-100 (only when judged)
//
// Future signals (Guardrails, Groundedness, Citation Verification, Cross-Model
// Verification, Human/AI evals) are added as new components + weights here; the
// stored breakdown carries `version` + raw `inputs` so re-derivation stays possible.
// =========================================================================

// Bump when the components or weights change so stored breakdowns are self-describing.
export const SCORE_VERSION = 1 as const;

// ── Component weights (relative; re-normalized over present components) ──────
export const WEIGHT_RELIABILITY = 0.45;
export const WEIGHT_LATENCY = 0.2;
export const WEIGHT_TRUSTWORTHINESS = 0.35;

// ── Reliability band ─────────────────────────────────────────────────────────
export const RELIABILITY_MAX = 100;
export const RELIABILITY_ERROR = 0; // a failed/undelivered response
export const RELIABILITY_RETRY_FLOOR = 40; // succeeded, but only after many retries
export const PENALTY_PER_RETRY = 20;

// ── Latency band (ms → score). Generous ceiling so slow reasoning models aren't
//    unfairly punished. ≤ FULL → 100; ≥ FLOOR_MS → FLOOR_SCORE; linear between. ──
export const LATENCY_FULL_MS = 2_000;
export const LATENCY_FLOOR_MS = 60_000;
export const LATENCY_FLOOR_SCORE = 40;

export type ResponseStatus = "ok" | "error";

export interface ResponseScoreInput {
  status: ResponseStatus;
  latencyMs: number;
  retryCount: number;
  // 0-100 trustworthiness (LLM-as-a-Judge confidence, HIGH = good). Omitted when
  // the request wasn't sampled/judged — then trustworthiness is left out of the blend.
  hallucinationConfidence?: number;
}

export interface ScoreComponent {
  value: number; // 0-100
  weight: number;
}

export interface ResponseScoreBreakdown {
  version: number;
  score: number;
  components: {
    reliability: ScoreComponent;
    latency: ScoreComponent;
    trustworthiness?: ScoreComponent;
  };
  // Which components actually contributed (for a "scored on …" UI hint).
  coverage: string[];
  // Raw signals the score was derived from — enables re-derivation / debugging.
  inputs: {
    status: ResponseStatus;
    latencyMs: number;
    retryCount: number;
    hallucinationConfidence?: number;
  };
}

export interface ResponseScoreResult {
  score: number;
  breakdown: ResponseScoreBreakdown;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

// Reliability: a failed response is fully unreliable; a successful one starts at
// 100 and loses ground per HTTP retry, floored so a retried-but-successful
// response still outranks a failed one.
function reliabilityScore(status: ResponseStatus, retryCount: number): number {
  if (status === "error") return RELIABILITY_ERROR;
  const retries = Number.isFinite(retryCount) ? Math.max(0, Math.trunc(retryCount)) : 0;
  return Math.max(RELIABILITY_RETRY_FLOOR, RELIABILITY_MAX - PENALTY_PER_RETRY * retries);
}

// Latency: linear decay from full marks at/under LATENCY_FULL_MS to the floor at/over
// LATENCY_FLOOR_MS.
function latencyScore(latencyMs: number): number {
  const ms = Number.isFinite(latencyMs) ? Math.max(0, latencyMs) : 0;
  if (ms <= LATENCY_FULL_MS) return 100;
  if (ms >= LATENCY_FLOOR_MS) return LATENCY_FLOOR_SCORE;
  const ratio = (ms - LATENCY_FULL_MS) / (LATENCY_FLOOR_MS - LATENCY_FULL_MS);
  return Math.round(100 - ratio * (100 - LATENCY_FLOOR_SCORE));
}

/**
 * Compute the Response Score from the signals in hand. Pure: no I/O, never throws
 * on well-typed input. Trustworthiness is included only when a finite confidence
 * is supplied; otherwise the blend re-normalizes over the remaining components.
 */
export function computeResponseScore(input: ResponseScoreInput): ResponseScoreResult {
  const reliability: ScoreComponent = {
    value: reliabilityScore(input.status, input.retryCount),
    weight: WEIGHT_RELIABILITY,
  };
  const latency: ScoreComponent = {
    value: latencyScore(input.latencyMs),
    weight: WEIGHT_LATENCY,
  };

  const hasTrust =
    typeof input.hallucinationConfidence === "number" &&
    Number.isFinite(input.hallucinationConfidence);
  const trustworthiness: ScoreComponent | undefined = hasTrust
    ? {
        value: clamp(Math.round(input.hallucinationConfidence as number), 0, 100),
        weight: WEIGHT_TRUSTWORTHINESS,
      }
    : undefined;

  const present: Array<[string, ScoreComponent]> = [
    ["reliability", reliability],
    ["latency", latency],
  ];
  if (trustworthiness) present.push(["trustworthiness", trustworthiness]);

  const totalWeight = present.reduce((sum, [, c]) => sum + c.weight, 0);
  const weighted = present.reduce((sum, [, c]) => sum + c.value * c.weight, 0);
  // totalWeight is always > 0 (reliability + latency are always present).
  const score = clamp(Math.round(weighted / totalWeight), 0, 100);

  const breakdown: ResponseScoreBreakdown = {
    version: SCORE_VERSION,
    score,
    components: { reliability, latency, ...(trustworthiness ? { trustworthiness } : {}) },
    coverage: present.map(([name]) => name),
    inputs: {
      status: input.status,
      latencyMs: input.latencyMs,
      retryCount: input.retryCount,
      ...(hasTrust ? { hallucinationConfidence: trustworthiness!.value } : {}),
    },
  };

  return { score, breakdown };
}
