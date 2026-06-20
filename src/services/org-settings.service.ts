import { supabase } from "../config/supabase";
import type { ProviderId } from "../providers/types";
import { createLogger } from "../lib/logger";

const log = createLogger();

// Per-org `log_payloads` flag is read on every proxied request. Cache it
// in-memory with a short TTL to avoid a DB round-trip on the hot path (same
// spirit as the last_used_at debounce in gateway-keys.service.ts). A flag
// change therefore takes effect within CACHE_TTL_MS.
const CACHE_TTL_MS = 60_000;
const cache = new Map<string, { value: boolean; expiresAt: number }>();

/**
 * Whether the org has opted in to persisting full request/response payloads.
 * Fails closed: on any lookup error (or unknown org) returns false, so we never
 * store payloads when the flag can't be confirmed.
 */
export async function getOrgLogPayloads(orgId: string): Promise<boolean> {
  const cached = cache.get(orgId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const { data, error } = await supabase
    .from("organizations")
    .select("log_payloads")
    .eq("clerk_org_id", orgId)
    .maybeSingle();

  if (error) {
    // Don't cache failures — surface and fail closed so a transient DB blip
    // doesn't pin payload logging off for a full TTL.
    log.error("org", "Failed to read organizations.log_payloads", { error: error.message });
    return false;
  }

  const value = data?.log_payloads === true;
  cache.set(orgId, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
}

// Which providers the org has a key configured for. Read on the routing hot
// path (`model: "auto"`) so the engine only resolves to a provider the org can
// actually call. Cached with the same short TTL as log_payloads. Fails open to
// an empty list on a lookup error — the engine then falls back to the full
// catalog, and the normal missing-key preflight still surfaces downstream.
const providersCache = new Map<
  string,
  { value: ProviderId[]; expiresAt: number }
>();

export async function getConfiguredProviders(
  orgId: string,
): Promise<ProviderId[]> {
  const cached = providersCache.get(orgId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const { data, error } = await supabase
    .from("provider_keys")
    .select("provider")
    .eq("clerk_org_id", orgId);

  if (error) {
    // Don't cache failures. Fail open (empty) so a transient DB blip doesn't
    // pin routing to a stale provider set for a full TTL.
    log.error("org", "Failed to read configured providers", { error: error.message });
    return [];
  }

  const value = (data ?? []).map((row) => row.provider as ProviderId);
  providersCache.set(orgId, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
}
