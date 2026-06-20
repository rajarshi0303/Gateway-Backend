import { supabase } from "../config/supabase";
import type { ProviderId } from "../providers/types";
import { createLogger } from "../lib/logger";

const log = createLogger();

// Org-wide routing rules: declarative "IF condition THEN use model" overrides
// applied to `model: "auto"` requests, evaluated before any routing goal. Stored
// in the routing_rules table; the engine reads the active set via the cached
// getActiveRoutingRules below.

export type RuleField = "task" | "prompt_tokens";
export type RuleOperator = "eq" | "gt" | "gte" | "lt" | "lte";

export interface RuleCondition {
  field: RuleField;
  operator: RuleOperator;
  // string for task (only "eq" is meaningful), number for prompt_tokens.
  value: string | number;
}

export interface RuleAction {
  // Catalog model name the rule routes to. Provider is optional — the engine
  // derives it from the catalog when omitted.
  model: string;
  provider?: ProviderId;
}

export interface RoutingRule {
  id: string;
  enabled: boolean;
  // Lower runs first; first matching rule wins.
  priority: number;
  condition: RuleCondition;
  action: RuleAction;
  created_at: string;
  updated_at: string;
}

const SELECT_COLS = "id, enabled, priority, condition, action, created_at, updated_at";

export async function listRoutingRules(
  orgId: string,
  signal?: AbortSignal,
): Promise<RoutingRule[]> {
  const query = supabase
    .from("routing_rules")
    .select(SELECT_COLS)
    .eq("clerk_org_id", orgId)
    .order("priority", { ascending: true })
    .order("created_at", { ascending: true });

  const { data, error } = await (signal ? query.abortSignal(signal) : query);

  if (error) throw error;
  return (data ?? []) as RoutingRule[];
}

export async function createRoutingRule(params: {
  orgId: string;
  userId: string;
  enabled: boolean;
  priority: number;
  condition: RuleCondition;
  action: RuleAction;
  signal?: AbortSignal;
}): Promise<RoutingRule> {
  const query = supabase
    .from("routing_rules")
    .insert({
      clerk_org_id: params.orgId,
      created_by: params.userId,
      enabled: params.enabled,
      priority: params.priority,
      condition: params.condition,
      action: params.action,
    })
    .select(SELECT_COLS);

  const { data, error } = await (
    params.signal ? query.abortSignal(params.signal) : query
  ).single();

  if (error) throw error;
  // A new rule may change routing within getActiveRoutingRules' TTL — drop the
  // cache for this org so the change takes effect immediately.
  invalidateActiveRoutingRules(params.orgId);
  return data as RoutingRule;
}

export async function deleteRoutingRule(params: {
  orgId: string;
  id: string;
  signal?: AbortSignal;
}): Promise<boolean> {
  const query = supabase
    .from("routing_rules")
    .delete({ count: "exact" })
    .eq("clerk_org_id", params.orgId)
    .eq("id", params.id);

  const { error, count } = await (
    params.signal ? query.abortSignal(params.signal) : query
  );

  if (error) throw error;
  invalidateActiveRoutingRules(params.orgId);
  return (count ?? 0) > 0;
}

// Cached active-rules read for the routing hot path. Mirrors the 60s-TTL
// pattern in org-settings.service.ts. Returns ENABLED rules in priority order.
// Fails open to an empty list on error so a DB blip routes by goal instead of
// erroring the request.
const CACHE_TTL_MS = 60_000;
const activeCache = new Map<string, { value: RoutingRule[]; expiresAt: number }>();

function invalidateActiveRoutingRules(orgId: string): void {
  activeCache.delete(orgId);
}

export async function getActiveRoutingRules(orgId: string): Promise<RoutingRule[]> {
  const cached = activeCache.get(orgId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const { data, error } = await supabase
    .from("routing_rules")
    .select(SELECT_COLS)
    .eq("clerk_org_id", orgId)
    .eq("enabled", true)
    .order("priority", { ascending: true })
    .order("created_at", { ascending: true });

  if (error) {
    log.error("routing", "Failed to read active routing rules", { error: error.message });
    return [];
  }

  const value = (data ?? []) as RoutingRule[];
  activeCache.set(orgId, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
}
