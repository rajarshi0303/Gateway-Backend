import { supabase } from "../config/supabase";
import { env } from "../config/env";
import { currentPeriodStart, recordBudgetAction, getBudgetSettings } from "./budget.service";
import { getOrgAdminEmails } from "./org-admins.service";
import { sendBudgetAlertEmail } from "./email.service";
import { createLogger } from "../lib/logger";

const log = createLogger();

// ── Cost Forecast sweep ────────────────────────────────────────────────────────
//
// Runs daily (node-cron, see jobs/forecast-cron.ts). For every org with current-
// period spend it calls the cost_forecast() SQL function, persists a daily
// snapshot to cost_forecasts (the dashboard read source), and — for orgs with an
// enabled budget — fires a proactive alert the first time the org is *projected*
// to cross a budget threshold this period.
//
// Best-effort throughout: one org's failure is logged and never aborts the sweep,
// and email delivery never blocks snapshot persistence. Forecasts are advisory,
// so a missed run simply leaves yesterday's snapshot in place.
//
// Concurrency note: forecast-alert dedup (budget_periods.forecast_alerts_sent) is
// a read-modify-write, NOT cross-instance atomic like increment_org_spend. Run the
// sweep on a single instance (FORECAST_SWEEP_ENABLED on exactly one) to avoid
// duplicate alert emails.

/** Shape returned by the cost_forecast() SQL function (numbers may arrive as strings). */
interface ForecastFnResult {
  period_start: string;
  spend_to_date: number;
  days_elapsed: number;
  days_in_month: number;
  daily_avg: number;
  projected_runrate: number;
  projected_trend: number;
  projected_chosen: number;
  method: string;
  confidence: string;
  by_provider: unknown;
  by_model: unknown;
}

export interface ForecastSweepResult {
  orgsScanned: number;
  snapshotsWritten: number;
  alertsSent: number;
  errors: number;
  durationMs: number;
}

/** Add `days` to a YYYY-MM-DD date string, returning a YYYY-MM-DD string (UTC). */
function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Today's date in UTC as YYYY-MM-DD (the snapshot key). */
function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * For each configured alert threshold, estimate the calendar date the org is
 * projected to cross it (run-rate basis). Only thresholds projected to be crossed
 * within the billing month are included. Returns { "<threshold>": "YYYY-MM-DD" }.
 */
function computeCrossDates(params: {
  periodStart: string;
  dailyAvg: number;
  daysInMonth: number;
  monthlyLimit: number;
  thresholds: number[];
}): Record<string, string> {
  const { periodStart, dailyAvg, daysInMonth, monthlyLimit, thresholds } = params;
  const out: Record<string, string> = {};
  if (dailyAvg <= 0 || monthlyLimit <= 0) return out;

  for (const t of thresholds) {
    const dollarsToCross = (monthlyLimit * t) / 100;
    const dayOfMonth = Math.ceil(dollarsToCross / dailyAvg); // 1-based day the threshold is hit
    if (dayOfMonth >= 1 && dayOfMonth <= daysInMonth) {
      out[String(t)] = addDays(periodStart, dayOfMonth - 1);
    }
  }
  return out;
}

function forecastAlertHtml(p: {
  projected: number;
  limit: number;
  pct: number;
  threshold: number;
  confidence: string;
  crossDate: string | null;
}): string {
  const willExceed = p.threshold >= 100;
  const when = p.crossDate ? ` around <strong>${p.crossDate}</strong>` : "";
  return `
    <h2>${willExceed ? "Projected to exceed your monthly budget" : `Projected to reach ${p.threshold}% of your monthly budget`}</h2>
    <p>At the current trajectory your organization is forecast to spend
    <strong>$${p.projected.toFixed(2)}</strong> this month against a
    <strong>$${p.limit.toFixed(2)}</strong> budget (${p.pct.toFixed(0)}%),
    crossing the ${p.threshold}% threshold${when}.</p>
    <p>Forecast confidence: <strong>${p.confidence}</strong>. This is a projection,
    not actual spend — review usage in the Cost Governance dashboard.</p>
  `;
}

