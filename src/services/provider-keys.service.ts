import { supabase } from "../config/supabase";
import { decrypt, encrypt, makeKeyPreview } from "../lib/crypto";
import type { ProviderId } from "../providers/types";

// Kept as an alias for compatibility with the existing routes/schema.
// The DB-level CHECK constraint admits ('openai', 'anthropic') after migration
// 008. Add a new provider here only after a matching CHECK-widening migration.
export type ProviderName = ProviderId;

export interface SavedProviderKey {
  id: string;
  provider: ProviderName;
  key_preview: string;
  created_at: string;
  updated_at: string;
}

export async function upsertProviderKey(params: {
  orgId: string;
  userId: string;
  provider: ProviderName;
  apiKey: string;
  signal?: AbortSignal;
}): Promise<SavedProviderKey> {
  const { encrypted, iv, authTag } = encrypt(params.apiKey);

  const query = supabase
    .from("provider_keys")
    .upsert(
      {
        clerk_org_id: params.orgId,
        provider: params.provider,
        encrypted_key: encrypted,
        key_iv: iv,
        key_auth_tag: authTag,
        key_preview: makeKeyPreview(params.apiKey),
        created_by: params.userId,
      },
      { onConflict: "clerk_org_id,provider" }
    )
    .select("id, provider, key_preview, created_at, updated_at");

  // .abortSignal() lives on the filter/transform builder, so apply it before .single().
  const { data, error } = await (params.signal ? query.abortSignal(params.signal) : query).single();

  if (error) throw error;
  return data as SavedProviderKey;
}

export async function listProviderKeys(
  orgId: string,
  signal?: AbortSignal
): Promise<SavedProviderKey[]> {
  const query = supabase
    .from("provider_keys")
    .select("id, provider, key_preview, created_at, updated_at")
    .eq("clerk_org_id", orgId)
    .order("created_at", { ascending: false });

  const { data, error } = await (signal ? query.abortSignal(signal) : query);

  if (error) throw error;
  return (data ?? []) as SavedProviderKey[];
}

export async function deleteProviderKey(params: {
  orgId: string;
  provider: ProviderName;
  signal?: AbortSignal;
}): Promise<boolean> {
  const query = supabase
    .from("provider_keys")
    .delete({ count: "exact" })
    .eq("clerk_org_id", params.orgId)
    .eq("provider", params.provider);

  const { error, count } = await (params.signal ? query.abortSignal(params.signal) : query);

  if (error) throw error;
  return (count ?? 0) > 0;
}

export async function getDecryptedProviderKey(params: {
  orgId: string;
  provider: ProviderName;
}): Promise<string | null> {
  const { data, error } = await supabase
    .from("provider_keys")
    .select("encrypted_key, key_iv, key_auth_tag")
    .eq("clerk_org_id", params.orgId)
    .eq("provider", params.provider)
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;

  return decrypt({
    encrypted: data.encrypted_key,
    iv: data.key_iv,
    authTag: data.key_auth_tag,
  });
}
