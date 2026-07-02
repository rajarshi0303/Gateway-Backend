import { z } from "zod";
import { supabase } from "../config/supabase";
import { createLogger } from "../lib/logger";
import { runBackgroundTask } from "../lib/background-tasks";
import { getConfiguredProviders } from "./org-settings.service";
import { selectAdapter } from "../providers/registry";
import { getOrgAdminEmails } from "./org-admins.service";
import { sendBudgetAlertEmail } from "./email.service";
import type { ProviderId } from "../providers/types";

const log = createLogger();

// ── Config & validation ──────────────────────────────────────────────────────

export type EnforcementPolicy = "notify_only" | "hard_stop" | "fallback_model";

// Validated shape of a budget settings write (dashboard PUT). Mirrors the Zod
// usage in guardrails/routing-policies.
export const budgetConfigSchema = z
  .object({
    enabled: z.boolean(),
    monthly_limit_usd: z.number().positive().max(1_000_000).nullable(),
    enforcement_policy: z.enum(["notify_only", "hard_stop", "fallback_model"]),
    alert_thresholds: z
      .array(z.number().int().min(1).max(100))
      .min(1)
      .max(10)
      // De-duplicate and sort ascending so the stored array is canonical.
      .transform((arr) => Array.from(new Set(arr)).sort((a, b) => a - b)),
    fallback_provider: z.string().trim().min(1).nullable().optional(),
    fallback_model: z.string().trim().min(1).nullable().optional(),
    // Cost anomaly detection — configured alongside budgets but independent of the
    // monthly limit (an org can detect spikes without setting a budget). Defaulted
    // so existing PUT bodies that omit them stay valid.
    anomaly_enabled: z.boolean().default(false),
    anomaly_threshold_multiplier: z.number().min(1).max(1000).default(3),
    anomaly_min_daily_spend_usd: z.number().min(0).max(1_000_000).default(1),
  })
  .refine(
    (c) => !c.enabled || c.monthly_limit_usd != null,
    { message: "monthly_limit_usd is required when budgets are enabled", path: ["monthly_limit_usd"] },
  )
  .refine(
    (c) =>
      c.enforcement_policy !== "fallback_model" ||
      (!!c.fallback_provider && !!c.fallback_model),
    {
      message: "fallback_provider and fallback_model are required for the fallback_model policy",
      path: ["fallback_model"],
    },
  );

export type BudgetSettingsInput = z.infer<typeof budgetConfigSchema>;

// Hot-path config (what getActiveBudget returns). Normalized camelCase.
export interface BudgetConfig {
  monthlyLimitUsd: number;
  enforcementPolicy: EnforcementPolicy;
  alertThresholds: number[];
  fallbackProvider: string | null;
  fallbackModel: string | null;
}

// ── Hot-path config cache (mirrors guardrails.service.ts) ──────────────────────

const CACHE_TTL_MS = 60_000;
const activeCache = new Map<
  string,
  { value: BudgetConfig | null; expiresAt: number }
>();

function invalidateActiveBudget(orgId: string): void {
  activeCache.delete(orgId);
}

/**
 * Hot path. Returns the org's active budget config, or null when budgets are
 * disabled / unconfigured (→ the proxy skips budget enforcement entirely, the
 * zero-overhead path). Fails OPEN (null) on a lookup error and does not cache
 * the failure, so the next request retries.
 */
