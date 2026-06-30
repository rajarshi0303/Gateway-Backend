// Routing engine — resolves `model: "auto"` to a concrete provider + model
// using the org's Feature Routing Policies (Intelligent Routing V2).
//
// Resolution:
//   1. Load the policy: the feature's policy (from metadata.feature) → else the
//      org Default Routing Policy → else a hardcoded balanced default.
//   2. Hard-filter candidates by the policy's Required Capabilities.
//   3. Input-Token rule: if the estimated prompt size matches, pin its model.
//   4. Soft-narrow by Preferred Providers, then Preferred Models.
//   5. Rank the survivors by the policy's Goal.
//
// Provider-agnostic: every decision reads MODEL_CATALOG and the pricing table.
// There are no hardcoded model names here — adding a model/provider is a catalog
// change, not an engine change.
import type { ProviderId } from "../providers/types";
import {
  MODEL_CATALOG,
  costScorePer1K,
  getCatalogEntry,
  hasCapabilities,
  type CapabilityKey,
  type CatalogEntry,
  type RoutingGoal,
} from "./catalog";
import {
  getActivePolicies,
  type FeatureRoutingPolicy,
  type PolicyInputTokenRule,
} from "../services/feature-policies.service";
import { getConfiguredProviders } from "../services/org-settings.service";
import { estimatePromptTokens } from "./estimate-tokens";
import type { StepLogger } from "../lib/logger";
import { createLogger } from "../lib/logger";

// Used when an org has no feature policy and no Default Routing Policy — routing
// still works with a sensible balanced default and no preferences.
const HARDCODED_DEFAULT = {
  goal: "balanced" as RoutingGoal,
  required_capabilities: [] as CapabilityKey[],
  preferred_providers: [] as ProviderId[],
  preferred_models: [] as string[],
  input_token: null as PolicyInputTokenRule | null,
};

export interface RoutingDecision {
  provider: ProviderId;
  model: string;
  // What drove the decision: "input_token" when the policy's token rule pinned a
  // model, otherwise the policy goal ("cheapest" | … | "balanced").
  goal: string;
  // Human-readable explanation surfaced in request logs.
  reason: string;
}

export async function resolveRoute(args: {
  orgId: string;
  // The feature tag from the request (metadata.feature). Undefined → use the
  // org's Default Routing Policy.
  feature?: string;
  // Raw request messages. The prompt-token estimate is derived from these only
  // when the resolved policy has an Input-Token rule (see below) — computing it
  // unconditionally would JSON.stringify a potentially large body for nothing.
  messages: unknown;
  // Scoped request logger for the detailed routing trace. Optional so non-route
  // callers/tests need none.
  log?: StepLogger;
}): Promise<RoutingDecision> {
  const { orgId, feature, messages } = args;
  const log = args.log ?? createLogger();

  // Both reads are independent — fetch in parallel to halve cold-cache latency.
  const [configured, policies] = await Promise.all([
    getConfiguredProviders(orgId),
    getActivePolicies(orgId),
  ]);

  // Candidate set: models whose provider the org has a key for, so we never
  // resolve to a provider it can't call. If the org has no keys configured,
  // fall back to the full catalog — the normal missing-key preflight still
  // surfaces downstream rather than failing here.
  let candidateSource: "configured" | "catalog_fallback" =
    configured.length > 0 ? "configured" : "catalog_fallback";
  let candidates =
    configured.length > 0
      ? MODEL_CATALOG.filter((e) => configured.includes(e.provider))
      : MODEL_CATALOG;
  // Defensive: a configured provider with no catalog entry could empty the
  // candidate set, and the goal-ranking reduces below assume it's non-empty.
  if (candidates.length === 0) {
    candidates = MODEL_CATALOG;
    candidateSource = "catalog_fallback";
  }
  const allowedProviders: ProviderId[] | null =
    configured.length > 0 ? configured : null;

  // 1. Resolve the policy: feature policy → org default → hardcoded default.
  const featurePolicy =
    feature !== undefined
      ? policies.find((p) => p.feature === feature) ?? null
      : null;
  const defaultPolicy = policies.find((p) => p.is_default) ?? null;
  const policy: PolicySettings = featurePolicy ?? defaultPolicy ?? HARDCODED_DEFAULT;
  const policySource: PolicySource = featurePolicy
    ? "feature"
    : defaultPolicy
      ? "default"
      : "hardcoded";

  log.info("routing", "Auto routing — policy resolved", {
    candidates: candidates.length,
    source: candidateSource,
    configuredProviders: configured.join(",") || "none",
    feature: feature ?? null,
    policy: policySource,
    goal: policy.goal,
  });

  // 2. Required Capabilities — hard filter. Fail open if it empties the set so a
  // misconfigured policy degrades to goal ranking instead of erroring.
  const required = policy.required_capabilities ?? [];
  if (required.length > 0) {
    const capable = candidates.filter((e) => hasCapabilities(e, required));
    if (capable.length === 0) {
      log.warn("routing", "No candidate meets required capabilities — ignoring filter", {
        required: required.join(","),
        candidates: candidates.length,
      });
    } else {
      candidates = capable;
    }
  }

  // 3. Input-Token rule — pin a specific model when the estimated prompt size
  // matches (overrides goal ranking). Only estimate tokens when a rule exists.
  if (policy.input_token) {
    const promptTokens = estimatePromptTokens(messages);
    const pin = matchInputTokenRule(policy.input_token, promptTokens, allowedProviders, log);
    log.info("routing", "Evaluating input-token rule", {
      operator: policy.input_token.operator,
      threshold: policy.input_token.value,
      promptTokens,
      matched: pin !== null,
    });
    if (pin) {
      log.info("routing", "Resolved by input-token rule", {
        provider: pin.provider,
        model: pin.model,
      });
      return pin;
    }
  }

  // 4. Soft preference narrowing — Preferred Providers, then Preferred Models.
  // Each applies only when it leaves at least one candidate, else it's ignored.
  candidates = narrowByPreference(
    candidates,
    (e) => (policy.preferred_providers ?? []).includes(e.provider),
    policy.preferred_providers ?? [],
    "preferred providers",
    log,
  );
  candidates = narrowByPreference(
    candidates,
    (e) => (policy.preferred_models ?? []).includes(e.model),
    policy.preferred_models ?? [],
    "preferred models",
    log,
  );

  // 5. Rank survivors by the policy goal.
  const isHardcoded = policySource === "hardcoded";
  log.info("routing", "Ranking by goal", {
    goal: policy.goal,
    candidates: candidates.length,
    policy: policySource,
  });
  return pickByGoal(candidates, policy.goal, isHardcoded, log);
}

