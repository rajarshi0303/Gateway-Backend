# 05 — Reliability

## Purpose
Make a single inbound request survive transient upstream failures via **retries**,
**provider fallback**, and **layered timeouts**, while never blocking the client
on best-effort work (logging) and draining cleanly on deploy.

## Key files
- [src/lib/fetch-retry.ts](../src/lib/fetch-retry.ts) — per-attempt HTTP retry
- [src/lib/fallback.ts](../src/lib/fallback.ts) — multi-provider failover orchestrator
- [src/lib/circuit-breaker.ts](../src/lib/circuit-breaker.ts) — per-provider health tracking
- [src/routes/proxy-shared.ts](../src/routes/proxy-shared.ts) — timeout resolution + per-attempt deadlines
- [src/lib/background-tasks.ts](../src/lib/background-tasks.ts) — bounded fire-and-forget + shutdown drain
- [src/index.ts](../src/index.ts) — server-level timeouts + graceful shutdown

## 1. Per-attempt HTTP retry (`fetchWithRetry`)
Retries **429 + 5xx (≠501)** and transient socket errors (`ECONNRESET`,
`ETIMEDOUT`, `ECONNABORTED`, incl. via `err.cause`). Default **3 attempts**.
- Honors `Retry-After` (delta-seconds or HTTP-date); else jittered exponential
  backoff: `500ms → 1500ms → ×2`, capped 8s, +0–30% jitter (thundering-herd
  guard).
- Drains the discarded response body before backing off (frees the socket).
- **Abort is terminal** — a caller abort (timeout/disconnect) during the call or
  backoff is never retried; it propagates so the route classifies 504/499.
- **Duplicate-billing window**: a socket drop *after* the provider processed the
  request can bill twice on retry/fallback. Documented + accepted for v1; chat
  completions persist nothing upstream unless `store` is set.

## 2. Circuit breaker (`circuit-breaker.ts`)
Tracks per-provider health in process memory. When a provider produces a genuine
health failure (**5xx**, **timeout**, **network error**) during a fallback-eligible
attempt, its breaker is opened for **5 minutes**. Subsequent requests skip that
provider immediately — logged as `error_type = circuit_open`, `latency_ms = 0` —
and route straight to the next fallback target.

**Does NOT trip on 429** (rate-limited ≠ down) or 4xx client errors (our request
is bad, not the provider).

**Probe-through**: if the primary's breaker is open and there is no fallback target,
the request is let through anyway — there is no alternative, and the provider may
have recovered. A successful response calls `recordSuccess`, which clears the breaker.

**State is ephemeral**: a process restart clears all open breakers (clean slate on deploy).
Implemented as a module-level `Map<provider, { openUntil, failureCount }>` — the same
TTL-cache pattern used by `org-settings.service.ts`.

Integration point in `executeWithFallback`: after adapter resolution, before the
Supabase key fetch — saves a DB round-trip for a known-dead provider.

## 3. Provider fallback (`executeWithFallback`)
Owns the attempt loop. Builds `[primary, …targets]` (caller-supplied via the
body's `fallback.targets`, capped at **5**, malformed dropped). For each target:
resolve adapter → fetch+decrypt org key → `buildUpstream` → `fetchWithRetry`.

**Fallover eligibility** (`isFallbackEligibleStatus`): only **429** and
**5xx (≠501)**, plus retryable network/per-attempt-timeout errors.
- **401/403 are terminal** — a bad/revoked key is a config error another
  provider can't fix; failing over would mask it. Returned to the client as-is.
- **Skips** (unknown model / missing key / untranslatable target) are logged as
  intermediate rows and the chain continues.
- If the chain exhausts via skips *after* a real failure, the **real** upstream
  error is re-surfaced (502/504), not a misleading 400.

**Hard invariant**: this module NEVER writes to the Express response. Fallback
can therefore only happen pre-first-byte. The route is the sole response writer.

`AttemptCtx` is mutated so the route's catch/log reflects the last attempt
(`resolvedProvider`/`resolvedModel`/`upstreamStartMs`). `alreadyLoggedTerminalFailure`
tells the route to omit status-code/error-type/rate-limit on its terminal row so
a resurfaced failure isn't double-counted.

## 4. Timeouts (four layers)
| Layer | Bounds | Default | Configurable via |
|---|---|---|---|
| Global / whole-request | all attempts + retries + stream | 300s (clamp 1s–600s) | body `timeout.totalMs` |
| Per-attempt | one upstream attempt | 150s **iff fallback active**, else = total | body `timeout.perAttemptMs` |
| `headersTimeout` | client header receipt | 60s | — |
| `requestTimeout` | full request body receipt | 300s | — |
| Route middleware | non-`/openai` handler exec | 15s | — |

- One global `AbortController` per request; `timedOut` flag distinguishes **504**
  (timeout) from **499** (client disconnect).
- `createAttemptDeadline` makes a **child** controller per attempt, linked to the
  global signal (parent abort propagates down). Its timer is **cleared once
  headers arrive** so a long streaming body is bounded only by the global
  deadline — not cut off mid-stream by the per-attempt timer.
- Lone attempt (no fallback) keeps the full ceiling so slow reasoning models
  (o1/o3) that take 30–120s to first token aren't cut early.

## 5. Background logging + drain (`background-tasks.ts`)
- `logRequestInBackground` schedules the DB write via `runBackgroundTask` — the
  handler returns the moment the client response flushes (no held DB connection).
- **Bounded fan-out**: `MAX_CONCURRENT = 200`; past the cap, tasks are **dropped
  and counted** (logged at first drop + every 100) rather than queued — a log row
  is best-effort observability, never worth unbounded heap growth.
- **Drain on shutdown**: `SIGTERM`/`SIGINT` → `server.close()` then
  `drainBackgroundTasks(5s)` so the in-flight tail of writes lands before
  `process.exit(0)`. The drain loops because a finishing request can enqueue a
  new write after the snapshot.

## Failure scenarios covered
Transient upstream 5xx/429, dropped sockets, hung upstream (global + per-attempt
timeouts), client disconnect, slowloris, single-provider outage (failover),
deploy-time log-tail loss (drain), DB backpressure (drop-not-OOM).

## Known gaps / risks
- **No inbound rate limiting / quota enforcement** per org/key.
- **No default/org-level fallback** — resilience is opt-in per request body.
- **No idle/inter-chunk stream timeout** — a mid-stream stall is bounded only by
  the 300s global timer.
- **Silent log drops** under DB stress have no dead-letter/replay (risky if logs
  drive billing); the log insert itself has no retry.
- **No idempotency key** sent upstream (duplicate-billing window).

## Dependencies
`AbortController`/`AbortSignal` (Node 18+ fetch/undici), the Supabase client for
log writes, `rate-limit.ts` for error classification on failover rows, and
`circuit-breaker.ts` for per-provider health state.
