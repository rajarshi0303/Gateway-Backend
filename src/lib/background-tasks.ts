import { createLogger } from "./logger";

// Tracker for detached "fire-and-forget" work (currently the request_logs
// writes scheduled off the proxy hot path). Bare `void promise.catch(...)` has
// two failure modes this module closes:
//
//   1. Unbounded fan-out. A request can schedule several detached writes (the
//      terminal row + up to MAX_FALLBACK_TARGETS intermediate failover rows).
//      If Supabase degrades, these accumulate without limit and grow the heap —
//      worse when payload logging is on, since each entry can carry a large
//      request/response body. We cap concurrency and DROP past the cap: a log
//      row is best-effort observability, never worth unbounded memory.
//
//   2. No drain on shutdown. On SIGTERM/SIGINT (every rolling deploy) the
//      process would exit with detached writes still in flight, dropping the
//      tail. `drainBackgroundTasks` lets the shutdown handler await them.

// Max concurrent background tasks. Sized generously: a healthy insert finishes
// in tens of ms, so this is only ever approached when the DB is wedged — at
// which point dropping is the correct behaviour. Tune down if payload logging
// is widely enabled (entries are larger) or up for very high steady throughput.
const MAX_CONCURRENT = 200;

const log = createLogger();

let inFlight = 0;
let dropped = 0;
const pending = new Set<Promise<void>>();

/**
 * Schedule a detached background task. Errors are routed to `onError` (the task
 * itself must never reject unhandled). When MAX_CONCURRENT tasks are already in
 * flight the task is dropped and counted rather than queued — best-effort work
 * must not be allowed to grow memory without bound.
 */
export function runBackgroundTask(
  task: () => Promise<void>,
  onError: (err: unknown) => void,
): void {
  if (inFlight >= MAX_CONCURRENT) {
    dropped++;
    // Surface the first drop and then periodically, so silent loss under a DB
    // stall is observable without flooding the log.
    if (dropped === 1 || dropped % 100 === 0) {
      log.error("background", "Task dropped", { inFlight, cap: MAX_CONCURRENT, dropped });
    }
    return;
  }

  inFlight++;
  let started: Promise<void>;
  try {
    started = task();
  } catch (err) {
    // Defensive: a well-formed async task rejects rather than throwing
    // synchronously, but a thrown error here must still settle the counter.
    inFlight--;
    onError(err);
    return;
  }
  const tracked = started
    .catch(onError)
    .finally(() => {
      inFlight--;
      pending.delete(tracked);
    });
  pending.add(tracked);
}

/** Number of background tasks currently in flight (for health checks / tests). */
export function backgroundInFlightCount(): number {
  return inFlight;
}

/**
 * Await the in-flight background tasks, up to `timeoutMs`. Called on graceful
 * shutdown so the tail of detached log writes lands before the process exits.
 * Loops because an in-flight request that finishes during the drain can enqueue
 * a new write after the initial snapshot; bounded overall by the deadline.
 */
export async function drainBackgroundTasks(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (pending.size > 0 && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const timer = new Promise<void>((resolve) => {
      const t = setTimeout(resolve, remaining);
      // Don't let the drain timer itself keep the event loop alive.
      if (typeof t.unref === "function") t.unref();
    });
    await Promise.race([Promise.allSettled([...pending]), timer]);
  }
}
