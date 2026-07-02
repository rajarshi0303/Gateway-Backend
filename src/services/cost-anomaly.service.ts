import { supabase } from "../config/supabase";
import { env } from "../config/env";
import { currentPeriodStart, getAnomalyConfig, recordBudgetAction } from "./budget.service";
import { getOrgAdminEmails } from "./org-admins.service";
import { sendBudgetAlertEmail } from "./email.service";
import { createLogger } from "../lib/logger";

const log = createLogger();

// ── Cost Anomaly Detection sweep ───────────────────────────────────────────────
//
// Runs daily (node-cron, see jobs/anomaly-cron.ts). For every org with anomaly
// detection enabled it calls the cost_anomaly_scan() SQL function for the PREVIOUS
// complete UTC day, compares that day's spend against the trailing calendar-day
// baseline, and — when the day is a configured multiple above normal (with noise
// guards) — persists a cost_anomalies row and fires a one-time alert.
//
// Best-effort throughout: one org's failure is logged and never aborts the sweep,
// and email delivery never blocks anomaly persistence.
//
// Idempotency / dedup: at most ONE anomaly per org per evaluated day. The
// cost_anomalies (clerk_org_id, anomaly_date) primary key means a same-day re-run
// upserts the row in place (never a duplicate). The audit action + admin email fire
// only when the row did NOT already exist (`alreadyExisted` gate below), so a re-run
// produces no duplicate budget_actions row and no duplicate email. Like the forecast
// sweep this dedup is a read-then-write, NOT cross-instance atomic — enable
// ANOMALY_SWEEP_ENABLED on exactly ONE instance.

/** Shape returned by the cost_anomaly_scan() SQL function (numbers may arrive as strings). */
interface AnomalyScanResult {
  target_date: string;
  spend_usd: number;
  baseline_avg_usd: number;
  ratio: number | null;
  lookback_days: number;
  days_with_data: number;
  by_provider: unknown;
  by_model: unknown;
}

export interface AnomalySweepResult {
  orgsScanned: number;
  anomaliesDetected: number;
  alertsSent: number;
  errors: number;
  durationMs: number;
}

