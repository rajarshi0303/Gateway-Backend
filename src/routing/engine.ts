// Routing engine — resolves `model: "auto"` to a concrete provider + model.
//
// Resolution order (first match wins):
//   1. Org routing rules   (explicit business rules)
//   2. Request routing.goal (generic optimization)
//   3. System default      (balanced)
//
// Provider-agnostic: every decision reads MODEL_CATALOG and the pricing table.
// There are no hardcoded model names here — adding a model/provider is a catalog
// change, not an engine change.
import type { ProviderId } from "../providers/types";
import {
  MODEL_CATALOG,
  costScorePer1K,
  getCatalogEntry,
  type CatalogEntry,
} from "./catalog";
import { ROUTING_GOALS, type RoutingConfig, type RoutingGoal } from "./extract-routing";
import {
  getActiveRoutingRules,
  type RoutingRule,
} from "../services/routing-rules.service";
import { getConfiguredProviders } from "../services/org-settings.service";
import { estimatePromptTokens } from "./estimate-tokens";
import type { StepLogger } from "../lib/logger";
import { createLogger } from "../lib/logger";

const DEFAULT_GOAL: RoutingGoal = "balanced";

export interface RoutingDecision {
  provider: ProviderId;
  model: string;
  // The goal that drove the decision: "rule" when an org rule matched,
  // otherwise the routing goal applied ("cheapest" | … | "balanced").
  goal: string;
  // Human-readable explanation surfaced in request logs.
  reason: string;
}

export async function resolveRoute(args: {
  orgId: string;
  routing: RoutingConfig;
  // Raw request messages. The prompt-token estimate is derived from these only
  // when an active prompt_tokens rule actually needs it (see below) — computing
  // it unconditionally would JSON.stringify a potentially large body on every
  // `auto` request for nothing.
  messages: unknown;
  // Scoped request logger for the detailed routing trace (candidate set, rule
  // evaluation, goal scoring). Optional so non-route callers/tests need none.
  log?: StepLogger;
}): Promise<RoutingDecision> {
  const { orgId, routing, messages } = args;
  const log = args.log ?? createLogger();

  // Candidate set: models whose provider the org has a key for, so we never
  // resolve to a provider it can't call. If the org has no keys configured,
  // fall back to the full catalog — the normal missing-key preflight still
  // surfaces downstream rather than failing here.
  const configured = await getConfiguredProviders(orgId);
  let candidateSource: "configured" | "catalog_fallback" =
    configured.length > 0 ? "configured" : "catalog_fallback";
  let candidates =
    configured.length > 0
      ? MODEL_CATALOG.filter((e) => configured.includes(e.provider))
      : MODEL_CATALOG;
  // Defensive: a configured provider with no catalog entry (e.g. a provider
  // added to provider_keys before its catalog models land) could empty the
  // candidate set, and the goal-ranking reduces below assume it's non-empty.
  // Fall back to the full catalog rather than crash on the hot path.
  if (candidates.length === 0) {
    candidates = MODEL_CATALOG;
    candidateSource = "catalog_fallback";
  }
  log.info("routing", "Auto routing — candidate set built", {
    candidates: candidates.length,
    source: candidateSource,
    configuredProviders: configured.join(",") || "none",
  });

  // 1. Org routing rules (explicit business rules win over goals).
  const rules = await getActiveRoutingRules(orgId);
  // Only the prompt_tokens rules need the token estimate; skip the (potentially
  // large) JSON.stringify when no active rule reads it.
  const needsTokens = rules.some((r) => r.condition.field === "prompt_tokens");
  const promptTokens = needsTokens ? estimatePromptTokens(messages) : 0;
  log.info("routing", "Evaluating org routing rules", {
    rules: rules.length,
    task: routing.task ?? null,
    promptTokens: needsTokens ? promptTokens : null,
  });
  const ruleDecision = matchRule(
    rules,
    {
      task: routing.task,
      promptTokens,
      // Only let a rule resolve to a provider the org can actually call — mirrors
      // the candidate filter above. null = org has no keys (or none in catalog),
      // so don't filter; the missing-key preflight surfaces downstream as before.
      allowedProviders: configured.length > 0 ? configured : null,
    },
    log,
  );
  if (ruleDecision) {
    log.info("routing", "Resolved by org rule", {
      provider: ruleDecision.provider,
      model: ruleDecision.model,
      reason: ruleDecision.reason,
    });
    return ruleDecision;
  }

  // 2. Request routing goal (validated; unknown/absent → system default).
  const goal: RoutingGoal = isRoutingGoal(routing.goal) ? routing.goal : DEFAULT_GOAL;
  const isDefault = !isRoutingGoal(routing.goal);
  log.info("routing", "No rule matched — applying goal", {
    goal,
    requestedGoal: typeof routing.goal === "string" ? routing.goal : null,
    systemDefault: isDefault,
  });

  return pickByGoal(candidates, goal, isDefault, log);
}