/**
 * Read the org's forecast-alert dedup array for the period and persist newly-fired
 * thresholds. Mirrors budget_periods.alerts_sent semantics. Best-effort.
 */
async function markForecastAlerts(
  orgId: string,
  periodStart: string,
  alreadySent: number[],
  newlyFired: number[],
): Promise<void> {
  const merged = Array.from(new Set([...alreadySent, ...newlyFired])).sort((a, b) => a - b);
  // The budget_periods row may not exist yet (e.g. enabled budget, no spend booked
  // this period). Upsert only the dedup column; spend_usd defaults to 0 on insert.
  const { error } = await supabase
    .from("budget_periods")
    .upsert(
      { clerk_org_id: orgId, period_start: periodStart, forecast_alerts_sent: merged },
      { onConflict: "clerk_org_id,period_start" },
    );
  if (error) log.error("forecast", "Failed to persist forecast_alerts_sent", { org: orgId, error: error.message });
}

async function readForecastAlertsSent(orgId: string, periodStart: string): Promise<number[]> {
  const { data, error } = await supabase
    .from("budget_periods")
    .select("forecast_alerts_sent")
    .eq("clerk_org_id", orgId)
    .eq("period_start", periodStart)
    .maybeSingle();
  if (error) {
    log.error("forecast", "Failed to read forecast_alerts_sent", { org: orgId, error: error.message });
    return [];
  }
  const arr = data?.forecast_alerts_sent;
  return Array.isArray(arr) ? (arr as number[]) : [];
}

/** Process a single org: snapshot its forecast and fire any new projected-overage alerts. */
async function processOrg(orgId: string, periodStart: string): Promise<{ snapshot: boolean; alerts: number }> {
  const { data, error } = await supabase.rpc("cost_forecast", {
    p_org_id: orgId,
    p_period_start: periodStart,
    p_lookback_days: env.FORECAST_LOOKBACK_DAYS,
  });
  if (error) {
    log.error("forecast", "cost_forecast RPC failed", { org: orgId, error: error.message });
    return { snapshot: false, alerts: 0 };
  }

  const f = data as ForecastFnResult | null;
  const spendToDate = Number(f?.spend_to_date ?? 0);
  // No spend this period → nothing to forecast; skip to avoid noise snapshots.
  if (!f || spendToDate <= 0) return { snapshot: false, alerts: 0 };

  const dailyAvg = Number(f.daily_avg ?? 0);
  const projectedChosen = Number(f.projected_chosen ?? 0);

  // Target-relative fields: shared with Cost Governance — use the org's budget
  // monthly_limit_usd and alert_thresholds. Null when no budget is configured or
  // when the DB lookup fails (fail-open so a transient error never drops the snapshot).
  let budget: Awaited<ReturnType<typeof getBudgetSettings>> | null = null;
  try {
    budget = await getBudgetSettings(orgId);
  } catch (err) {
    log.error("forecast", "Failed to read budget settings", { org: orgId, error: err instanceof Error ? err.message : String(err) });
  }
  const enabled =
    budget != null && budget.enabled && budget.monthly_limit_usd != null && budget.monthly_limit_usd > 0;
  const limit = enabled ? (budget!.monthly_limit_usd as number) : null;

  let pct: number | null = null;
  let overage: number | null = null;
  let crossDates: Record<string, string> = {};
  if (limit != null) {
    pct = (projectedChosen / limit) * 100;
    overage = projectedChosen - limit;
    crossDates = computeCrossDates({
      periodStart,
      dailyAvg,
      daysInMonth: Number(f.days_in_month),
      monthlyLimit: limit,
      thresholds: budget?.alert_thresholds ?? [],
    });
  }

  // Upsert the daily snapshot (idempotent for re-runs on the same UTC day).
  const { error: upsertErr } = await supabase.from("cost_forecasts").upsert(
    {
      clerk_org_id: orgId,
      snapshot_date: todayUtc(),
      period_start: periodStart,
      spend_to_date: spendToDate,
      projected_eom_runrate: Number(f.projected_runrate ?? 0),
      projected_eom_trend: Number(f.projected_trend ?? 0),
      projected_eom_chosen: projectedChosen,
      daily_avg: dailyAvg,
      method: f.method,
      confidence: f.confidence,
      monthly_limit_usd: limit,
      projected_pct_of_budget: pct,
      projected_overage_usd: overage,
      forecast_cross_dates: crossDates,
      breakdown: { by_provider: f.by_provider ?? [], by_model: f.by_model ?? [] },
    },
    { onConflict: "clerk_org_id,snapshot_date" },
  );
  if (upsertErr) {
    log.error("forecast", "Failed to upsert cost_forecasts", { org: orgId, error: upsertErr.message });
    return { snapshot: false, alerts: 0 };
  }

  // Proactive alerts: thresholds the org is PROJECTED to cross, not yet alerted.
  if (limit == null || pct == null || budget == null) return { snapshot: true, alerts: 0 };
  const projectedCrossed = budget.alert_thresholds.filter((t) => pct! >= t);
  if (projectedCrossed.length === 0) return { snapshot: true, alerts: 0 };

  const alreadySent = await readForecastAlertsSent(orgId, periodStart);
  const newlyFired = projectedCrossed.filter((t) => !alreadySent.includes(t));
  if (newlyFired.length === 0) return { snapshot: true, alerts: 0 };

  await markForecastAlerts(orgId, periodStart, alreadySent, newlyFired);

  log.info("forecast", "Projected budget threshold(s) crossed", {
    org: orgId,
    crossed: newlyFired.join(","),
    projectedPct: Math.round(pct),
    confidence: f.confidence,
  });

  for (const threshold of newlyFired) {
    await recordBudgetAction({
      orgId,
      periodStart,
      action: "forecast_alert",
      threshold,
      detail: `Projected $${projectedChosen.toFixed(2)} of $${limit.toFixed(2)} (${pct.toFixed(0)}%) by month end — crosses ${threshold}% (${f.confidence} confidence)`,
    });
  }

  // One email for the highest newly-crossed threshold. Best-effort.
  const recipients = await getOrgAdminEmails(orgId);
  if (recipients.length > 0) {
    const highest = Math.max(...newlyFired);
    const subject =
      highest >= 100
        ? "AI Gateway budget forecast — projected to exceed monthly budget"
        : `AI Gateway budget forecast — projected to reach ${highest}% of budget`;
    const html = forecastAlertHtml({
      projected: projectedChosen,
      limit,
      pct,
      threshold: highest,
      confidence: f.confidence,
      crossDate: crossDates[String(highest)] ?? null,
    });
    await sendBudgetAlertEmail({ to: recipients, subject, html });
    log.info("forecast", "Forecast alert email sent", {
      org: orgId,
      threshold: highest,
      recipients: recipients.length,
    });
  }

  return { snapshot: true, alerts: newlyFired.length };
}