/** Today's date in UTC as YYYY-MM-DD. */
function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/** The previous complete UTC day (the day the sweep evaluates), as YYYY-MM-DD. */
function previousUtcDay(): string {
  const d = new Date(`${todayUtc()}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function anomalyAlertHtml(p: {
  targetDate: string;
  spend: number;
  baseline: number;
  ratio: number;
}): string {
  return `
    <h2>Unusual AI spending detected</h2>
    <p>On <strong>${p.targetDate}</strong> your organization spent
    <strong>$${p.spend.toFixed(2)}</strong> — about
    <strong>${p.ratio.toFixed(1)}×</strong> your typical
    <strong>$${p.baseline.toFixed(2)}</strong>/day.</p>
    <p>AI spending increased ${p.ratio.toFixed(1)}× compared to normal. Review usage
    in the Cost Governance dashboard to confirm this was expected.</p>
  `;
}

/**
 * Process a single org: scan the target day and, if it's an anomaly, persist it and
 * fire a one-time alert. Returns whether an anomaly was detected and whether a
 * (new) alert was sent. Throws only on an unexpected error the sweep should count.
 */
async function processOrg(
  orgId: string,
  targetDate: string,
): Promise<{ detected: boolean; alerted: boolean }> {
  // 1. Config — skip orgs that haven't enabled anomaly detection.
  const config = await getAnomalyConfig(orgId);
  if (!config) return { detected: false, alerted: false };

  // 2. Aggregate the target day's spend + trailing baseline in Postgres.
  const { data, error } = await supabase.rpc("cost_anomaly_scan", {
    p_org_id: orgId,
    p_target_date: targetDate,
    p_lookback_days: env.ANOMALY_LOOKBACK_DAYS,
  });
  if (error) {
    log.error("anomaly", "cost_anomaly_scan RPC failed", { org: orgId, error: error.message });
    return { detected: false, alerted: false };
  }

  const scan = data as AnomalyScanResult | null;
  if (!scan) return { detected: false, alerted: false };

  const spend = Number(scan.spend_usd ?? 0);
  const baseline = Number(scan.baseline_avg_usd ?? 0);
  const daysWithData = Number(scan.days_with_data ?? 0);
  const ratio = scan.ratio != null ? Number(scan.ratio) : null;

  // 3. Guards — every condition must hold to flag. Otherwise no snapshot, no noise:
  //    - a positive baseline (else the ratio is undefined),
  //    - enough history to trust the baseline (new/sporadic orgs are skipped),
  //    - the day clears the absolute floor (tiny-spend orgs never alert),
  //    - the day is at least the configured multiple of the baseline.
  const isAnomaly =
    baseline > 0 &&
    daysWithData >= env.ANOMALY_MIN_DAYS_WITH_DATA &&
    spend >= config.minDailySpendUsd &&
    ratio != null &&
    ratio >= config.thresholdMultiplier;
  if (!isAnomaly) return { detected: false, alerted: false };

  // 4. Dedup gate — has this org already been flagged for this day? (See the module
  //    header.) One boolean decides whether the side effects in step 6 run.
  const { data: existing, error: existErr } = await supabase
    .from("cost_anomalies")
    .select("anomaly_date")
    .eq("clerk_org_id", orgId)
    .eq("anomaly_date", targetDate)
    .maybeSingle();
  if (existErr) {
    log.error("anomaly", "Failed to read existing cost_anomalies row", { org: orgId, error: existErr.message });
    return { detected: false, alerted: false };
  }
  const alreadyExisted = existing != null;

  // 5. Upsert the anomaly row — idempotent; refreshes the stored numbers, never a duplicate.
  const { error: upsertErr } = await supabase.from("cost_anomalies").upsert(
    {
      clerk_org_id: orgId,
      anomaly_date: targetDate,
      spend_usd: spend,
      baseline_avg_usd: baseline,
      ratio,
      threshold_multiplier: config.thresholdMultiplier,
      lookback_days: Number(scan.lookback_days ?? env.ANOMALY_LOOKBACK_DAYS),
      days_with_data: daysWithData,
      breakdown: { by_provider: scan.by_provider ?? [], by_model: scan.by_model ?? [] },
    },
    { onConflict: "clerk_org_id,anomaly_date" },
  );
  if (upsertErr) {
    log.error("anomaly", "Failed to upsert cost_anomalies", { org: orgId, error: upsertErr.message });
    return { detected: false, alerted: false };
  }

  // 6. Detect-once side effects — only for a newly detected anomaly. A same-day
  //    re-run (alreadyExisted) skips both, so no duplicate action row / email.
  if (alreadyExisted) return { detected: true, alerted: false };

  log.info("anomaly", "Cost anomaly detected", {
    org: orgId,
    date: targetDate,
    spend,
    baseline,
    ratio,
  });

  await recordBudgetAction({
    orgId,
    periodStart: currentPeriodStart(),
    action: "anomaly_detected",
    detail: `Spend $${spend.toFixed(2)} on ${targetDate} — ${ratio!.toFixed(1)}× the ~$${baseline.toFixed(2)}/day average`,
  });

  const recipients = await getOrgAdminEmails(orgId);
  if (recipients.length > 0) {
    await sendBudgetAlertEmail({
      to: recipients,
      subject: `AI Gateway cost anomaly — spending ${ratio!.toFixed(1)}× normal on ${targetDate}`,
      html: anomalyAlertHtml({ targetDate, spend, baseline, ratio: ratio! }),
    });
  }

  return { detected: true, alerted: true };
}

/**
 * Run the daily anomaly sweep across all organizations. Evaluates the previous
 * complete UTC day. Returns counts for log observability. Never throws — per-org
 * failures are isolated and counted.
 */
export async function runAnomalySweep(): Promise<AnomalySweepResult> {
  const startedAt = Date.now();
  const targetDate = previousUtcDay();
  const result: AnomalySweepResult = {
    orgsScanned: 0,
    anomaliesDetected: 0,
    alertsSent: 0,
    errors: 0,
    durationMs: 0,
  };

  const { data: orgs, error } = await supabase.from("organizations").select("clerk_org_id");
  if (error) {
    log.error("anomaly", "Sweep: failed to list organizations", { error: error.message });
    result.durationMs = Date.now() - startedAt;
    return result;
  }

  for (const org of orgs ?? []) {
    const orgId = org.clerk_org_id as string;
    result.orgsScanned += 1;
    try {
      const r = await processOrg(orgId, targetDate);
      if (r.detected) result.anomaliesDetected += 1;
      if (r.alerted) result.alertsSent += 1;
    } catch (err) {
      result.errors += 1;
      log.error("anomaly", "Sweep: unexpected error for org", { org: orgId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  result.durationMs = Date.now() - startedAt;
  log.info("anomaly", "Sweep complete", {
    orgsScanned: result.orgsScanned,
    anomalies: result.anomaliesDetected,
    alerts: result.alertsSent,
    errors: result.errors,
    durationMs: result.durationMs,
  });
  return result;
}
