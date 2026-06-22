import { supabase } from "../config/supabase";
import { env } from "../config/env";
import { fetchWithRetry } from "../lib/fetch-retry";
import { refreshPricingCache } from "./pricing.service";
import type { ModelPricingRow } from "./pricing.service";
import { createLogger } from "../lib/logger";

const log = createLogger();

const LITELLM_PRICING_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

const PROVIDERS_TO_SYNC = ["openai", "anthropic"];

// Shape of a single LiteLLM registry entry (only the fields we use).
interface LiteLLMEntry {
  litellm_provider?: string;
  mode?: string;
  input_cost_per_token?: number;
  output_cost_per_token?: number;
  cache_creation_input_token_cost?: number;
  cache_read_input_token_cost?: number;
  output_cost_per_reasoning_token?: number;
  max_input_tokens?: number;
  max_output_tokens?: number;
  supports_prompt_caching?: boolean;
  supports_reasoning?: boolean;
}

export interface PriceChange {
  model: string;
  field: "input_cost_per_token" | "output_cost_per_token";
  old_value: number;
  new_value: number;
  change_pct: number;
}

export interface SyncResult {
  status: "completed" | "failed";
  models_fetched: number;
  models_upserted: number;
  models_changed: number;
  changes: PriceChange[];
  high_changes: PriceChange[];
  duration_ms: number;
  error?: string;
}

function changePct(oldVal: number, newVal: number): number {
  if (oldVal === 0) return 0;
  return Math.abs((newVal - oldVal) / oldVal) * 100;
}

