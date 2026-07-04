import { describe, expect, it } from "vitest";
import {
  computeResponseScore,
  SCORE_VERSION,
  type ResponseScoreInput,
} from "./response-score";

// Behavior: computeResponseScore blends reliability + latency (+ trustworthiness
// when present) into a 0-100 score, RE-NORMALIZED over the components present.
// Weights: reliability 0.45, latency 0.20, trustworthiness 0.35.
// Reliability: ok=100 (−20/retry, floor 40), error=0. Latency: ≤2s=100, ≥60s=40,
// linear between. The math is kept real here and expected values re-derived by hand.

const OK_FAST: ResponseScoreInput = { status: "ok", latencyMs: 500, retryCount: 0 };

describe("computeResponseScore", () => {
  it("gives a perfect delivered response full marks from reliability + latency alone", () => {
    const { score, breakdown } = computeResponseScore(OK_FAST);
    // (100·0.45 + 100·0.20) / 0.65 = 100
    expect(score).toBe(100);
    expect(breakdown.coverage).toEqual(["reliability", "latency"]);
    expect(breakdown.components.trustworthiness).toBeUndefined();
  });

  it("folds trustworthiness in and re-normalizes over all three weights when present", () => {
    const { score, breakdown } = computeResponseScore({ ...OK_FAST, hallucinationConfidence: 90 });
    // (100·0.45 + 100·0.20 + 90·0.35) / 1.0 = 96.5 → 97
    expect(score).toBe(97);
    expect(breakdown.coverage).toContain("trustworthiness");
    expect(breakdown.components.trustworthiness).toEqual({ value: 90, weight: 0.35 });
  });

  it("does not penalize a missing trustworthiness signal (re-normalizes, not zero-fills)", () => {
    const without = computeResponseScore(OK_FAST).score; // 100
    const zeroFilled = computeResponseScore({ ...OK_FAST, hallucinationConfidence: 0 }).score; // 65
    expect(without).toBeGreaterThan(zeroFilled);
    expect(without).toBe(100);
    expect(zeroFilled).toBe(65); // (45 + 20 + 0) / 1.0
  });

  it("reduces reliability monotonically per retry, then holds at the floor", () => {
    const scores = [0, 1, 2, 3, 4].map(
      (retryCount) => computeResponseScore({ status: "ok", latencyMs: 500, retryCount }).score,
    );
    // reliability 100/80/60/40/40 → blended with latency 100 over 0.65:
    // 100, 86, 72, 58, 58
    expect(scores).toEqual([100, 86, 72, 58, 58]);
    expect(scores[0]).toBeGreaterThan(scores[1]);
    expect(scores[1]).toBeGreaterThan(scores[2]);
    expect(scores[3]).toBe(scores[4]); // floor reached
  });

  it("scores latency across the band boundaries", () => {
    const at = (latencyMs: number) =>
      computeResponseScore({ status: "ok", latencyMs, retryCount: 0 }).score;
    expect(at(2_000)).toBe(100); // full marks at/under 2s → (45+20)/0.65
    expect(at(1_000)).toBe(100); // under the full-marks threshold
    // 31s = midpoint → latency 70 → (45 + 70·0.20)/0.65 = 90.77 → 91
    expect(at(31_000)).toBe(91);
    // ≥60s → latency floor 40 → (45 + 40·0.20)/0.65 = 81.5 → 82
    expect(at(60_000)).toBe(82);
    expect(at(120_000)).toBe(82); // stays at floor beyond
  });

  it("collapses the score toward the floor on an errored response even with good latency", () => {
    const { score, breakdown } = computeResponseScore({ status: "error", latencyMs: 300, retryCount: 0 });
    // reliability 0, latency 100 → (0 + 20)/0.65 = 30.77 → 31
    expect(score).toBe(31);
    expect(breakdown.components.reliability.value).toBe(0);
  });

  it("clamps an out-of-range confidence into 0-100", () => {
    const { breakdown } = computeResponseScore({ ...OK_FAST, hallucinationConfidence: 150 });
    expect(breakdown.components.trustworthiness?.value).toBe(100);
    expect(breakdown.inputs.hallucinationConfidence).toBe(100);
  });

  it("stamps the version and round-trips the raw inputs in the breakdown", () => {
    const input = { status: "ok" as const, latencyMs: 4_200, retryCount: 1, hallucinationConfidence: 77 };
    const { score, breakdown } = computeResponseScore(input);
    expect(breakdown.version).toBe(SCORE_VERSION);
    expect(breakdown.score).toBe(score);
    expect(breakdown.inputs).toMatchObject({ status: "ok", latencyMs: 4_200, retryCount: 1, hallucinationConfidence: 77 });
  });
});
