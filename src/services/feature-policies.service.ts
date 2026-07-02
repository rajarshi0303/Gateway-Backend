import { supabase } from "../config/supabase";
import type { ProviderId } from "../providers/types";
import type { CapabilityKey, RoutingGoal } from "../routing/catalog";
import { createLogger } from "../lib/logger";

const log = createLogger();

// Feature Routing Policies (Intelligent Routing V2). Exactly one policy per
// feature per org, plus an optional org Default Routing Policy (feature = null,
// is_default = true). The engine reads the active set via the cached
// getActivePolicies below; the dashboard manages them through the CRUD here.

export type PolicyOperator = "eq" | "gt" | "gte" | "lt" | "lte";

// Migrated Input-Token routing: when the estimated prompt size matches, pin a
// specific model (overrides goal ranking). Preserves the V1 prompt_tokens rule.
export interface PolicyInputTokenRule {
  operator: PolicyOperator;
  value: number;
  action: {
    // Catalog model name; provider derived from the catalog when omitted.
    model: string;
    provider?: ProviderId;
  };
}

export interface FeatureRoutingPolicy {
  id: string;
  // The feature this policy routes; null on the org's Default Routing Policy.
  feature: string | null;
  is_default: boolean;
  goal: RoutingGoal;
  required_capabilities: CapabilityKey[];
  preferred_providers: ProviderId[];
  preferred_models: string[];
  input_token: PolicyInputTokenRule | null;
  // Catalog model name this policy always routes to, skipping the rest of the
  // pipeline, when the org has a connected key for its provider. Null = no pin.
  pinned_model: string | null;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

// Fields the dashboard can set/change on a policy.
export interface PolicyInput {
  feature: string | null;
  is_default: boolean;
  goal: RoutingGoal;
  required_capabilities: CapabilityKey[];
  preferred_providers: ProviderId[];
  preferred_models: string[];
  input_token: PolicyInputTokenRule | null;
  pinned_model: string | null;
  enabled: boolean;
}

const SELECT_COLS =
  "id, feature, is_default, goal, required_capabilities, preferred_providers, preferred_models, input_token, pinned_model, enabled, created_at, updated_at";

export async function listPolicies(
  orgId: string,
  signal?: AbortSignal,
): Promise<FeatureRoutingPolicy[]> {
  const query = supabase
    .from("feature_routing_policies")
    .select(SELECT_COLS)
    .eq("clerk_org_id", orgId)
    // Default policy first, then newest features.
    .order("is_default", { ascending: false })
    .order("created_at", { ascending: false });

  const { data, error } = await (signal ? query.abortSignal(signal) : query);

  if (error) throw error;
  return (data ?? []) as FeatureRoutingPolicy[];
}

export async function createPolicy(params: {
  orgId: string;
  userId: string;
  input: PolicyInput;
  signal?: AbortSignal;
}): Promise<FeatureRoutingPolicy> {
  const query = supabase
    .from("feature_routing_policies")
    .insert({ clerk_org_id: params.orgId, created_by: params.userId, ...params.input })
    .select(SELECT_COLS);

  const { data, error } = await (
    params.signal ? query.abortSignal(params.signal) : query
  ).single();

  if (error) throw error;
  invalidateActivePolicies(params.orgId);
  return data as FeatureRoutingPolicy;
}

export async function updatePolicy(params: {
  orgId: string;
  id: string;
  input: PolicyInput;
  signal?: AbortSignal;
}): Promise<FeatureRoutingPolicy | null> {
  const query = supabase
    .from("feature_routing_policies")
    .update({ ...params.input, updated_at: new Date().toISOString() })
    .eq("clerk_org_id", params.orgId)
    .eq("id", params.id)
    .select(SELECT_COLS);

  const { data, error } = await (
    params.signal ? query.abortSignal(params.signal) : query
  ).maybeSingle();

  if (error) throw error;
  invalidateActivePolicies(params.orgId);
  return (data as FeatureRoutingPolicy | null) ?? null;
}

export async function deletePolicy(params: {
  orgId: string;
  id: string;
  signal?: AbortSignal;
}): Promise<boolean> {
  const query = supabase
    .from("feature_routing_policies")
    .delete({ count: "exact" })
    .eq("clerk_org_id", params.orgId)
    .eq("id", params.id);

  const { error, count } = await (
    params.signal ? query.abortSignal(params.signal) : query
  );

  if (error) throw error;
  invalidateActivePolicies(params.orgId);
  return (count ?? 0) > 0;
}

// Cached active-policy read for the routing hot path. Mirrors the 60s-TTL
// pattern in org-settings.service.ts. Returns
// ENABLED policies; fails open to an empty list so a DB blip degrades to the
// hardcoded balanced default rather than erroring the request.
const CACHE_TTL_MS = 60_000;
const activeCache = new Map<
  string,
  { value: FeatureRoutingPolicy[]; expiresAt: number }
>();

function invalidateActivePolicies(orgId: string): void {
  activeCache.delete(orgId);
}

export async function getActivePolicies(
  orgId: string,
): Promise<FeatureRoutingPolicy[]> {
  const cached = activeCache.get(orgId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const { data, error } = await supabase
    .from("feature_routing_policies")
    .select(SELECT_COLS)
    .eq("clerk_org_id", orgId)
    .eq("enabled", true);

  if (error) {
    log.error("routing", "Failed to read active routing policies", {
      error: error.message,
    });
    return [];
  }

  const value = (data ?? []) as FeatureRoutingPolicy[];
  activeCache.set(orgId, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
}