export async function runPricingSync(): Promise<SyncResult> {
  const startedAt = Date.now();
  log.info("pricing-sync", "Starting sync");

  // Insert a running sync log row so we can track it even if something blows up.
  const { data: logRow, error: logInsertError } = await supabase
    .from("pricing_sync_logs")
    .insert({ status: "running" })
    .select("id")
    .single();

  if (logInsertError || !logRow) {
    log.error("pricing-sync", "Failed to insert sync log row", { error: logInsertError?.message });
  }

  const syncLogId: string | null = logRow?.id ?? null;

  async function finalize(result: Omit<SyncResult, "duration_ms">): Promise<SyncResult> {
    const duration_ms = Date.now() - startedAt;
    if (syncLogId) {
      await supabase
        .from("pricing_sync_logs")
        .update({
          completed_at: new Date().toISOString(),
          models_fetched: result.models_fetched,
          models_upserted: result.models_upserted,
          models_changed: result.models_changed,
          changes: result.changes.length ? result.changes : null,
          high_changes: result.high_changes.length ? result.high_changes : null,
          status: result.status,
          error: result.error ?? null,
        })
        .eq("id", syncLogId);
    }
    if (result.status === "completed") {
      log.info("pricing-sync", "Completed", {
        durationMs: duration_ms,
        modelsFetched: result.models_fetched,
        modelsUpserted: result.models_upserted,
        modelsChanged: result.models_changed,
        highChanges: result.high_changes.length,
      });
    }
    return { ...result, duration_ms };
  }

  try {
    // Fetch the LiteLLM registry.
    const response = await fetchWithRetry(LITELLM_PRICING_URL, {});
    if (!response.ok) {
      throw new Error(`LiteLLM registry fetch failed: HTTP ${response.status}`);
    }

    const registry = (await response.json()) as Record<string, LiteLLMEntry>;

    // Filter to the providers and mode we support.
    const filtered = Object.entries(registry).filter(
      ([, entry]) =>
        entry.litellm_provider !== undefined &&
        PROVIDERS_TO_SYNC.includes(entry.litellm_provider) &&
        (entry.mode === "chat" || entry.mode === undefined),
    );

    // Load current DB rows for change detection (one query, all providers).
    const { data: existingRows } = await supabase
      .from("model_pricing")
      .select("model_name, input_cost_per_token, output_cost_per_token")
      .in("provider", PROVIDERS_TO_SYNC);

    const existingByModel = new Map<
      string,
      Pick<ModelPricingRow, "input_cost_per_token" | "output_cost_per_token">
    >();
    for (const row of existingRows ?? []) {
      existingByModel.set(row.model_name, row);
    }

    const threshold = env.PRICING_CHANGE_ALERT_THRESHOLD_PCT;
    const changes: PriceChange[] = [];
    const highChanges: PriceChange[] = [];

    // Build upsert payload and detect changes.
    const upsertRows = filtered.map(([modelName, entry]) => {
      const existing = existingByModel.get(modelName);

      if (existing) {
        // Check input cost change.
        if (
          existing.input_cost_per_token !== null &&
          entry.input_cost_per_token !== undefined &&
          existing.input_cost_per_token !== entry.input_cost_per_token
        ) {
          const pct = changePct(existing.input_cost_per_token, entry.input_cost_per_token);
          const change: PriceChange = {
            model: modelName,
            field: "input_cost_per_token",
            old_value: existing.input_cost_per_token,
            new_value: entry.input_cost_per_token,
            change_pct: Math.round(pct * 100) / 100,
          };
          changes.push(change);
          if (pct > threshold) {
            highChanges.push(change);
            log.warn("pricing-sync", "Input cost changed", {
              model: modelName,
              changePct: change.change_pct,
              oldValue: existing.input_cost_per_token,
              newValue: entry.input_cost_per_token,
            });
          }
        }

        // Check output cost change.
        if (
          existing.output_cost_per_token !== null &&
          entry.output_cost_per_token !== undefined &&
          existing.output_cost_per_token !== entry.output_cost_per_token
        ) {
          const pct = changePct(existing.output_cost_per_token, entry.output_cost_per_token);
          const change: PriceChange = {
            model: modelName,
            field: "output_cost_per_token",
            old_value: existing.output_cost_per_token,
            new_value: entry.output_cost_per_token,
            change_pct: Math.round(pct * 100) / 100,
          };
          changes.push(change);
          if (pct > threshold) {
            highChanges.push(change);
            log.warn("pricing-sync", "Output cost changed", {
              model: modelName,
              changePct: change.change_pct,
              oldValue: existing.output_cost_per_token,
              newValue: entry.output_cost_per_token,
            });
          }
        }
      }

      return {
        model_name: modelName,
        provider: entry.litellm_provider!,
        mode: entry.mode ?? "chat",
        input_cost_per_token: entry.input_cost_per_token ?? null,
        output_cost_per_token: entry.output_cost_per_token ?? null,
        cache_creation_input_token_cost: entry.cache_creation_input_token_cost ?? null,
        cache_read_input_token_cost: entry.cache_read_input_token_cost ?? null,
        output_cost_per_reasoning_token: entry.output_cost_per_reasoning_token ?? null,
        max_input_tokens: entry.max_input_tokens ?? null,
        max_output_tokens: entry.max_output_tokens ?? null,
        supports_prompt_caching: entry.supports_prompt_caching ?? false,
        supports_reasoning: entry.supports_reasoning ?? false,
        last_synced_at: new Date().toISOString(),
      };
    });

    // Upsert in batches of 500 to avoid hitting PostgREST request-size limits.
    const BATCH_SIZE = 500;
    for (let i = 0; i < upsertRows.length; i += BATCH_SIZE) {
      const batch = upsertRows.slice(i, i + BATCH_SIZE);
      const { error: upsertError } = await supabase
        .from("model_pricing")
        .upsert(batch, { onConflict: "model_name" });

      if (upsertError) throw upsertError;
    }

    // Refresh in-memory cache from the updated DB.
    await refreshPricingCache();

    return finalize({
      status: "completed",
      models_fetched: filtered.length,
      models_upserted: upsertRows.length,
      models_changed: changes.length,
      changes,
      high_changes: highChanges,
    });
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    log.error("pricing-sync", "Sync failed", { error: errorMsg });
    return finalize({
      status: "failed",
      models_fetched: 0,
      models_upserted: 0,
      models_changed: 0,
      changes: [],
      high_changes: [],
      error: errorMsg,
    });
  }
}
