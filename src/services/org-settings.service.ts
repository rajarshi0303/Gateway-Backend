import { supabase } from "../config/supabase";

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
    console.error("Failed to read organizations.log_payloads:", error);
    return false;
  }

  const value = data?.log_payloads === true;
  cache.set(orgId, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
}
