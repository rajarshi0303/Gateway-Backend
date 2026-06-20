// Cost-Aware Routing (Budget-Aware Model Selection) — runs AFTER Intelligent
// Routing has picked a model and BEFORE the attempt list / provider call. When
// the picked model's estimated cost exceeds the org's max_cost_per_request limit,
// instead of letting the usage guardrail block the request, we pick the BEST
// model that still fits under the limit while preserving the request's needs.
//
// "Best" = a weighted blend of quality, cost, and latency (SELECTION_WEIGHTS
// below), not pure cost — a higher-quality model that's still within budget beats
// the absolute cheapest one. Scoring mirrors the engine's `pickBalanced`
// (relative min/max normalization) but with quality-leaning weights.
//
// Provider-agnostic by construction: it ranks MODEL_CATALOG entries by the same
// pricing source as Intelligent Routing and resolves nothing OpenAI/Anthropic-
// specific. It only re-pins the primary model (exactly like the routing engine),
// so fallbacks/retries downstream are unchanged.
//
// Design contract: if the original model already fits, OR no candidate qualifies,
// it returns the selection UNCHANGED (changed:false). In the no-candidate case
// the existing max_cost_per_request guardrail then blocks exactly as before.
import type { OpenAIShapedRequest, ProviderId } from "../providers/types";
import { MODEL_CATALOG, getCatalogEntry, type CatalogEntry } from "./catalog";
import { estimatePromptTokens } from "./estimate-tokens";
import { estimateRequestCostUsd } from "../lib/cost-estimate";
import { getConfiguredProviders } from "../services/org-settings.service";
import type { StepLogger } from "../lib/logger";
import { createLogger } from "../lib/logger";

export interface CostAwareInput {
  orgId: string;
  // Intelligent Routing's pick. `model` is the canonical/catalog model name.
  selected: { provider: ProviderId; model: string };
  body: OpenAIShapedRequest;
  content: unknown; // cleanBody.messages (already PII-masked if applicable)
  limitUsd: number;
  // Optional configured override; when omitted candidates derive from the catalog.
  candidates?: string[];
  // Scoped request logger for the detailed cost-aware trace. Optional so
  // non-route callers/tests need not supply one.
  log?: StepLogger;
}

export interface CostAwareResult {
  provider: ProviderId;
  model: string;
  changed: boolean;
  // Appended to routing_reason when a swap occurs (logging / response surfacing).
  reason: string;
}

// Capabilities the request requires; a candidate must satisfy all of them or it
// would break the request (e.g. downgrading to a non-vision model for an image
// prompt). Detected structurally from the OpenAI-shaped body.
interface RequiredCapabilities {
  vision: boolean;
  tools: boolean;
}

function requiredCapabilities(body: OpenAIShapedRequest): RequiredCapabilities {
  const b = body as Record<string, unknown>;
  const tools =
    (Array.isArray(b.tools) && b.tools.length > 0) ||
    (Array.isArray(b.functions) && b.functions.length > 0);

  let vision = false;
  const messages = b.messages;
  if (Array.isArray(messages)) {
    for (const m of messages) {
      const content = (m as { content?: unknown })?.content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        const type = (part as { type?: unknown })?.type;
        // OpenAI uses "image_url"; the Responses-style "input_image" is also vision.
        if (type === "image_url" || type === "input_image") {
          vision = true;
          break;
        }
      }
      if (vision) break;
    }
  }
  return { vision, tools };
}

function satisfies(entry: CatalogEntry, need: RequiredCapabilities): boolean {
  if (need.vision && !entry.capabilities.vision) return false;
  if (need.tools && !entry.capabilities.tools) return false;
  return true;
}

