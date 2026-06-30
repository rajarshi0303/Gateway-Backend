import { supabase } from "../config/supabase";
import { guardrailConfigSchema, type GuardrailConfig } from "../guardrails/types";
import { hasAnyActiveGuardrail } from "../guardrails/engine";
import { createLogger } from "../lib/logger";

const log = createLogger();

// Per-org guardrail config. `getActiveGuardrails` is read on every proxied
// request, so it's cached in-memory with a short TTL (same pattern as
// org-settings.service.ts and feature-policies.service.ts). A config change takes
// effect within CACHE_TTL_MS, and immediately on write (upsert invalidates).
const CACHE_TTL_MS = 60_000;

// Cached value is the active config, or null when guardrails are off for the
// org (no row, master toggle off, or no active guardrail blocks). null lets the
// proxy route skip the engine entirely — the zero-overhead path.
const activeCache = new Map<
  string,
  { value: GuardrailConfig | null; expiresAt: number }
>();

function invalidateActiveGuardrails(orgId: string): void {
  activeCache.delete(orgId);
}

/**
 * Hot path. Returns the org's active guardrail config, or null when guardrails
 * are disabled. Fails OPEN (returns null) on any lookup/parse error and logs —
 * a transient DB blip must not hard-fail every proxied request. Errors are not
 * cached so the next request retries.
 */