// The subset of a policy the engine reads — satisfied by both a DB policy row
// and the HARDCODED_DEFAULT.
type PolicySettings = Pick<
  FeatureRoutingPolicy,
  | "goal"
  | "required_capabilities"
  | "preferred_providers"
  | "preferred_models"
  | "input_token"
>;

type PolicySource = "feature" | "default" | "hardcoded";

// Narrow candidates to those matching a preference list, but only when the list
// is non-empty AND the narrowing keeps at least one candidate. Otherwise the
// preference is treated as a soft hint and ignored (matches V1's fail-open).
function narrowByPreference(
  candidates: CatalogEntry[],
  matches: (e: CatalogEntry) => boolean,
  list: readonly unknown[],
  label: string,
  log: StepLogger,
): CatalogEntry[] {
  if (list.length === 0) return candidates;
  const narrowed = candidates.filter(matches);
  if (narrowed.length === 0) {
    log.info("routing", `No candidate matched ${label} — preference ignored`, {
      candidates: candidates.length,
    });
    return candidates;
  }
  return narrowed;
}

// Evaluate the policy's Input-Token rule. Returns a pinned decision when the
// estimate matches the operator/threshold AND the action model exists in the
// catalog and resolves to a configured provider; else null (fall through to
// goal ranking). Mirrors the V1 prompt_tokens rule + stale-rule skipping.
function matchInputTokenRule(
  rule: PolicyInputTokenRule,
  promptTokens: number,
  allowedProviders: ProviderId[] | null,
  log: StepLogger,
): RoutingDecision | null {
  if (!compareTokens(promptTokens, rule.operator, rule.value)) return null;

  const { model, provider } = rule.action;
  const entry = provider
    ? getCatalogEntry(provider, model)
    : MODEL_CATALOG.find((e) => e.model === model);
  if (!entry) {
    log.warn("routing", "Input-token rule matched but skipped — model not in catalog", {
      model: provider ? `${provider}/${model}` : model,
    });
    return null;
  }
  if (allowedProviders && !allowedProviders.includes(entry.provider)) {
    log.warn("routing", "Input-token rule matched but skipped — provider not configured", {
      provider: entry.provider,
      model: entry.model,
    });
    return null;
  }
  return {
    provider: entry.provider,
    model: entry.model,
    goal: "input_token",
    reason: `matched input-token rule: prompt_tokens ${rule.operator} ${rule.value}`,
  };
}

function compareTokens(actual: number, operator: PolicyInputTokenRule["operator"], target: number): boolean {
  if (!Number.isFinite(target)) return false;
  switch (operator) {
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
