import cron, { ScheduledTask } from "node-cron";
import { env } from "../config/env";
import { runAnomalySweep } from "../services/cost-anomaly.service";
import { createLogger } from "../lib/logger";

const log = createLogger();

// Daily in-process scheduler for the cost-anomaly sweep. Disabled unless
// ANOMALY_SWEEP_ENABLED is true, and intended to run on a SINGLE instance (the
// sweep's per-day dedup is not cross-instance atomic — see cost-anomaly.service.ts).
//
// An in-flight guard skips a tick if the previous sweep is still running, so a
// slow run can never overlap itself.

let running = false;

async function tick(): Promise<void> {
  if (running) {
    log.warn("anomaly", "Sweep skipped: previous run still in progress");
    return;
  }
  running = true;
  try {
    await runAnomalySweep();
  } catch (err) {
    // runAnomalySweep is best-effort and shouldn't throw, but guard the timer.
    log.error("anomaly", "Sweep failed", { error: err instanceof Error ? err.message : String(err) });
  } finally {
    running = false;
  }
}

/**
 * Start the daily anomaly cron. Returns the ScheduledTask (so the caller can stop
 * it on shutdown) or null when the sweep is disabled or the cron expression is
 * invalid. Never throws — a misconfigured schedule must not crash startup.
 */
export function startAnomalyCron(): ScheduledTask | null {
  if (!env.ANOMALY_SWEEP_ENABLED) {
    log.info("anomaly", "Sweep is disabled (ANOMALY_SWEEP_ENABLED=false)");
    return null;
  }
  if (!cron.validate(env.ANOMALY_SWEEP_CRON)) {
    log.error("anomaly", "Invalid ANOMALY_SWEEP_CRON; sweep not scheduled", { cron: env.ANOMALY_SWEEP_CRON });
    return null;
  }

  const task = cron.schedule(env.ANOMALY_SWEEP_CRON, () => void tick(), {
    timezone: "UTC",
  });
  log.info("anomaly", "Sweep scheduled (UTC)", { cron: env.ANOMALY_SWEEP_CRON });
  return task;
}
