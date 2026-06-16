import { GUARDRAILS } from "./registry";
import type {
  GuardrailConfig,
  GuardrailPhase,
  OutputContext,
  SafetyContext,
  UsageContext,
  Violation,
} from "./types";

// =========================================================================
// Guardrail engine — pure orchestration (no DB, no I/O of its own). The route
// owns config loading, violation logging, and the HTTP response. Mirrors the
// routing engine's "pure function" design.
//
// Phases run in pipeline order: safety (pre-routing) → usage (post-routing) →
// output (post-response). Each phase iterates GUARDRAILS filtered by phase,
// skips any guardrail whose config block is absent/disabled, and stops at the
// first guardrail that blocks.
// =========================================================================

export interface InputPhaseResult {
  blocked: boolean;
  violations: Violation[];
  // The (possibly PII-masked) content to forward. Identical to the input when no
  // guardrail transformed it. The route writes it back to the correct request
  // field (chat `messages` / responses `input`).
  content: unknown;
}

export interface OutputPhaseResult {
  blocked: boolean;
  violations: Violation[];
  // The (possibly masked) response text. Identical to the input when untouched.
  text: string;
}

// A config block is active when present and (for action-based guardrails) its
// action isn't "disabled". Limit-based blocks (max_input_tokens, max_cost) have
// no action — presence alone means active.
function isActive(block: unknown): boolean {
  if (block === undefined || block === null) return false;
  if (typeof block === "object" && "action" in block) {
    return (block as { action?: string }).action !== "disabled";
  }
  return true;
}

// Whether the org has ANY active guardrail. Lets the service return null (and
// the route skip the engine entirely) when nothing is enabled.
export function hasAnyActiveGuardrail(config: GuardrailConfig): boolean {
  return GUARDRAILS.some((g) => isActive(config[g.type]));
}

async function runInputPhase(
  phase: Extract<GuardrailPhase, "safety" | "usage">,
  config: GuardrailConfig,
  ctx: SafetyContext | UsageContext,
): Promise<InputPhaseResult> {
  const violations: Violation[] = [];
  let content = ctx.content;

  for (const g of GUARDRAILS) {
    if (g.phase !== phase || !g.checkInput) continue;
    const block = config[g.type];
    if (!isActive(block)) continue;

    const result = await g.checkInput({ ...ctx, content }, block);
    violations.push(...result.violations);

    if (result.maskedContent !== undefined) content = result.maskedContent;
    if (result.blocked) return { blocked: true, violations, content };
  }

  return { blocked: false, violations, content };
}

export function runSafetyGuardrails(
  config: GuardrailConfig,
  ctx: SafetyContext,
): Promise<InputPhaseResult> {
  return runInputPhase("safety", config, ctx);
}

export function runUsageGuardrails(
  config: GuardrailConfig,
  ctx: UsageContext,
): Promise<InputPhaseResult> {
  return runInputPhase("usage", config, ctx);
}

export async function runOutputGuardrails(
  config: GuardrailConfig,
  ctx: OutputContext,
): Promise<OutputPhaseResult> {
  const violations: Violation[] = [];
  let text = ctx.text;

  for (const g of GUARDRAILS) {
    if (g.phase !== "output" || !g.checkOutput) continue;
    const block = config[g.type];
    if (!isActive(block)) continue;

    const result = await g.checkOutput({ ...ctx, text }, block);
    violations.push(...result.violations);

    if (result.transformedOutput !== undefined) text = result.transformedOutput;
    if (result.blocked) return { blocked: true, violations, text };
  }

  return { blocked: false, violations, text };
}
