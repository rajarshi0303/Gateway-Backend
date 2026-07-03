import { supabase } from "../config/supabase";
import { createLogger } from "../lib/logger";
import { isValidSampleRate, type HallucinationConfig } from "../hallucination/types";

const log = createLogger();

// Per-org Hallucination Detection config. `getActiveHallucinationConfig` is read
// on every proxied request, so it's cached in-memory with a short TTL (same
// pattern as org-settings.service.ts / guardrails.service.ts). A config change
// takes effect within CACHE_TTL_MS, and immediately on write (upsert invalidates).
const CACHE_TTL_MS = 60_000;

// Cached value is the active config, or null when detection is off for the org
// (no row or master toggle off). null lets the proxy route skip the feature
// entirely — the zero-overhead path.
const activeCache = new Map<
  string,
  { value: HallucinationConfig | null; expiresAt: number }
>();

function invalidateActiveHallucination(orgId: string): void {
  activeCache.delete(orgId);
}

/**
 * Hot path. Returns the org's active Hallucination Detection config, or null
 * when disabled. Fails CLOSED (returns null) on any lookup error and logs — a
 * transient DB blip must never turn detection on unexpectedly, and it must never
 * hard-fail a proxied request. Errors are not cached so the next request retries.
 */
export async function getActiveHallucinationConfig(
  orgId: string,
): Promise<HallucinationConfig | null> {
  const cached = activeCache.get(orgId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const { data, error } = await supabase
    .from("org_hallucination_settings")
    .select("enabled, sample_rate")
    .eq("clerk_org_id", orgId)
    .maybeSingle();

  if (error) {
    log.error("hallucination", "Failed to read org_hallucination_settings", {
      error: error.message,
    });
    return null;
  }

  let value: HallucinationConfig | null = null;
  if (data?.enabled === true && isValidSampleRate(data.sample_rate)) {
    value = { enabled: true, sampleRate: data.sample_rate };
  }

  activeCache.set(orgId, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
}

export interface HallucinationSettings {
  enabled: boolean;
  sampleRate: number;
}

const DEFAULT_SAMPLE_RATE: number = 10;

// Full settings for the dashboard (CRUD read). Returns defaults when no row exists.
export async function getHallucinationSettings(
  orgId: string,
  signal?: AbortSignal,
): Promise<HallucinationSettings> {
  const query = supabase
    .from("org_hallucination_settings")
    .select("enabled, sample_rate")
    .eq("clerk_org_id", orgId);

  const { data, error } = await (signal ? query.abortSignal(signal) : query).maybeSingle();
  if (error) throw error;
  if (!data) return { enabled: false, sampleRate: DEFAULT_SAMPLE_RATE };

  return {
    enabled: data.enabled === true,
    sampleRate: isValidSampleRate(data.sample_rate) ? data.sample_rate : DEFAULT_SAMPLE_RATE,
  };
}

export async function upsertHallucinationSettings(params: {
  orgId: string;
  userId: string;
  enabled: boolean;
  sampleRate: number;
  signal?: AbortSignal;
}): Promise<HallucinationSettings> {
  const query = supabase
    .from("org_hallucination_settings")
    .upsert(
      {
        clerk_org_id: params.orgId,
        created_by: params.userId,
        enabled: params.enabled,
        sample_rate: params.sampleRate,
      },
      { onConflict: "clerk_org_id" },
    )
    .select("enabled, sample_rate");

  const { data, error } = await (
    params.signal ? query.abortSignal(params.signal) : query
  ).single();

  if (error) throw error;
  // Config changed — drop the hot-path cache so it takes effect immediately.
  invalidateActiveHallucination(params.orgId);

  return {
    enabled: data.enabled === true,
    sampleRate: isValidSampleRate(data.sample_rate) ? data.sample_rate : DEFAULT_SAMPLE_RATE,
  };
}
