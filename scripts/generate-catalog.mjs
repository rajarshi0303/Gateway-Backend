/**
 * Generator: builds MODEL_CATALOG (src/routing/catalog.ts) and the test pricing
 * fixture (src/test-helpers/catalog-pricing.ts) from the model_pricing table.
 *
 * Data source (in order):
 *   1. Supabase model_pricing — used when SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY
 *      are set (read from .env). No manual export needed.
 *   2. scripts/model-pricing-export.json — fallback when DB creds are absent.
 *
 * Run: npm run gen:catalog  (or: node scripts/generate-catalog.mjs)
 */
import { readFileSync, writeFileSync, existsSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { createClient } from "@supabase/supabase-js";
import "dotenv/config";

const __dirname = dirname(fileURLToPath(import.meta.url));

const REQUIRED_COLUMNS = [
  "model_name",
  "provider",
  "max_input_tokens",
  "supports_reasoning",
  "input_cost_per_token",
  "output_cost_per_token",
];

async function loadRows() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  // Preferred path: pull straight from the DB so there's no manual export to
  // keep in sync (and no missing-column surprises).
  if (url && key) {
    const supabase = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await supabase
      .from("model_pricing")
      .select(REQUIRED_COLUMNS.join(", "));
    if (error) {
      throw new Error(`Failed to read model_pricing from Supabase: ${error.message}`);
    }
    console.log(`Loaded ${data.length} rows from Supabase model_pricing`);
    return data;
  }

  // Fallback path: the hand-exported JSON.
  const jsonPath = join(__dirname, "model-pricing-export.json");
  if (!existsSync(jsonPath)) {
    throw new Error(
      "No SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY in env and no " +
        "scripts/model-pricing-export.json fallback found.",
    );
  }
  console.log("No Supabase creds in env — falling back to model-pricing-export.json");
  return JSON.parse(readFileSync(jsonPath, "utf8"));
}

const rows = await loadRows();

// Validate up front so a missing column fails with a clear message instead of a
// cryptic "missing pricing for <model>" halfway through (after catalog.ts has
// already been written).
if (!Array.isArray(rows) || rows.length === 0) {
  throw new Error("model_pricing source is empty or not an array");
}
const missing = REQUIRED_COLUMNS.filter((col) => !(col in rows[0]));
if (missing.length > 0) {
  throw new Error(
    `model_pricing source is missing column(s): ${missing.join(", ")}. ` +
      `If using the JSON fallback, re-export selecting: ${REQUIRED_COLUMNS.join(", ")}.`,
  );
}

// Only routable chat models belong in the catalog. Drop rows without a per-token
// price (e.g. tooling entries like `openai/container`) — a model with no price
// can't be cost-ranked and wouldn't be claimed by an adapter anyway.
const pricedRows = rows.filter(
  (r) => r.input_cost_per_token != null && r.output_cost_per_token != null,
);
const skipped = rows.length - pricedRows.length;
if (skipped > 0) {
  const names = rows
    .filter((r) => r.input_cost_per_token == null || r.output_cost_per_token == null)
    .map((r) => r.model_name);
  console.log(`Skipped ${skipped} unpriced row(s): ${names.join(", ")}`);
}

function tierMeta(model, provider, supportsReasoning) {
  const m = model.toLowerCase();
  let avgLatencyMs = 5000;
  let qualityScore = 75;
  let vision = true;
  let tools = true;
  const coding = true;
  const reasoning = supportsReasoning;

  if (provider === "openai") {
    if (m.includes("audio") || m.includes("realtime")) vision = false;
    if (m.startsWith("gpt-3.5") || m === "gpt-4-0314") tools = false;

    if (/gpt-5\.5/.test(m)) {
      avgLatencyMs = 9000;
      qualityScore = 97;
    } else if (/gpt-5\.4-nano/.test(m)) {
      avgLatencyMs = 2000;
      qualityScore = 72;
    } else if (/gpt-5\.4-mini/.test(m)) {
      avgLatencyMs = 4000;
      qualityScore = 84;
    } else if (/gpt-5\.4/.test(m)) {
      avgLatencyMs = 7000;
      qualityScore = 93;
    } else if (/gpt-5\.3/.test(m)) {
      avgLatencyMs = 8200;
      qualityScore = 92;
    } else if (/gpt-5\.2/.test(m)) {
      avgLatencyMs = 8000;
      qualityScore = 91;
    } else if (/gpt-5\.1/.test(m)) {
      avgLatencyMs = 8500;
      qualityScore = 90;
    } else if (/gpt-5-nano/.test(m)) {
      avgLatencyMs = 1800;
      qualityScore = 68;
    } else if (/gpt-5-mini/.test(m)) {
      avgLatencyMs = 3500;
      qualityScore = 80;
    } else if (/gpt-5/.test(m) || m === "chatgpt-4o-latest") {
      avgLatencyMs = 8500;
      qualityScore = 90;
    } else if (/gpt-4\.1-nano|ft:gpt-4\.1-nano/.test(m)) {
      avgLatencyMs = 1900;
      qualityScore = 71;
    } else if (/gpt-4\.1-mini|ft:gpt-4\.1-mini/.test(m)) {
      avgLatencyMs = 2500;
      qualityScore = 75;
    } else if (/gpt-4\.1|ft:gpt-4\.1/.test(m)) {
      avgLatencyMs = 3200;
      qualityScore = 80;
    } else if (/gpt-4o-mini|ft:gpt-4o-mini/.test(m)) {
      avgLatencyMs = 2200;
      qualityScore = 70;
    } else if (/gpt-4o|ft:gpt-4o/.test(m)) {
      avgLatencyMs = 3500;
      qualityScore = 82;
    } else if (/o4-mini|ft:o4-mini/.test(m)) {
      avgLatencyMs = 6000;
      qualityScore = 85;
      vision = false;
    } else if (/gpt-4-turbo|gpt-4-\d|gpt-4-preview/.test(m)) {
      avgLatencyMs = 4500;
      qualityScore = 78;
    } else if (m === "gpt-4" || m.startsWith("gpt-4-") || m.startsWith("ft:gpt-4")) {
      avgLatencyMs = 5000;
      qualityScore = 75;
    } else if (/gpt-3\.5|ft:gpt-3\.5/.test(m)) {
      avgLatencyMs = 3000;
      qualityScore = 55;
      vision = false;
    }
  } else if (provider === "anthropic") {
    if (/claude-opus-4-[678]/.test(m)) {
      avgLatencyMs = 9000;
      qualityScore = 96;
    } else if (/claude-opus-4-5/.test(m)) {
      avgLatencyMs = 8500;
      qualityScore = 95;
    } else if (/claude-opus|claude-4-opus|claude-3-opus/.test(m)) {
      avgLatencyMs = 10000;
      qualityScore = 94;
    } else if (/claude-fable/.test(m)) {
      avgLatencyMs = 8000;
      qualityScore = 94;
    } else if (/claude-sonnet|claude-3-5-sonnet|claude-3-7-sonnet|claude-4-sonnet/.test(m)) {
      avgLatencyMs = 5000;
      qualityScore = 89;
    } else if (/claude-haiku|claude-3-5-haiku|claude-3-haiku/.test(m)) {
      avgLatencyMs = 2500;
      qualityScore = 76;
    }
  }

  return { avgLatencyMs, qualityScore, vision, tools, coding, reasoning };
}

