import { supabase } from "../config/supabase";
import { generateGatewayKey, hashGatewayKey } from "../lib/gateway-keys";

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
}): Promise<CreatedGatewayKey> {
  const { raw, hash, prefix, last4 } = generateGatewayKey();

  const { data, error } = await supabase
    .from("gateway_api_keys")
    .insert({
      clerk_org_id: params.orgId,
      name: params.name,
      key_hash: hash,
      key_prefix: prefix,
      last4,
      created_by: params.userId,
    })
    .select("id, name, key_prefix, last4, created_at, last_used_at")
    .single();

  if (error) throw error;
  return { ...(data as GatewayKeyMetadata), key: raw };
}

export async function listGatewayKeys(orgId: string): Promise<GatewayKeyMetadata[]> {
  const { data, error } = await supabase
    .from("gateway_api_keys")
    .select("id, name, key_prefix, last4, created_at, last_used_at")
    .eq("clerk_org_id", orgId)
    .is("revoked_at", null)
    .order("created_at", { ascending: false });

  if (error) throw error;
  return (data ?? []) as GatewayKeyMetadata[];
}

export async function revokeGatewayKey(params: {
  orgId: string;
  id: string;
}): Promise<boolean> {
  const { error, count } = await supabase
    .from("gateway_api_keys")
    .update({ revoked_at: new Date().toISOString() }, { count: "exact" })
    .eq("clerk_org_id", params.orgId)
    .eq("id", params.id)
    .is("revoked_at", null);

  if (error) throw error;
  return (count ?? 0) > 0;
}

export async function lookupGatewayKey(
  raw: string,
): Promise<{ orgId: string; keyId: string } | null> {
  const hash = hashGatewayKey(raw);

  const { data, error } = await supabase
    .from("gateway_api_keys")
    .select("id, clerk_org_id")
    .eq("key_hash", hash)
    .is("revoked_at", null)
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;

  // Bump last_used_at. Don't fail the request if this UPDATE fails.
  const { error: updateErr } = await supabase
    .from("gateway_api_keys")
    .update({ last_used_at: new Date().toISOString() })
    .eq("id", data.id);
  if (updateErr) {
    console.error("Failed to update gateway_api_keys.last_used_at:", updateErr);
  }

  return { orgId: data.clerk_org_id, keyId: data.id };
}
