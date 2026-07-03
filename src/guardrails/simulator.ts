import { GUARDRAILS } from "./registry";
import type {
  GuardrailConfig,
  GuardrailResult,
  GuardrailType,
  SafetyContext,
  Violation,
} from "./types";

// =========================================================================
// Policy Simulator — read-only, off the request path.
//
// Unlike the engine (engine.ts), which short-circuits at the first blocking
// guardrail, the simulator runs EVERY active safety-phase guardrail
// independently on the ORIGINAL prompt and reports each verdict. It reuses the
// exact same plugin registry + Guardrail contract, so any guardrail later added
// to GUARDRAILS is picked up automatically (safety phase only — a pasted prompt
// has no model response, so the output phase does not apply).
//
// It has NO side effects the route acts on: it never logs violations, never
// writes to the DB, and never blocks. The `decision` field mirrors the engine's
// overall outcome (block iff any guardrail blocks) for display only.
// =========================================================================

export type SimStatus = "pass" | "detect" | "mask" | "warn" | "block";

export interface SimGuardrailResult {
  guardrailType: GuardrailType;
  status: SimStatus;
  // Redacted, human-readable reason from the plugin (never the matched value),
  // or a default when the guardrail passed.
  reason: string;
}

export interface SimulationResult {
  results: SimGuardrailResult[];
  decision: "allow" | "block";
}

// Same activeness rule as engine.ts's private `isActive` (kept in sync here so
// the engine stays untouched): present + (for action blocks) action !== disabled;
// custom_regex is active when at least one rule is enabled.
function isActive(block: unknown): boolean {
  if (block === undefined || block === null) return false;
  if (typeof block === "object") {
    if ("action" in block) {
      return (block as { action?: string }).action !== "disabled";
    }
    const rules = (block as { rules?: unknown }).rules;
    if (Array.isArray(rules)) {
      return rules.some((r) => (r as { enabled?: boolean })?.enabled !== false);
    }
  }
  return true;
}

// Precedence when a single guardrail produced multiple violations (custom_regex):
// the strongest action wins for the row's status. Unknown/new actions fall back
// to "detect" so a future guardrail is never silently dropped from the display.
const ACTION_RANK: Record<string, number> = {
  block: 4,
  mask: 3,
  warn: 2,
  detect: 1,
};

function statusFromResult(result: GuardrailResult): SimStatus {
  if (result.blocked) return "block";
  if (result.violations.length === 0) return "pass";
  let best: SimStatus = "detect";
  let bestRank = 0;
  for (const v of result.violations) {
    const rank = ACTION_RANK[v.action] ?? ACTION_RANK.detect;
    if (rank > bestRank) {
      bestRank = rank;
      best = (v.action as SimStatus) ?? "detect";
    }
  }
  return best;
}

function reasonFromViolations(violations: Violation[]): string {
  if (violations.length === 0) return "No issues detected";
  return violations.map((v) => v.reason).join("; ");
}

export async function simulateGuardrails(
  config: GuardrailConfig,
  ctx: SafetyContext,
): Promise<SimulationResult> {
  const results: SimGuardrailResult[] = [];
  let decision: "allow" | "block" = "allow";

  for (const g of GUARDRAILS) {
    if (g.phase !== "safety" || !g.checkInput) continue;
    const block = config[g.type];
    if (!isActive(block)) continue;

    // Each guardrail evaluates the raw prompt independently (no mask chaining),
    // so every row reflects that guardrail's own verdict on the pasted prompt.
    let status: SimStatus;
    let reason: string;
    try {
      const result = await g.checkInput(ctx, block);
      status = statusFromResult(result);
      reason =
        result.violations.length === 0
          ? "No issues detected"
          : reasonFromViolations(result.violations);
      if (result.blocked) decision = "block";
    } catch (err) {
      // A single guardrail failing must not fail the whole simulation. Surface it
      // as a detect row with a generic reason (no internals / no prompt content).
      status = "detect";
      reason = "Guardrail could not be evaluated";
      void err;
    }

    results.push({ guardrailType: g.type, status, reason });
  }

  return { results, decision };
}
