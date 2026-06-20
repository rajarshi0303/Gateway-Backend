import { supabase } from "../config/supabase";
import { createLogger } from "../lib/logger";

const log = createLogger();

export interface ModelPricingRow {
  model_name: string;
  provider: string;
  mode: string;
  input_cost_per_token: number | null;
  output_cost_per_token: number | null;
  cache_creation_input_token_cost: number | null;
  cache_read_input_token_cost: number | null;
  output_cost_per_reasoning_token: number | null;
  max_input_tokens: number | null;
  max_output_tokens: number | null;
  supports_prompt_caching: boolean;
  supports_reasoning: boolean;
}

// In-memory store: populated at startup, replaced atomically after each sync.
let pricingCache = new Map<string, ModelPricingRow>();

async function loadFromDb(): Promise<Map<string, ModelPricingRow>> {
  const { data, error } = await supabase
    .from("model_pricing")
    .select("*");

  if (error) throw error;

  const map = new Map<string, ModelPricingRow>();
  for (const row of data ?? []) {
    map.set(row.model_name, row as ModelPricingRow);
  }
  return map;
}

export async function loadPricingCache(): Promise<void> {
  log.info("pricing", "Loading pricing cache");
  try {
    pricingCache = await loadFromDb();
    log.info("pricing", "Pricing cache loaded", { models: pricingCache.size });
  } catch (err) {
    log.error("pricing", "Failed to load pricing cache", { error: err instanceof Error ? err.message : String(err) });
    // Non-fatal: server still starts; per-request lookups fall through to DB.
  }
}

export async function refreshPricingCache(): Promise<void> {
  log.info("pricing", "Refreshing pricing cache");
  const map = await loadFromDb();
  pricingCache = map;
  log.info("pricing", "Pricing cache refreshed", { models: pricingCache.size });
}

// Synchronous Map-only lookup — no DB fallback. Used by the routing engine
// where async is not viable. Returns null on cache miss (model excluded from
// cost-sensitive ranking), which degrades gracefully since routing pre-loads
// the cache at startup.
export function getModelPricingSync(modelName: string): ModelPricingRow | null {
  return pricingCache.get(modelName) ?? null;
}

export async function getModelPricing(modelName: string): Promise<ModelPricingRow | null> {
  // 1. In-memory hit — no DB I/O.
  const cached = pricingCache.get(modelName);
  if (cached) return cached;

  // 2. Cache miss — query DB and warm the cache for next time.
  log.info("pricing", "Cache miss", { model: modelName });
  try {
    const { data, error } = await supabase
      .from("model_pricing")
      .select("*")
      .eq("model_name", modelName)
      .single();

    if (error || !data) {
      log.warn("pricing", "No pricing found for model", { model: modelName });
      return null;
    }

    const row = data as ModelPricingRow;
    log.info("pricing", "DB fallback hit", { model: modelName });
    pricingCache.set(modelName, row);
    return row;
  } catch {
    log.warn("pricing", "No pricing found for model", { model: modelName });
    return null;
  }
}
