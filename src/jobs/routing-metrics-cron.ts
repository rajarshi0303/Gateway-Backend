import cron, { ScheduledTask } from "node-cron";
import { env } from "../config/env";
import { runMetricsSweep } from "../services/routing-metrics.service";
import { createLogger } from "../lib/logger";

const log = createLogger();

// Bi-daily in-process scheduler for the routing-metrics sweep. Disabled unless
// ROUTING_METRICS_ENABLED is true, and intended to run on a SINGLE instance (the
// upsert is idempotent but cache invalidation is not cross-instance).
//
// An in-flight guard skips a tick if the previous sweep is still running, so a
// slow run can never overlap itself.

let running = false;

async function tick(): Promise<void> {
  if (running) {
    log.warn("routing-metrics", "Sweep skipped: previous run still in progress");
    return;
  }
  running = true;
  try {
    const result = await runMetricsSweep();
    log.info("routing-metrics", "Sweep complete", {
      modelsUpserted: result.modelsUpserted,
      durationMs: result.durationMs,
    });
  } catch (err) {
    log.error("routing-metrics", "Sweep failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    running = false;
  }
}

/**
 * Start the routing-metrics cron. Returns the ScheduledTask (so the caller can
 * stop it on shutdown) or null when the sweep is disabled or the cron expression
 * is invalid. Never throws — a misconfigured schedule must not crash startup.
 */
export function startRoutingMetricsCron(): ScheduledTask | null {
  if (!env.ROUTING_METRICS_ENABLED) {
    log.info("routing-metrics", "Sweep is disabled (ROUTING_METRICS_ENABLED=false)");
    return null;
  }
  if (!cron.validate(env.ROUTING_METRICS_CRON)) {
    log.error("routing-metrics", "Invalid ROUTING_METRICS_CRON; sweep not scheduled", {
      cron: env.ROUTING_METRICS_CRON,
    });
    return null;
  }

  const task = cron.schedule(env.ROUTING_METRICS_CRON, () => void tick(), {
    timezone: "UTC",
  });
  log.info("routing-metrics", "Sweep scheduled (UTC)", { cron: env.ROUTING_METRICS_CRON });
  return task;
}