function isRoutingGoal(v: unknown): v is RoutingGoal {
  return typeof v === "string" && (ROUTING_GOALS as readonly string[]).includes(v);
}

// Evaluate rules newest-first; return the first whose condition matches AND
// whose action model exists in the catalog (a stale/typo'd model is skipped so a
// bad rule can't break routing — the next rule or the goal path then applies).
function matchRule(
  rules: RoutingRule[],
  ctx: {
    task?: string;
    promptTokens: number;
    allowedProviders: ProviderId[] | null;
  },
  log: StepLogger,
): RoutingDecision | null {
  for (const rule of rules) {
    if (!conditionMatches(rule.condition, ctx)) continue;

    const { model, provider } = rule.action;
    const entry = provider
      ? getCatalogEntry(provider, model)
      : MODEL_CATALOG.find((e) => e.model === model);
    if (!entry) {
      // A matched rule pointing at a stale/typo'd model is skipped so a bad
      // rule can't break routing — surface why it was ignored.
      log.warn("routing", "Rule matched but skipped — model not in catalog", {
        condition: `${rule.condition.field} ${rule.condition.operator} ${rule.condition.value}`,
        model: provider ? `${provider}/${model}` : model,
      });
      continue;
    }

    // Skip a rule resolving to a provider the org has no key for, so a stale
    // rule degrades to goal routing instead of hard-failing the request with a
    // missing-key 400 (mirrors the goal-path candidate filter).
    if (ctx.allowedProviders && !ctx.allowedProviders.includes(entry.provider)) {
      log.warn("routing", "Rule matched but skipped — provider not configured", {
        condition: `${rule.condition.field} ${rule.condition.operator} ${rule.condition.value}`,
        provider: entry.provider,
        model: entry.model,
      });
      continue;
    }

    log.info("routing", "Routing rule condition matched", {
      condition: `${rule.condition.field} ${rule.condition.operator} ${rule.condition.value}`,
    });
    return {
      provider: entry.provider,
      model: entry.model,
      goal: "rule",
      reason: `matched rule: ${rule.condition.field} ${rule.condition.operator} ${rule.condition.value}`,
    };
  }
  return null;
}

function conditionMatches(
  condition: RoutingRule["condition"],
  ctx: { task?: string; promptTokens: number },
): boolean {
  if (condition.field === "task") {
    // Task is client-supplied; a task rule only fires when a task is provided.
    // Only equality is meaningful for a string label.
    if (ctx.task === undefined) return false;
    return condition.operator === "eq" && ctx.task === String(condition.value);
  }

  // prompt_tokens — numeric comparison against the estimated prompt size.
  const target = Number(condition.value);
  if (!Number.isFinite(target)) return false;
  const actual = ctx.promptTokens;
  switch (condition.operator) {
    case "eq":
      return actual === target;
    case "gt":
      return actual > target;
    case "gte":
      return actual >= target;
    case "lt":
      return actual < target;
    case "lte":
      return actual <= target;
    default:
      return false;
  }
}

