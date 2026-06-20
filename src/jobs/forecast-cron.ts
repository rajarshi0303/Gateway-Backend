import cron, { ScheduledTask } from "node-cron";
import { env } from "../config/env";
import { runForecastSweep } from "../services/cost-forecast.service";
import { createLogger } from "../lib/logger";

const log = createLogger();

// Daily in-process scheduler for the cost-forecast sweep. Disabled unless
// FORECAST_SWEEP_ENABLED is true, and intended to run on a SINGLE instance (the
// sweep's alert dedup is not cross-instance atomic — see cost-forecast.service.ts).
//
// An in-flight guard skips a tick if the previous sweep is still running, so a
// slow run can never overlap itself.

let running = false;

async function tick(): Promise<void> {
  if (running) {
    log.warn("forecast", "Sweep skipped: previous run still in progress");
    return;
  }
  running = true;
  try {
    await runForecastSweep();
  } catch (err) {
    // runForecastSweep is best-effort and shouldn't throw, but guard the timer.
    log.error("forecast", "Sweep failed", { error: err instanceof Error ? err.message : String(err) });
  } finally {
    running = false;
  }
}

/**
 * Start the daily forecast cron. Returns the ScheduledTask (so the caller can stop
 * it on shutdown) or null when the sweep is disabled or the cron expression is
 * invalid. Never throws — a misconfigured schedule must not crash startup.
 */
export function startForecastCron(): ScheduledTask | null {
  if (!env.FORECAST_SWEEP_ENABLED) {
    log.info("forecast", "Sweep is disabled (FORECAST_SWEEP_ENABLED=false)");
    return null;
  }
  if (!cron.validate(env.FORECAST_SWEEP_CRON)) {
    log.error("forecast", "Invalid FORECAST_SWEEP_CRON; sweep not scheduled", { cron: env.FORECAST_SWEEP_CRON });
    return null;
  }

  const task = cron.schedule(env.FORECAST_SWEEP_CRON, () => void tick(), {
    timezone: "UTC",
  });
  log.info("forecast", "Sweep scheduled (UTC)", { cron: env.FORECAST_SWEEP_CRON });
  return task;
}
