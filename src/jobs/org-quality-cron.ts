import cron, { ScheduledTask } from "node-cron";
import { env } from "../config/env";
import { runQualitySweep } from "../services/org-quality.service";
import { createLogger } from "../lib/logger";

const log = createLogger();

// Daily in-process scheduler for the org-quality-score sweep. Disabled unless
// ORG_QUALITY_SWEEP_ENABLED is true, and intended to run on a SINGLE instance (the
// upsert is idempotent but not cross-instance atomic — see org-quality.service.ts).
//
// An in-flight guard skips a tick if the previous sweep is still running, so a
// slow run can never overlap itself.

let running = false;

async function tick(): Promise<void> {
  if (running) {
    log.warn("org-quality", "Sweep skipped: previous run still in progress");
    return;
  }
  running = true;
  try {
    const result = await runQualitySweep();
    log.info("org-quality", "Sweep complete", {
      rowsUpserted: result.rowsUpserted,
      durationMs: result.durationMs,
    });
  } catch (err) {
    log.error("org-quality", "Sweep failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    running = false;
  }
}

/**
 * Start the org-quality-score cron. Returns the ScheduledTask (so the caller can
 * stop it on shutdown) or null when the sweep is disabled or the cron expression
 * is invalid. Never throws — a misconfigured schedule must not crash startup.
 */
export function startOrgQualityCron(): ScheduledTask | null {
  if (!env.ORG_QUALITY_SWEEP_ENABLED) {
    log.info("org-quality", "Sweep is disabled (ORG_QUALITY_SWEEP_ENABLED=false)");
    return null;
  }
  if (!cron.validate(env.ORG_QUALITY_SWEEP_CRON)) {
    log.error("org-quality", "Invalid ORG_QUALITY_SWEEP_CRON; sweep not scheduled", {
      cron: env.ORG_QUALITY_SWEEP_CRON,
    });
    return null;
  }

  const task = cron.schedule(env.ORG_QUALITY_SWEEP_CRON, () => void tick(), {
    timezone: "UTC",
  });
  log.info("org-quality", "Sweep scheduled (UTC)", { cron: env.ORG_QUALITY_SWEEP_CRON });
  return task;
}