/**
 * Run the daily forecast sweep across all organizations. Returns counts for log
 * observability. Never throws — per-org failures are isolated and counted.
 */
export async function runForecastSweep(): Promise<ForecastSweepResult> {
  const startedAt = Date.now();
  const periodStart = currentPeriodStart();
  const result: ForecastSweepResult = {
    orgsScanned: 0,
    snapshotsWritten: 0,
    alertsSent: 0,
    errors: 0,
    durationMs: 0,
  };

  const { data: orgs, error } = await supabase.from("organizations").select("clerk_org_id");
  if (error) {
    log.error("forecast", "Sweep: failed to list organizations", { error: error.message });
    result.durationMs = Date.now() - startedAt;
    return result;
  }

  for (const org of orgs ?? []) {
    const orgId = org.clerk_org_id as string;
    result.orgsScanned += 1;
    try {
      const r = await processOrg(orgId, periodStart);
      if (r.snapshot) result.snapshotsWritten += 1;
      result.alertsSent += r.alerts;
    } catch (err) {
      result.errors += 1;
      log.error("forecast", "Sweep: unexpected error for org", { org: orgId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  result.durationMs = Date.now() - startedAt;
  log.info("forecast", "Sweep complete", {
    orgsScanned: result.orgsScanned,
    snapshots: result.snapshotsWritten,
    alerts: result.alertsSent,
    errors: result.errors,
    durationMs: result.durationMs,
  });
  return result;
}