export async function getActiveBudget(orgId: string): Promise<BudgetConfig | null> {
  const cached = activeCache.get(orgId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const { data, error } = await supabase
    .from("org_budgets")
    .select(
      "enabled, monthly_limit_usd, enforcement_policy, alert_thresholds, fallback_provider, fallback_model",
    )
    .eq("clerk_org_id", orgId)
    .maybeSingle();

  if (error) {
    log.error("budget", "Failed to read org_budgets", { org: orgId, error: error.message });
    return null;
  }

  let value: BudgetConfig | null = null;
  // Enforcement requires a positive limit; without one there is nothing to
  // enforce or track against, so treat as disabled.
  if (data?.enabled === true && data.monthly_limit_usd != null && Number(data.monthly_limit_usd) > 0) {
    value = {
      monthlyLimitUsd: Number(data.monthly_limit_usd),
      enforcementPolicy: data.enforcement_policy as EnforcementPolicy,
      alertThresholds: (data.alert_thresholds as number[]) ?? [80, 90, 100],
      fallbackProvider: data.fallback_provider ?? null,
      fallbackModel: data.fallback_model ?? null,
    };
  }

  activeCache.set(orgId, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
}

// ── Billing period helpers ─────────────────────────────────────────────────────

/** First day of the current calendar month in UTC, as a YYYY-MM-DD date string. */
export function currentPeriodStart(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}-01`;
}

// ── Current-period spend read (request path) ───────────────────────────────────

export interface PeriodSpend {
  periodStart: string;
  spendUsd: number;
  overBudget: boolean;
}

/**
 * Read the org's recorded spend for the current billing period — a single
 * primary-key lookup (clerk_org_id, period_start), no aggregation. Returns zero
 * spend when no row exists yet (first request of a new month). Fails open (zero
 * spend, not over budget) on error so a transient DB blip never wrongly blocks.
 */
export async function getCurrentPeriodSpend(orgId: string): Promise<PeriodSpend> {
  const periodStart = currentPeriodStart();
  const { data, error } = await supabase
    .from("budget_periods")
    .select("spend_usd, over_budget")
    .eq("clerk_org_id", orgId)
    .eq("period_start", periodStart)
    .maybeSingle();

  if (error) {
    log.error("budget", "Failed to read budget_periods", { org: orgId, error: error.message });
    return { periodStart, spendUsd: 0, overBudget: false };
  }

  return {
    periodStart,
    spendUsd: data ? Number(data.spend_usd) : 0,
    overBudget: data?.over_budget === true,
  };
}

// ── Fallback model resolution (reuses existing routing infra) ──────────────────

/**
 * Resolve the org's configured budget-fallback target, validating it against the
 * org's configured providers and the adapter registry so we NEVER route to a
 * provider/model the org hasn't set up. Returns null when no valid fallback is
 * available — the caller then allows the request through (notify-only behavior).
 */
export async function resolveBudgetFallback(
  orgId: string,
  config: BudgetConfig,
): Promise<{ provider: ProviderId; model: string } | null> {
  if (!config.fallbackProvider || !config.fallbackModel) return null;

  const configured = await getConfiguredProviders(orgId);
  if (!configured.includes(config.fallbackProvider as ProviderId)) return null;

  const selection = selectAdapter(
    config.fallbackModel,
    config.fallbackProvider as ProviderId,
  );
  if (!selection) return null;

  return { provider: config.fallbackProvider as ProviderId, model: config.fallbackModel };
}

// ── Spend recording + alerts (background, after a successful response) ──────────

/**
 * Atomically add a request's cost to the current billing period (via the
 * increment_org_spend RPC) and fire an alert for each newly-crossed threshold:
 * record a budget_actions row and email the org admins. Best-effort throughout —
 * errors are logged, never thrown — and it is the only spend-mutation site.
 */
export async function recordSpendAndAlerts(params: {
  orgId: string;
  costUsd: number;
  config: BudgetConfig;
}): Promise<void> {
  const { orgId, costUsd, config } = params;
  if (costUsd <= 0) return;

  const periodStart = currentPeriodStart();
  const { data, error } = await supabase.rpc("increment_org_spend", {
    p_org_id: orgId,
    p_period_start: periodStart,
    p_amount: costUsd,
    p_limit: config.monthlyLimitUsd,
    p_thresholds: config.alertThresholds,
  });

  if (error) {
    log.error("budget", "Failed to increment org spend", { org: orgId, error: error.message });
    return;
  }

  // RPC returns a single row { new_spend, newly_crossed, over_budget }.
  const row = Array.isArray(data) ? data[0] : data;
  const newlyCrossed: number[] = row?.newly_crossed ?? [];
  if (newlyCrossed.length === 0) return;

  const newSpend = Number(row?.new_spend ?? 0);
  const limit = config.monthlyLimitUsd;

  log.info("budget", "Budget threshold(s) crossed", {
    org: orgId,
    crossed: newlyCrossed.join(","),
    spend: newSpend,
    limit,
  });

  // Record an audit action per crossed threshold (powers the Recent Alerts widget).
  for (const threshold of newlyCrossed) {
    await recordBudgetAction({
      orgId,
      periodStart,
      action: "alert_sent",
      threshold,
      detail: `Spend $${newSpend.toFixed(2)} of $${limit.toFixed(2)} (${threshold}% threshold)`,
    });
  }

  // Email the org admins. Best-effort and never blocks spend processing.
  const recipients = await getOrgAdminEmails(orgId);
  if (recipients.length === 0) return;

  const highest = Math.max(...newlyCrossed);
  const exceeded = highest >= 100;
  const subject = exceeded
    ? "AI Gateway budget exceeded"
    : `AI Gateway budget alert — ${highest}% of monthly budget used`;
  const html = budgetAlertHtml({ newSpend, limit, threshold: highest, policy: config.enforcementPolicy, exceeded });

  await sendBudgetAlertEmail({ to: recipients, subject, html });
}

function budgetAlertHtml(p: {
  newSpend: number;
  limit: number;
  threshold: number;
  policy: EnforcementPolicy;
  exceeded: boolean;
}): string {
  const pct = p.limit > 0 ? Math.round((p.newSpend / p.limit) * 100) : 0;
  const policyLabel =
    p.policy === "hard_stop"
      ? "Hard Stop — further requests are blocked (403)"
      : p.policy === "fallback_model"
      ? "Fallback Model — further requests are routed to a cheaper model"
      : "Notify Only — requests continue normally";
  return `
    <h2>${p.exceeded ? "Monthly budget exceeded" : `Budget alert: ${p.threshold}% used`}</h2>
    <p>Your organization has used <strong>$${p.newSpend.toFixed(2)}</strong> of its
    <strong>$${p.limit.toFixed(2)}</strong> monthly AI budget (${pct}%).</p>
    <p><strong>Enforcement policy:</strong> ${policyLabel}.</p>
    <p>Review usage in the Cost Governance dashboard.</p>
  `;
}

/** Insert a budget_actions audit row. Best-effort. */
export async function recordBudgetAction(params: {
  orgId: string;
  periodStart: string;
  action: "alert_sent" | "fallback_applied" | "request_blocked" | "forecast_alert" | "anomaly_detected";
  threshold?: number;
  detail?: string;
}): Promise<void> {
  const { error } = await supabase.from("budget_actions").insert({
    clerk_org_id: params.orgId,
    period_start: params.periodStart,
    action: params.action,
    threshold: params.threshold ?? null,
    detail: params.detail ?? null,
  });
  if (error) log.error("budget", "Failed to write budget_action", { org: params.orgId, error: error.message });
}

/**
 * Fire-and-forget spend recording for the request hot path. Mirrors
 * logRequestInBackground: schedules the work via runBackgroundTask so the
 * response isn't held open for the RPC + alert round-trips. request_logs remains
 * the reconciliation source of truth if a task is ever dropped under DB backpressure.
 */
export function recordSpendInBackground(params: {
  orgId: string;
  costUsd: number;
  config: BudgetConfig;
}): void {
  runBackgroundTask(
    () => recordSpendAndAlerts(params),
    (err) => log.error("budget", "Unexpected error in background recordSpendAndAlerts", { org: params.orgId, error: err instanceof Error ? err.message : String(err) }),
  );
}

/** Fire-and-forget budget action audit row for the request hot path. */
export function recordBudgetActionInBackground(params: {
  orgId: string;
  periodStart: string;
  action: "alert_sent" | "fallback_applied" | "request_blocked" | "forecast_alert" | "anomaly_detected";
  threshold?: number;
  detail?: string;
}): void {
  runBackgroundTask(
    () => recordBudgetAction(params),
    (err) => log.error("budget", "Unexpected error in background recordBudgetAction", { org: params.orgId, error: err instanceof Error ? err.message : String(err) }),
  );
}

// ── Dashboard CRUD (mirrors guardrails.service.ts) ─────────────────────────────

export interface BudgetSettings {
  enabled: boolean;
  monthly_limit_usd: number | null;
  enforcement_policy: EnforcementPolicy;
  alert_thresholds: number[];
  fallback_provider: string | null;
  fallback_model: string | null;
  anomaly_enabled: boolean;
  anomaly_threshold_multiplier: number;
  anomaly_min_daily_spend_usd: number;
}

const DEFAULT_SETTINGS: BudgetSettings = {
  enabled: false,
  monthly_limit_usd: null,
  enforcement_policy: "notify_only",
  alert_thresholds: [80, 90, 100],
  fallback_provider: null,
  fallback_model: null,
  anomaly_enabled: false,
  anomaly_threshold_multiplier: 3,
  anomaly_min_daily_spend_usd: 1,
};

const SETTINGS_COLUMNS =
  "enabled, monthly_limit_usd, enforcement_policy, alert_thresholds, fallback_provider, fallback_model, anomaly_enabled, anomaly_threshold_multiplier, anomaly_min_daily_spend_usd";

// Map a raw org_budgets row to the normalized BudgetSettings shape (numerics arrive
// as strings from PostgREST). Shared by getBudgetSettings and upsertBudgetSettings.
function rowToSettings(data: Record<string, unknown>): BudgetSettings {
  return {
    enabled: data.enabled === true,
    monthly_limit_usd: data.monthly_limit_usd != null ? Number(data.monthly_limit_usd) : null,
    enforcement_policy: data.enforcement_policy as EnforcementPolicy,
    alert_thresholds: (data.alert_thresholds as number[]) ?? [80, 90, 100],
    fallback_provider: (data.fallback_provider as string | null) ?? null,
    fallback_model: (data.fallback_model as string | null) ?? null,
    anomaly_enabled: data.anomaly_enabled === true,
    anomaly_threshold_multiplier:
      data.anomaly_threshold_multiplier != null ? Number(data.anomaly_threshold_multiplier) : 3,
    anomaly_min_daily_spend_usd:
      data.anomaly_min_daily_spend_usd != null ? Number(data.anomaly_min_daily_spend_usd) : 1,
  };
}

export async function getBudgetSettings(
  orgId: string,
  signal?: AbortSignal,
): Promise<BudgetSettings> {
  const query = supabase
    .from("org_budgets")
    .select(SETTINGS_COLUMNS)
    .eq("clerk_org_id", orgId);

  const { data, error } = await (signal ? query.abortSignal(signal) : query).maybeSingle();
  if (error) throw error;
  if (!data) return { ...DEFAULT_SETTINGS };

  return rowToSettings(data);
}

export async function upsertBudgetSettings(params: {
  orgId: string;
  userId: string;
  config: BudgetSettingsInput;
  signal?: AbortSignal;
}): Promise<BudgetSettings> {
  const c = params.config;
  const query = supabase
    .from("org_budgets")
    .upsert(
      {
        clerk_org_id: params.orgId,
        created_by: params.userId,
        enabled: c.enabled,
        monthly_limit_usd: c.monthly_limit_usd,
        enforcement_policy: c.enforcement_policy,
        alert_thresholds: c.alert_thresholds,
        fallback_provider: c.fallback_provider ?? null,
        fallback_model: c.fallback_model ?? null,
        anomaly_enabled: c.anomaly_enabled,
        anomaly_threshold_multiplier: c.anomaly_threshold_multiplier,
        anomaly_min_daily_spend_usd: c.anomaly_min_daily_spend_usd,
      },
      { onConflict: "clerk_org_id" },
    )
    .select(SETTINGS_COLUMNS);

  const { data, error } = await (params.signal ? query.abortSignal(params.signal) : query).single();
  if (error) throw error;

  // Config changed — drop the hot-path cache so it takes effect immediately.
  invalidateActiveBudget(params.orgId);

  return rowToSettings(data);
}

// ── Current status + recent actions (dashboard read) ───────────────────────────

export interface BudgetActionRow {
  id: string;
  period_start: string;
  action: string;
  threshold: number | null;
  detail: string | null;
  created_at: string;
}

export async function listRecentBudgetActions(
  orgId: string,
  limit = 20,
  signal?: AbortSignal,
): Promise<BudgetActionRow[]> {
  const query = supabase
    .from("budget_actions")
    .select("id, period_start, action, threshold, detail, created_at")
    .eq("clerk_org_id", orgId)
    .order("created_at", { ascending: false })
    .limit(Math.min(limit, 100));

  const { data, error } = await (signal ? query.abortSignal(signal) : query);
  if (error) throw error;
  return (data ?? []) as BudgetActionRow[];
}

// ── Cost anomaly config + reads ────────────────────────────────────────────────

/** Per-org anomaly detection config (normalized). Read by the daily anomaly sweep. */
export interface AnomalyConfig {
  thresholdMultiplier: number;
  minDailySpendUsd: number;
}

/**
 * Read the org's anomaly detection config, or null when disabled/unconfigured (the
 * sweep then skips the org). Not on the request hot path — read once per org per
 * daily sweep — so no cache. Throws on a DB error so the sweep can count it.
 */
export async function getAnomalyConfig(orgId: string): Promise<AnomalyConfig | null> {
  const { data, error } = await supabase
    .from("org_budgets")
    .select("anomaly_enabled, anomaly_threshold_multiplier, anomaly_min_daily_spend_usd")
    .eq("clerk_org_id", orgId)
    .maybeSingle();

  if (error) throw error;
  if (!data || data.anomaly_enabled !== true) return null;

  return {
    thresholdMultiplier:
      data.anomaly_threshold_multiplier != null ? Number(data.anomaly_threshold_multiplier) : 3,
    minDailySpendUsd:
      data.anomaly_min_daily_spend_usd != null ? Number(data.anomaly_min_daily_spend_usd) : 1,
  };
}

export interface CostAnomalyRow {
  anomaly_date: string;
  spend_usd: number;
  baseline_avg_usd: number;
  ratio: number | null;
  threshold_multiplier: number;
  lookback_days: number;
  days_with_data: number;
  breakdown: unknown;
  created_at: string;
}

/** Most-recent detected anomalies for the dashboard. Throws on a DB error. */
export async function listRecentAnomalies(
  orgId: string,
  limit = 10,
  signal?: AbortSignal,
): Promise<CostAnomalyRow[]> {
  const query = supabase
    .from("cost_anomalies")
    .select(
      "anomaly_date, spend_usd, baseline_avg_usd, ratio, threshold_multiplier, lookback_days, days_with_data, breakdown, created_at",
    )
    .eq("clerk_org_id", orgId)
    .order("anomaly_date", { ascending: false })
    .limit(Math.min(limit, 100));

  const { data, error } = await (signal ? query.abortSignal(signal) : query);
  if (error) throw error;

  return (data ?? []).map((r) => ({
    anomaly_date: r.anomaly_date as string,
    spend_usd: Number(r.spend_usd),
    baseline_avg_usd: Number(r.baseline_avg_usd),
    ratio: r.ratio != null ? Number(r.ratio) : null,
    threshold_multiplier: Number(r.threshold_multiplier),
    lookback_days: Number(r.lookback_days),
    days_with_data: Number(r.days_with_data),
    breakdown: r.breakdown ?? {},
    created_at: r.created_at as string,
  }));
}
