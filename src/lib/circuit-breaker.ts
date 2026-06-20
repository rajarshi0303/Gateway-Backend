// Per-provider circuit breaker — tracks health in memory for the lifetime of
// the process. When a provider produces a genuine health failure (5xx, timeout,
// network error), its breaker is opened for OPEN_DURATION_MS. While open, the
// fallback orchestrator skips that provider immediately rather than paying the
// full attempt + retry latency.
//
// Design: single-failure trips the breaker. By the time executeWithFallback
// sees a failure, fetchWithRetry has already exhausted its retry budget (up to
// 3 HTTP-level attempts), so one failover-eligible failure == 3 failed attempts.
//
// State is intentionally ephemeral: a process restart clears all open breakers,
// giving every provider a clean slate — acceptable (and often desirable) on deploy.
//
// The breaker is per-provider (not per-org): if a provider endpoint is down,
// it's down for all orgs sharing this gateway process.

import { createLogger } from "./logger";

const log = createLogger();

const OPEN_DURATION_MS = 5 * 60 * 1_000; // 5 minutes

interface BreakerState {
  // epoch ms after which the breaker auto-resets on the next probe.
  openUntil: number;
}

// Module-level singleton — one entry per provider that is currently open.
const breakers = new Map<string, BreakerState>();

/**
 * Returns true if the provider is currently open (unhealthy — skip it).
 * Lazily evicts entries whose window has expired so the map stays lean.
 */
export function isOpen(provider: string): boolean {
  const s = breakers.get(provider);
  if (!s) return false;
  if (Date.now() < s.openUntil) return true;
  // Window expired — reset to closed. The next request probes the provider;
  // if it fails again, recordFailure re-opens the window.
  breakers.delete(provider);
  return false;
}

/**
 * Records a health failure for this provider. Opens (or extends) the breaker
 * window. Should only be called for genuine provider-health failures:
 * 5xx responses, per-attempt timeouts, and network errors. NOT for 429
 * (provider is up, just rate-limiting) or 4xx client errors.
 */
export function recordFailure(provider: string): void {
  breakers.set(provider, { openUntil: Date.now() + OPEN_DURATION_MS });
  log.warn("circuit-breaker", "Provider opened", { provider, recoversInMin: OPEN_DURATION_MS / 60_000 });
}

/**
 * Records a successful upstream response for a provider that was previously
 * open. Clears the breaker so subsequent requests skip the isOpen() check.
 * No-op when the provider is already closed (common case).
 */
export function recordSuccess(provider: string): void {
  if (breakers.has(provider)) {
    log.info("circuit-breaker", "Provider recovered — breaker reset to closed", { provider });
    breakers.delete(provider);
  }
}