export async function getActiveGuardrails(
  orgId: string,
): Promise<GuardrailConfig | null> {
  const cached = activeCache.get(orgId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const { data, error } = await supabase
    .from("org_guardrails")
    .select("enabled, config")
    .eq("clerk_org_id", orgId)
    .maybeSingle();

  if (error) {
    log.error("guardrail", "Failed to read org_guardrails", { error: error.message });
    return null;
  }

  let value: GuardrailConfig | null = null;
  if (data?.enabled === true) {
    const parsed = guardrailConfigSchema.safeParse(data.config ?? {});
    if (!parsed.success) {
      // A malformed stored row must never crash the hot path — log and treat as
      // off until it's fixed via the dashboard.
      log.warn("guardrail", "Invalid org_guardrails.config, ignoring", { issues: parsed.error.issues.length });
    } else if (hasAnyActiveGuardrail(parsed.data)) {
      value = parsed.data;
    }
  }

  activeCache.set(orgId, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
}

export interface GuardrailSettings {
  enabled: boolean;
  config: GuardrailConfig;
}

// Full settings for the dashboard (CRUD read). Returns defaults when no row
// exists. A malformed stored config is surfaced as empty so the UI can re-save.
export async function getGuardrailSettings(
  orgId: string,
  signal?: AbortSignal,
): Promise<GuardrailSettings> {
  const query = supabase
    .from("org_guardrails")
    .select("enabled, config")
    .eq("clerk_org_id", orgId);

  const { data, error } = await (signal ? query.abortSignal(signal) : query).maybeSingle();
  if (error) throw error;
  if (!data) return { enabled: false, config: {} };

  const parsed = guardrailConfigSchema.safeParse(data.config ?? {});
  return {
    enabled: data.enabled === true,
    config: parsed.success ? parsed.data : {},
  };
}

export async function upsertGuardrailSettings(params: {
  orgId: string;
  userId: string;
  enabled: boolean;
  config: GuardrailConfig;
  signal?: AbortSignal;
}): Promise<GuardrailSettings> {
  const query = supabase
    .from("org_guardrails")
    .upsert(
      {
        clerk_org_id: params.orgId,
        created_by: params.userId,
        enabled: params.enabled,
        config: params.config,
      },
      { onConflict: "clerk_org_id" },
    )
    .select("enabled, config");

  const { data, error } = await (
    params.signal ? query.abortSignal(params.signal) : query
  ).single();

  if (error) throw error;
  // Config changed — drop the hot-path cache so it takes effect immediately.
  invalidateActiveGuardrails(params.orgId);

  const parsed = guardrailConfigSchema.safeParse(data.config ?? {});
  return {
    enabled: data.enabled === true,
    config: parsed.success ? parsed.data : {},
  };
}

export interface GuardrailViolationRow {
  id: string;
  request_id: string;
  guardrail_type: string;
  phase: string;
  action: string;
  reason: string;
  model: string | null;
  provider: string | null;
  created_at: string;
}

export interface GuardrailViolationStats {
  today: number;
  week: number;
  blocked: number;
  total: number;
}

export interface GuardrailViolationListResult {
  rows: GuardrailViolationRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

const DEFAULT_VIOLATIONS_PAGE = 1;
const DEFAULT_VIOLATIONS_PAGE_SIZE = 25;
const MAX_VIOLATIONS_PAGE_SIZE = 100;

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

function resolveViolationsPagination(opts: {
  page?: number;
  pageSize?: number;
  limit?: number;
}): { page: number; pageSize: number } {
  if (opts.page !== undefined || opts.pageSize !== undefined) {
    return {
      page: Math.max(opts.page ?? DEFAULT_VIOLATIONS_PAGE, 1),
      pageSize: Math.min(
        Math.max(opts.pageSize ?? DEFAULT_VIOLATIONS_PAGE_SIZE, 1),
        MAX_VIOLATIONS_PAGE_SIZE,
      ),
    };
  }

  // Legacy `limit` query param — first page only.
  return {
    page: DEFAULT_VIOLATIONS_PAGE,
    pageSize: Math.min(
      Math.max(opts.limit ?? DEFAULT_VIOLATIONS_PAGE_SIZE, 1),
      MAX_VIOLATIONS_PAGE_SIZE,
    ),
  };
}

function violationsBaseQuery(
  orgId: string,
  opts: { from?: string; to?: string; type?: string },
) {
  let query = supabase
    .from("guardrail_violations")
    .select("*", { count: "exact", head: true })
    .eq("clerk_org_id", orgId);

  if (opts.from) query = query.gte("created_at", opts.from);
  if (opts.to) query = query.lte("created_at", opts.to);
  if (opts.type) query = query.eq("guardrail_type", opts.type);

  return query;
}

export async function getGuardrailViolationStats(
  orgId: string,
  signal?: AbortSignal,
): Promise<GuardrailViolationStats> {
  const now = Date.now();
  const dayAgo = new Date(now - DAY_MS).toISOString();
  const weekAgo = new Date(now - WEEK_MS).toISOString();

  const totalQuery = violationsBaseQuery(orgId, {});
  const todayQuery = violationsBaseQuery(orgId, { from: dayAgo });
  const weekQuery = violationsBaseQuery(orgId, { from: weekAgo });
  const blockedQuery = supabase
    .from("guardrail_violations")
    .select("*", { count: "exact", head: true })
    .eq("clerk_org_id", orgId)
    .eq("action", "block");

  const queries = [totalQuery, todayQuery, weekQuery, blockedQuery].map((q) =>
    signal ? q.abortSignal(signal) : q,
  );

  const [totalRes, todayRes, weekRes, blockedRes] = await Promise.all(queries);

  for (const res of [totalRes, todayRes, weekRes, blockedRes]) {
    if (res.error) throw res.error;
  }

  return {
    total: totalRes.count ?? 0,
    today: todayRes.count ?? 0,
    week: weekRes.count ?? 0,
    blocked: blockedRes.count ?? 0,
  };
}

// Dashboard violations list, org-scoped, most recent first.
export async function listGuardrailViolations(
  orgId: string,
  opts: {
    from?: string;
    to?: string;
    type?: string;
    page?: number;
    pageSize?: number;
    limit?: number;
  } = {},
  signal?: AbortSignal,
): Promise<GuardrailViolationListResult> {
  const { page, pageSize } = resolveViolationsPagination(opts);
  const offset = (page - 1) * pageSize;

  let query = supabase
    .from("guardrail_violations")
    .select(
      "id, request_id, guardrail_type, phase, action, reason, model, provider, created_at",
      { count: "exact" },
    )
    .eq("clerk_org_id", orgId)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false });

  if (opts.from) query = query.gte("created_at", opts.from);
  if (opts.to) query = query.lte("created_at", opts.to);
  if (opts.type) query = query.eq("guardrail_type", opts.type);

  const { data, error, count } = await (
    signal ? query.range(offset, offset + pageSize - 1).abortSignal(signal) : query.range(offset, offset + pageSize - 1)
  );
  if (error) throw error;

  const total = count ?? 0;
  const totalPages = Math.max(Math.ceil(total / pageSize), 1);

  return {
    rows: (data ?? []) as GuardrailViolationRow[],
    total,
    page,
    pageSize,
    totalPages,
  };
}
