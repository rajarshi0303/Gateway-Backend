import { supabase } from "../config/supabase";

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
  console.log("[pricing] Loading pricing cache...");
  try {
    pricingCache = await loadFromDb();
    console.log(`[pricing] Pricing cache loaded (${pricingCache.size} models)`);
  } catch (err) {
    console.error("[pricing] Failed to load pricing cache:", err);
    // Non-fatal: server still starts; per-request lookups fall through to DB.
  }
}

export async function refreshPricingCache(): Promise<void> {
  console.log("[pricing-sync] Refreshing pricing cache");
  const map = await loadFromDb();
  pricingCache = map;
  console.log(`[pricing-sync] Pricing cache refreshed (${pricingCache.size} models)`);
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
  console.log(`[pricing] Cache miss: ${modelName}`);
  try {
    const { data, error } = await supabase
      .from("model_pricing")
      .select("*")
      .eq("model_name", modelName)
      .single();

    if (error || !data) {
      console.log(`[pricing] No pricing found for model: ${modelName}`);
      return null;
    }

    const row = data as ModelPricingRow;
    console.log(`[pricing] DB fallback hit: ${modelName}`);
    pricingCache.set(modelName, row);
    return row;
  } catch {
    console.log(`[pricing] No pricing found for model: ${modelName}`);
    return null;
  }
}
