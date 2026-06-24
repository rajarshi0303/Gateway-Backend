import { supabase } from "../config/supabase";
import { createLogger } from "../lib/logger";
import { generateGatewayKey, hashGatewayKey } from "../lib/gateway-keys";

const log = createLogger();

export interface GatewayKeyMetadata {
  id: string;
  name: string;
  key_prefix: string;
  last4: string;
  created_at: string;
  last_used_at: string | null;
}

export interface CreatedGatewayKey extends GatewayKeyMetadata {
  key: string;
}

export async function createGatewayKey(params: {
  orgId: string;
  userId: string;
  name: string;
  signal?: AbortSignal;
}): Promise<CreatedGatewayKey> {
  const { raw, hash, prefix, last4 } = generateGatewayKey();

  const query = supabase
    .from("gateway_api_keys")
    .insert({
      clerk_org_id: params.orgId,
      name: params.name,
      key_hash: hash,
      key_prefix: prefix,
      last4,
      created_by: params.userId,
    })
    .select("id, name, key_prefix, last4, created_at, last_used_at");

  // .abortSignal() lives on the filter/transform builder, so apply it before .single().
  const { data, error } = await (params.signal ? query.abortSignal(params.signal) : query).single();

  if (error) throw error;
  return { ...(data as GatewayKeyMetadata), key: raw };
}

export async function listGatewayKeys(
  orgId: string,
  signal?: AbortSignal
): Promise<GatewayKeyMetadata[]> {
  const query = supabase
    .from("gateway_api_keys")
    .select("id, name, key_prefix, last4, created_at, last_used_at")
    .eq("clerk_org_id", orgId)
    .is("revoked_at", null)
    .order("created_at", { ascending: false });

  const { data, error } = await (signal ? query.abortSignal(signal) : query);

  if (error) throw error;
  return (data ?? []) as GatewayKeyMetadata[];
}

export async function revokeGatewayKey(params: {
  orgId: string;
  id: string;
  signal?: AbortSignal;
}): Promise<boolean> {
  const query = supabase
    .from("gateway_api_keys")
    .update({ revoked_at: new Date().toISOString() }, { count: "exact" })
    .eq("clerk_org_id", params.orgId)
    .eq("id", params.id)
    .is("revoked_at", null);

  const { error, count } = await (params.signal ? query.abortSignal(params.signal) : query);

  if (error) throw error;
  return (count ?? 0) > 0;
}

const LAST_USED_DEBOUNCE_MS = 60_000;

export async function lookupGatewayKey(
  raw: string,
): Promise<{ orgId: string; keyId: string } | null> {
  const hash = hashGatewayKey(raw);

  const { data, error } = await supabase
    .from("gateway_api_keys")
    .select("id, clerk_org_id, last_used_at")
    .eq("key_hash", hash)
    .is("revoked_at", null)
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;

  // Debounce: only bump last_used_at if it's stale (null or older than the window).
  // Avoids a write on every proxied call under sustained traffic.
  const lastUsedMs = data.last_used_at ? Date.parse(data.last_used_at) : 0;
  const stale = Number.isNaN(lastUsedMs) || Date.now() - lastUsedMs > LAST_USED_DEBOUNCE_MS;
  if (stale) {
    void supabase
      .from("gateway_api_keys")
      .update({ last_used_at: new Date().toISOString() })
      .eq("id", data.id)
      // Two-arg then: the second handler catches a transport-level rejection of
      // this detached promise. supabase-js normally surfaces failures via the
      // resolved {error}, but a thrown rejection would otherwise become an
      // unhandledRejection (process crash on Node >=15). This update is
      // fire-and-forget and must never crash the request path — match the
      // best-effort posture used for logRequestInBackground/recordSpend. (The
      // query builder is a PromiseLike, so `.catch` isn't available — hence the
      // onRejected argument here.)
      .then(
        ({ error: updateErr }) => {
          if (updateErr) {
            log.error("log", "Failed to update gateway_api_keys.last_used_at", { org: data.clerk_org_id, error: updateErr.message });
          }
        },
        (err) => {
          log.error("log", "Unexpected error updating gateway_api_keys.last_used_at", { org: data.clerk_org_id, error: err instanceof Error ? err.message : String(err) });
        },
      );
  }

  return { orgId: data.clerk_org_id, keyId: data.id };
}