// Rank candidates by the goal and return the winner. `candidates` is always
// non-empty (the catalog is non-empty and the fallback path keeps it so).
function pickByGoal(
  candidates: CatalogEntry[],
  goal: RoutingGoal,
  isDefault: boolean,
  log: StepLogger,
): RoutingDecision {
  const reasonPrefix = isDefault ? "system default (balanced): " : "";

  switch (goal) {
    case "cheapest": {
      const ranked = withCost(candidates);
      // All candidates unpriced (shouldn't happen) → fall back to quality.
      if (ranked.length === 0) {
        log.warn("routing", "No priced candidates for 'cheapest' — falling back to best_quality", {
          candidates: candidates.length,
        });
        return pickByGoal(candidates, "best_quality", isDefault, log);
      }
      const best = ranked.reduce((a, b) => (b.cost < a.cost ? b : a));
      log.info("routing", "Goal pick: cheapest", {
        provider: best.entry.provider,
        model: best.entry.model,
        costPer1K: best.cost,
        scored: ranked.length,
      });
      return decide(best.entry, "cheapest", `cheapest model at $${best.cost}/1K reference tokens`);
    }
    case "fastest": {
      const best = candidates.reduce((a, b) =>
        b.avgLatencyMs < a.avgLatencyMs ? b : a,
      );
      log.info("routing", "Goal pick: fastest", {
        provider: best.provider,
        model: best.model,
        avgLatencyMs: best.avgLatencyMs,
        scored: candidates.length,
      });
      return decide(best, "fastest", `lowest latency at ~${best.avgLatencyMs}ms`);
    }
    case "best_quality": {
      const best = candidates.reduce((a, b) =>
        b.qualityScore > a.qualityScore ? b : a,
      );
      log.info("routing", "Goal pick: best_quality", {
        provider: best.provider,
        model: best.model,
        qualityScore: best.qualityScore,
        scored: candidates.length,
      });
      return decide(best, "best_quality", `highest quality score (${best.qualityScore})`);
    }
    case "balanced":
    default: {
      const best = pickBalanced(candidates, log);
      log.info("routing", "Goal pick: balanced", {
        provider: best.provider,
        model: best.model,
        qualityScore: best.qualityScore,
        avgLatencyMs: best.avgLatencyMs,
        systemDefault: isDefault,
      });
      return decide(
        best,
        "balanced",
        `${reasonPrefix}best cost/speed/quality tradeoff (quality ${best.qualityScore}, ~${best.avgLatencyMs}ms)`,
      );
    }
  }
}

function decide(entry: CatalogEntry, goal: string, reason: string): RoutingDecision {
  return { provider: entry.provider, model: entry.model, goal, reason };
}

function withCost(
  candidates: CatalogEntry[],
): { entry: CatalogEntry; cost: number }[] {
  return candidates
    .map((entry) => ({ entry, cost: costScorePer1K(entry) }))
    .filter((c): c is { entry: CatalogEntry; cost: number } => c.cost !== null);
}

// Balanced: normalize cost, latency, and quality across candidates to [0,1] and
// blend with equal weight. Lower cost/latency and higher quality score better.
// Candidates without a price are excluded (balanced weighs cost); if that leaves
// nothing, fall back to the highest-quality candidate.
function pickBalanced(candidates: CatalogEntry[], log: StepLogger): CatalogEntry {
  const priced = withCost(candidates);
  if (priced.length === 0) {
    log.warn("routing", "No priced candidates for 'balanced' — using highest quality", {
      candidates: candidates.length,
    });
    return candidates.reduce((a, b) => (b.qualityScore > a.qualityScore ? b : a));
  }

  const costs = priced.map((c) => c.cost);
  const latencies = priced.map((c) => c.entry.avgLatencyMs);
  const qualities = priced.map((c) => c.entry.qualityScore);

  const minCost = Math.min(...costs);
  const maxCost = Math.max(...costs);
  const minLat = Math.min(...latencies);
  const maxLat = Math.max(...latencies);
  const minQual = Math.min(...qualities);
  const maxQual = Math.max(...qualities);

  // norm in [0,1]; when a metric is uniform across candidates it contributes 0.
  const norm = (v: number, lo: number, hi: number) =>
    hi === lo ? 0 : (v - lo) / (hi - lo);

  let best = priced[0].entry;
  let bestScore = -Infinity;
  for (const { entry, cost } of priced) {
    const costScore = 1 - norm(cost, minCost, maxCost); // cheaper is better
    const latScore = 1 - norm(entry.avgLatencyMs, minLat, maxLat); // faster is better
    const qualScore = norm(entry.qualityScore, minQual, maxQual); // higher is better
    const score = (costScore + latScore + qualScore) / 3;
    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }
  return best;
}
