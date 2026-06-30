// Centralized model catalog — the single source of truth for intelligent
// routing (`model: "auto"`). The routing engine ranks models using this metadata
// instead of any hardcoded model names, so adding a model/provider is a data
// change here (plus a matching adapter + pricing entry), never a logic change.
//
// What lives here vs elsewhere:
//   - Cost is NOT stored here. It's read from src/lib/pricing.ts (the billing
//     source of truth) via `costScorePer1K` below, so routing and billing can
//     never drift. A model with no pricing entry has a null cost score and is
//     skipped by cost-sensitive goals (cheapest / balanced).
//   - `model` MUST match a pricing.ts key AND be claimed by the provider's
//     adapter.resolveModel(), or routing to it will fail downstream.
//
// avgLatencyMs and qualityScore are hand-curated, representative values — keep
// them roughly current as providers ship new models. They're only used for
// RELATIVE ranking within a goal, so approximate figures are fine.
import type { ProviderId } from "../providers/types";
import { getModelPricingSync } from "../services/pricing.service";

// Routing optimization goals — the way a feature policy ranks candidate models
// once required capabilities and provider/model preferences have been applied.
// Lives here (the routing domain's source of truth) so the engine and the
// routing-policies route validation share one definition.
export const ROUTING_GOALS = [
  "cheapest",
  "fastest",
  "best_quality",
  "balanced",
] as const;

export type RoutingGoal = (typeof ROUTING_GOALS)[number];

export interface ModelCapabilities {
  reasoning: boolean;
  coding: boolean;
  vision: boolean;
  tools: boolean;
}

// Capability keys a policy can require (the keys of ModelCapabilities).
export const CAPABILITY_KEYS = [
  "reasoning",
  "coding",
  "vision",
  "tools",
] as const;

export type CapabilityKey = (typeof CAPABILITY_KEYS)[number];

export interface CatalogEntry {
  provider: ProviderId;
  // Canonical model name — must match a pricing.ts key and adapter.resolveModel().
  model: string;
  // Representative steady-state latency in ms (relative ranking only).
  avgLatencyMs: number;
  // Hand-curated quality rank, 0–100 (relative ranking only).
  qualityScore: number;
  contextWindow: number;
  capabilities: ModelCapabilities;
}

// Representative subset of the models priced in src/lib/pricing.ts. Not every
// dated variant — routing only needs distinct cost/latency/quality tiers.
export const MODEL_CATALOG: CatalogEntry[] = [
  // --- OpenAI ---
  {
    provider: "openai",
    model: "gpt-5.5",
    avgLatencyMs: 9000,
    qualityScore: 97,
    contextWindow: 400_000,
    capabilities: { reasoning: true, coding: true, vision: true, tools: true },
  },
  {
    provider: "openai",
    model: "gpt-5.4",
    avgLatencyMs: 7000,
    qualityScore: 93,
    contextWindow: 400_000,
    capabilities: { reasoning: true, coding: true, vision: true, tools: true },
  },
  {
    provider: "openai",
    model: "gpt-5.4-mini",
    avgLatencyMs: 4000,
    qualityScore: 84,
    contextWindow: 400_000,
    capabilities: { reasoning: true, coding: true, vision: true, tools: true },
  },
  {
    provider: "openai",
    model: "gpt-5.4-nano",
    avgLatencyMs: 2000,
    qualityScore: 72,
    contextWindow: 400_000,
    capabilities: { reasoning: false, coding: true, vision: true, tools: true },
  },
  {
    provider: "openai",
    model: "gpt-4o",
    avgLatencyMs: 3500,
    qualityScore: 82,
    contextWindow: 128_000,
    capabilities: { reasoning: false, coding: true, vision: true, tools: true },
  },
  {
    provider: "openai",
    model: "gpt-4o-mini",
    avgLatencyMs: 2200,
    qualityScore: 70,
    contextWindow: 128_000,
    capabilities: { reasoning: false, coding: true, vision: true, tools: true },
  },
  {
    provider: "openai",
    model: "o3",
    avgLatencyMs: 12000,
    qualityScore: 92,
    contextWindow: 200_000,
    capabilities: { reasoning: true, coding: true, vision: true, tools: true },
  },
  {
    provider: "openai",
    model: "o4-mini",
    avgLatencyMs: 6000,
    qualityScore: 85,
    contextWindow: 200_000,
    capabilities: { reasoning: true, coding: true, vision: false, tools: true },
  },

  // --- Anthropic ---
  {
    provider: "anthropic",
    model: "claude-opus-4-8",
    avgLatencyMs: 9000,
    qualityScore: 96,
    contextWindow: 200_000,
    capabilities: { reasoning: true, coding: true, vision: true, tools: true },
  },
  {
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    avgLatencyMs: 5000,
    qualityScore: 89,
    contextWindow: 200_000,
    capabilities: { reasoning: true, coding: true, vision: true, tools: true },
  },
  {
    provider: "anthropic",
    model: "claude-haiku-4-5",
    avgLatencyMs: 2500,
    qualityScore: 76,
    contextWindow: 200_000,
    capabilities: { reasoning: false, coding: true, vision: true, tools: true },
  },
  {
    provider: "anthropic",
    model: "claude-fable-5",
    avgLatencyMs: 8000,
    qualityScore: 94,
    contextWindow: 200_000,
    capabilities: { reasoning: true, coding: true, vision: true, tools: true },
  },
];

export function getCatalogEntry(
  provider: string,
  model: string,
): CatalogEntry | undefined {
  return MODEL_CATALOG.find((e) => e.provider === provider && e.model === model);
}

// True when `model` exists in the catalog under any provider. Used to validate
// policy preferred-models and input-token actions at create time.
export function isCatalogModel(model: string): boolean {
  return MODEL_CATALOG.some((e) => e.model === model);
}

// True when the entry supports every required capability. Used as the hard
// filter applied to candidates before goal ranking (an empty list matches all).
export function hasCapabilities(
  entry: CatalogEntry,
  required: readonly CapabilityKey[],
): boolean {
  return required.every((cap) => entry.capabilities[cap]);
}

// Comparable cost score for an entry: the USD cost of a fixed reference token
// mix (1K input + 1K output), read from the in-memory pricing cache. Lower is
// cheaper. Returns null when the model has no pricing entry (excluded from
// cost-sensitive ranking). The absolute value is meaningless — only the
// ordering between entries matters.
// Uses getModelPricingSync (cache-only, no DB I/O) because this is called from
// synchronous routing and route-handler map() contexts.
export function costScorePer1K(entry: CatalogEntry): number | null {
  const row = getModelPricingSync(entry.model);
  if (!row || row.input_cost_per_token === null || row.output_cost_per_token === null) {
    return null;
  }
  // 1K input + 1K output, no cache tokens — straightforward reference workload.
  return (row.input_cost_per_token + row.output_cost_per_token) * 1000;
}