export async function selectCostAwareModel(
  input: CostAwareInput,
): Promise<CostAwareResult> {
  const { selected, body, content, limitUsd } = input;
  const log = input.log ?? createLogger();

  const unchanged: CostAwareResult = {
    provider: selected.provider,
    model: selected.model,
    changed: false,
    reason: "",
  };

  // 1. If the picked model already fits, do nothing (the common path). Unknown
  //    pricing (null) means we can't estimate — leave it to the guardrail, which
  //    fails open in that case anyway.
  const selectedCost = await estimateRequestCostUsd({
    provider: selected.provider,
    model: selected.model,
    body,
    content,
  });
  if (selectedCost === null) {
    log.info("cost-routing", "Selected model unpriced — deferring to guardrail", {
      model: selected.model,
    });
    return unchanged;
  }
  if (selectedCost <= limitUsd) {
    log.info("cost-routing", "Selected model within cost limit", {
      model: selected.model,
      estUsd: selectedCost,
      limitUsd,
    });
    return unchanged;
  }
  log.info("cost-routing", "Selected model over cost limit — searching cheaper candidates", {
    model: selected.model,
    estUsd: selectedCost,
    limitUsd,
  });

  // 2. Build the candidate set, restricted to providers the org can actually call.
  const configured = await getConfiguredProviders(input.orgId);
  const allowed = (p: ProviderId) =>
    configured.length === 0 || configured.includes(p);

  let candidates: CatalogEntry[];
  if (input.candidates && input.candidates.length > 0) {
    // Configured override: map names → catalog entries, skipping unknown/stale
    // (mirrors how routing rules skip stale action models).
    candidates = input.candidates
      .map((m) => MODEL_CATALOG.find((e) => e.model === m))
      .filter((e): e is CatalogEntry => e !== undefined && allowed(e.provider));
  } else {
    candidates = MODEL_CATALOG.filter((e) => allowed(e.provider));
  }

  // 3. Drop the already-picked model and any candidate that can't serve the
  //    request (capability or context-window shortfall).
  const need = requiredCapabilities(body);
  const inputTokens = estimatePromptTokens(content);
  candidates = candidates.filter(
    (e) =>
      e.model !== selected.model &&
      satisfies(e, need) &&
      inputTokens <= e.contextWindow,
  );
  log.info("cost-routing", "Capability-filtered candidates", {
    remaining: candidates.length,
    needVision: need.vision,
    needTools: need.tools,
    inputTokens,
  });

  // 4. Estimate each candidate's actual cost; keep those within the limit. Skip
  //    candidates with unknown pricing (null).
  const qualifying: Candidate[] = [];
  for (const entry of candidates) {
    const cost = await estimateRequestCostUsd({
      provider: entry.provider,
      model: entry.model,
      body,
      content,
    });
    if (cost === null || cost > limitUsd) continue;
    qualifying.push({ entry, cost });
  }

  if (qualifying.length === 0) {
    log.warn("cost-routing", "No candidate fits cost limit — guardrail will block", {
      limitUsd,
      consideredCandidates: candidates.length,
    });
    return unchanged; // none fit → guardrail blocks.
  }
  log.info("cost-routing", "In-budget candidates found", {
    qualifying: qualifying.length,
    limitUsd,
  });

  // 5. Among the in-budget candidates, pick the best value (weighted quality /
  //    cost / latency), not the absolute cheapest.
  const best = pickBestValue(qualifying);
  log.info("cost-routing", "Best-value candidate selected", {
    provider: best.entry.provider,
    model: best.entry.model,
    estUsd: best.cost,
    qualityScore: best.entry.qualityScore,
  });

  return {
    provider: best.entry.provider,
    model: best.entry.model,
    changed: true,
    reason: `cost-aware: switched ${selected.model} ($${selectedCost.toFixed(
      6,
    )}) → ${best.entry.model} (q${best.entry.qualityScore}, $${best.cost.toFixed(
      6,
    )} ≤ limit $${limitUsd})`,
  };
}

interface Candidate {
  entry: CatalogEntry;
  cost: number;
}

// Quality-leaning weights. Quality intentionally exceeds cost + latency combined
// so a better model that still fits the budget wins over a cheaper/faster one.
// Sum is 1; only relative magnitude matters. Tune here.
const SELECTION_WEIGHTS = { quality: 0.6, cost: 0.25, latency: 0.15 };

// Rank in-budget candidates by a weighted blend of quality, cost, and latency.
// Mirrors the engine's `pickBalanced` normalization (relative min/max across the
// set; lower cost/latency and higher quality score better) but with weights
// instead of equal thirds. A uniform metric contributes 0 to every candidate, so
// it drops out of differentiation rather than dividing by zero.
function pickBestValue(qualifying: Candidate[]): Candidate {
  if (qualifying.length === 1) return qualifying[0];

  const costs = qualifying.map((c) => c.cost);
  const latencies = qualifying.map((c) => c.entry.avgLatencyMs);
  const qualities = qualifying.map((c) => c.entry.qualityScore);

  const minCost = Math.min(...costs);
  const maxCost = Math.max(...costs);
  const minLat = Math.min(...latencies);
  const maxLat = Math.max(...latencies);
  const minQual = Math.min(...qualities);
  const maxQual = Math.max(...qualities);

  const norm = (v: number, lo: number, hi: number) =>
    hi === lo ? 0 : (v - lo) / (hi - lo);

  let best = qualifying[0];
  let bestScore = -Infinity;
  for (const candidate of qualifying) {
    const costScore = 1 - norm(candidate.cost, minCost, maxCost); // cheaper better
    const latScore = 1 - norm(candidate.entry.avgLatencyMs, minLat, maxLat); // faster better
    const qualScore = norm(candidate.entry.qualityScore, minQual, maxQual); // higher better
    const score =
      SELECTION_WEIGHTS.quality * qualScore +
      SELECTION_WEIGHTS.cost * costScore +
      SELECTION_WEIGHTS.latency * latScore;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best;
}