const entries = pricedRows
  .sort((a, b) => {
    if (a.provider !== b.provider) return a.provider.localeCompare(b.provider);
    return a.model_name.localeCompare(b.model_name);
  })
  .map((row) => {
    const meta = tierMeta(row.model_name, row.provider, row.supports_reasoning);
    return {
      provider: row.provider,
      model: row.model_name,
      avgLatencyMs: meta.avgLatencyMs,
      qualityScore: meta.qualityScore,
      contextWindow: row.max_input_tokens ?? 128_000,
      capabilities: {
        reasoning: meta.reasoning,
        coding: meta.coding,
        vision: meta.vision,
        tools: meta.tools,
      },
    };
  });

const lines = entries.map((e) => {
  const cap = e.capabilities;
  return `  {
    provider: "${e.provider}",
    model: ${JSON.stringify(e.model)},
    avgLatencyMs: ${e.avgLatencyMs},
    qualityScore: ${e.qualityScore},
    contextWindow: ${e.contextWindow},
    capabilities: { reasoning: ${cap.reasoning}, coding: ${cap.coding}, vision: ${cap.vision}, tools: ${cap.tools} },
  }`;
});

const header = `// Centralized model catalog — the single source of truth for intelligent
// routing (\`model: "auto"\`). The routing engine ranks models using this metadata
// instead of any hardcoded model names, so adding a model/provider is a data
// change here (plus a matching adapter + pricing entry), never a logic change.
//
// What lives here vs elsewhere:
//   - Cost is NOT stored here. It's read from the pricing table (synced from
//     LiteLLM) via \`costScorePer1K\` below, so routing and billing can never
//     drift. A model with no pricing entry has a null cost score and is skipped
//     by cost-sensitive goals (cheapest / balanced).
//   - \`model\` MUST match a \`model_pricing\` row AND be claimed by the provider's
//     \`adapter.resolveModel()\`, or routing to it will fail downstream.
//
// avgLatencyMs and qualityScore are hand-curated per tier (dated variants inherit
// their family's values). contextWindow and capabilities.reasoning are aligned
// with the synced \`model_pricing\` row (\`max_input_tokens\`,
// \`supports_reasoning\`); other capability flags are tier heuristics.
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
  // Canonical model name — must match a model_pricing row and adapter.resolveModel().
  model: string;
  // Representative steady-state latency in ms (relative ranking only).
  avgLatencyMs: number;
  // Hand-curated quality rank, 0–100 (relative ranking only).
  qualityScore: number;
  contextWindow: number;
  capabilities: ModelCapabilities;
}

// Full catalog aligned with every model in model_pricing (OpenAI + Anthropic).
export const MODEL_CATALOG: CatalogEntry[] = [
`;

const footer = `];

export function getCatalogEntry(
  provider: string,
  model: string,
): CatalogEntry | undefined {
  return MODEL_CATALOG.find((e) => e.provider === provider && e.model === model);
}

// True when \`model\` exists in the catalog under any provider. Used to validate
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
`;

const out = header + lines.join(",\n") + footer;
writeFileSync(join(__dirname, "../src/routing/catalog.ts"), out);

// Test fixture: per-token rates for every catalog model.
const pricingLines = entries.map((e) => {
  const row = rows.find((r) => r.model_name === e.model);
  const input = row?.input_cost_per_token;
  const output = row?.output_cost_per_token;
  if (input == null || output == null) {
    throw new Error(`missing pricing for ${e.model}`);
  }
  return `  ${JSON.stringify(e.model)}: [${input}, ${output}],`;
});
const pricingOut =
  "// Auto-generated from scripts/model-pricing-export.json — mirrors model_pricing rates.\n" +
  "export const CATALOG_PRICING: Record<string, [number, number]> = {\n" +
  pricingLines.join("\n") +
  "\n};\n";
writeFileSync(join(__dirname, "../src/test-helpers/catalog-pricing.ts"), pricingOut);

console.log(`Wrote ${entries.length} catalog entries`);
