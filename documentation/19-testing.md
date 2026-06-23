# 19 — Automated Testing

The test suite is built **incrementally**.

- **Increment 1** — harness + **pure, deterministic core logic** (crypto, key
  generation, pricing math, adapter selection/translation, rate-limit
  classification, the circuit breaker).
- **Increment 2** — **HTTP-boundary integration tests** for auth and the
  session-protected routes (`requireGatewayAuth`, `/provider-keys`, `/api-keys`)
  using `supertest`, with Clerk + the service layer mocked.
- **Increment 3** — the **`/openai/v1/chat/completions` proxy route**
  (non-streaming): cost injection, preflight 400s, upstream-error forwarding, and
  validation mapping. The orchestrator (`executeWithFallback`) is the mock seam;
  the route's own post-fetch logic runs for real.
- **Increment 4** — the **reliability layer** (`lib/fetch-retry.ts` +
  `lib/fallback.ts`): HTTP/network retry classification, backoff schedule,
  `Retry-After`, and abort handling; plus provider-fallback orchestration
  (preflight, success, terminal upstream errors, failover, circuit-breaker skips,
  chain-exhausted re-surfacing, and `ProviderValidationError` handling).
- **Increment 5** — the **streaming translation logic**: the Anthropic SSE→OpenAI
  stream translator's deep cases (tool-call streaming, malformed/thinking blocks,
  cache usage through `message_stop`, multi-`message_delta`, error events, control
  events) and `proxy-shared` pure surface (`extractStreamedAssistantText`, timeout
  resolution, the per-attempt `createAttemptDeadline`).
- **Increment 6** — the **handler-level harness** (`openai-proxy.handler.test.ts`):
  invokes the route's POST handler directly with synthetic `req`/`res`, so the
  AbortController is under test control. Covers the surfaces supertest can't reach
  — the **streaming loop wiring** (passthrough byte-forwarding + `gateway_metadata`
  append; translate-mode OpenAI-shaped SSE + `gateway_metadata` before `[DONE]`)
  and the **abort-dependent error mappings** (network→502, per-attempt-timeout→504,
  client-disconnect→499, global-timeout→504).
- **Increment 7** — **guardrail + budget enforcement** through the same harness
  (`openai-proxy.enforcement.test.ts`): safety block→403 / PII-mask adoption,
  usage block→400, output block→403-with-billed-`ok`-row / output mask, and the
  budget policy switch (`hard_stop`→403 + recorded action, under-budget spend
  recording, `fallback_model` rerouting, `notify_only` pass-through). The guardrail
  engine is the mock seam; the route's enforcement wiring runs for real.

CI and the remaining surfaces are still deferred — see *Out of scope* below.

## Framework

[Vitest](https://vitest.dev). It runs the TypeScript source directly via esbuild
(no `ts-node` / `ts-jest`), supports `vi.mock`, and injects a test env without a
separate setup file. The production build (`npm run build` → `tsc`) is unchanged.

## Commands

| Command | What it does |
|---|---|
| `npm test` | Run all tests once (`vitest run`). |
| `npm run test:watch` | Watch mode for local development. |
| `npm run test:coverage` | Run with coverage (text table + `coverage/coverage-summary.json`). |

## Conventions

- **Co-located:** each test sits next to its module as `<module>.test.ts`
  (e.g. `src/lib/crypto.test.ts`). Glob: `src/**/*.test.ts`.
- **No globals:** every test imports `{ describe, it, expect, vi }` from `vitest`
  explicitly, so `tsconfig` `types` stays untouched.
- **Test the public surface:** assert exported behavior and the documented
  contracts (see the per-domain docs), not private helpers.
- **Excluded from the build:** `tsconfig.json` excludes `**/*.test.ts` and
  `vitest.config.ts`, so `npm run build` never emits tests into `dist/`.

## Test environment (important)

`src/config/env.ts` Zod-validates `process.env` at import time and calls
`process.exit(1)` if anything is missing. `src/lib/crypto.ts` reads
`ENCRYPTION_KEY` into a module-level key on load. So any module that imports them
transitively needs a valid env **before** import.

`vitest.config.ts` provides this via `test.env` — dummy, non-secret values that
only satisfy the schema (no test makes a real network/DB call):

```
NODE_ENV=test
ENCRYPTION_KEY=<64 hex chars>   # all-zero is a valid AES-256-GCM key for tests
SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CLERK_PUBLISHABLE_KEY, CLERK_SECRET_KEY
```

## Mocking

Most pure targets need no mocking. Where a module touches Supabase/Clerk we mock
at the module boundary with `vi.mock` (replacing the module means its
Supabase/env imports never run):

- **`pricing.test.ts`** mocks `services/pricing.service`; `getModelPricing` is
  stubbed per-test to drive `calculateCostUsd`.
- **Integration tests** mock `@clerk/express` (`getAuth`) and the relevant
  `services/*.service` module, then drive the real router/middleware through
  `supertest`. The route logic and Zod validation run for real.

## Integration tests (routes & middleware)

`src/index.ts` starts a server, cron, and Supabase at import time, so tests never
import it. Instead, `src/test-helpers/express-app.ts` (`makeTestApp`) builds a
minimal app that mirrors the parts that matter — `express.json()` and the same
global 500 error handler — and mounts the real router/middleware under test.
`res.locals.abortSignal` is undefined in tests (services receive
`signal: undefined`, exactly as on a request that finishes before the timer).

`test-helpers/` is excluded from both the `tsc` build and coverage.

Key invariant under test: **`orgId` always comes from auth, never the request
body** — `provider-keys.route.test.ts` sends a spoofed `orgId` in the body and
asserts the service is still called with the authenticated org.

### The proxy route (`openai-proxy.route.test.ts`)

The chat-completions route is large and dependency-heavy. The test mocks one
seam — `executeWithFallback` (it owns provider-key fetch + the upstream HTTP
call) — via `vi.mock(..., importActual)` so the sibling helpers
(`buildAttemptList`, `extractReliabilityConfig`, `pickProviderOverride`) stay
real. Guardrails/budget are disabled (config getters return `null`), cost +
background logging are stubbed, and the **real `openaiAdapter`** is returned so
`parseResponse` runs for real. `req.gateway` is injected by a tiny middleware
(auth is mounted separately in `index.ts`, not by the router).

> **Known harness limit — why some paths use a handler-level harness instead.**
> `req` is a Readable stream; once `express.json()` consumes the body it emits
> `end`→`close` *before* the handler's async work finishes, which trips the route's
> client-disconnect `controller.abort()`. So in the `catch` block
> `controller.signal.aborted` is unavoidably `true` under supertest, and the
> streaming loop (gated on `controller.signal`) aborts on its first iteration.
> The deterministic paths (success, preflight 400s, upstream-error forwarding,
> `ProviderValidationError`→400) are covered here; the abort-dependent mappings and
> the streaming loop are covered by the **handler-level harness** below, which owns
> `req`/`res` and therefore the abort signal.

### The handler-level harness (`openai-proxy.handler.test.ts`)

The shared harness lives in `test-helpers/proxy-handler.ts` (`getChatHandler`,
`makeReq`, `makeRes`, `invokeChat`): it extracts the route's bare async handler
from the router's layer stack and calls it with hand-built `req`/`res` mocks (no
supertest, no `express.json()`). Because the test owns `req`, the AbortController
only trips when the test fires `req.emit("close")` or a faked global-timeout timer
— letting the abort-dependent error mappings and the streaming loop be asserted
faithfully. The upstream is a real `Response` whose `.body` is a web `ReadableStream`
(the route reads it via `getReader()`), and the real `openai`/`anthropic` adapters
drive passthrough vs translate streaming. Mock seams match `openai-proxy.route.test.ts`
(orchestrator + config getters + logging). The global-timeout test uses fake timers;
everything else uses real ones.

Two files build on this harness:
- `openai-proxy.handler.test.ts` — streaming loop + abort error mappings.
- `openai-proxy.enforcement.test.ts` — guardrail + budget enforcement, additionally
  mocking the guardrail engine (`runSafetyGuardrails`/`runUsageGuardrails`/
  `runOutputGuardrails`) and the budget service so each policy branch is driven
  deterministically. `selectAdapter` stays real (usage-phase + budget-fallback model
  resolution run for real).

### The reliability layer (`fetch-retry.test.ts`, `fallback.test.ts`)

`fetch-retry.ts` is fully self-contained, so its test mocks the four ambient
dependencies directly: the global `fetch` is a queued `vi.fn`, **fake timers**
(`vi.useFakeTimers`) drive the backoff sleeps to completion via a `settle()`
helper (`runAllTimersAsync`), `Math.random` is stubbed to `0` so jitter drops out
and delays equal the documented base schedule (500ms → 1500ms), and the system
clock is fixed so HTTP-date `Retry-After` parsing is deterministic.

`fallback.test.ts` mocks the orchestrator's external seams — `selectAdapter`,
`getDecryptedProviderKey`, `fetchWithRetry`, and the circuit breaker — while
keeping `createAttemptDeadline` and the rate-limit helpers real. A tiny
`makeAdapter` stub provides just `id` + `buildUpstream`; `registerAdapters` drives
`selectAdapter` from a provider+model map. The pure helpers (`pickProviderOverride`,
`extractReliabilityConfig`, `buildAttemptList`) need no mocking.

## What's covered in this increment

| Module | Focus | Lines |
|---|---|---|
| `lib/gateway-keys.ts` | `ag_live_` generation, SHA-256 hashing, prefix detection | 100% |
| `lib/crypto.ts` | AES-256-GCM roundtrip, auth-tag tampering, key preview | 100% |
| `lib/pricing.ts` | OpenAI vs Anthropic cost (cached subset, 5m/1h cache-write buckets, rounding) | 100% |
| `providers/registry.ts` | `selectAdapter` namespace / override / inference precedence | 100% |
| `lib/rate-limit.ts` | error classification + header → snapshot normalization | ~95% |
| `lib/circuit-breaker.ts` | open/close/expiry window (fake timers) | 100% |
| `providers/openai.adapter.ts` | `resolveModel`, `buildUpstream`, usage parsing | ~72% |
| `providers/anthropic.adapter.ts` | request/response translation, usage, full streaming translator (tool calls, cache, multi-delta, error, control events) | high |
| `middleware/gateway-auth.ts` | `ag_live_` key + Clerk session fallback, 401/400/500 paths | 100% |
| `routes/provider-keys.route.ts` | CRUD, Zod validation, org-from-auth invariant, 401/404/500 | ~94% |
| `routes/api-keys.route.ts` | create/list/revoke, Zod validation, 400/401/404 | ~91% |
| `routes/openai-proxy.route.ts` | non-streaming (supertest); streaming loop + abort mappings (handler harness); guardrail safety/usage/output + budget hard_stop/fallback/notify enforcement | medium-high |
| `lib/fetch-retry.ts` | retryable-status/network classification, backoff schedule, `Retry-After` (numeric + HTTP-date), abort, body cancel | 100% |
| `lib/fallback.ts` | pure helpers; orchestration: preflight, success, terminal 401/500 (breaker), failover, circuit-open skip, chain-exhausted re-surface, validation handling | high |
| `routes/proxy-shared.ts` | `extractStreamedAssistantText`, total/per-attempt timeout resolution, `createAttemptDeadline` (timer/parent-abort/dispose), `PerAttemptTimeoutError` | high |

> **Coverage display quirk:** the `text` reporter cosmetically omits some
> 100%-covered TS files from its table (same on the v8 and istanbul providers).
> `coverage/coverage-summary.json` (json-summary reporter) has the accurate
> per-file numbers — treat it as the source of truth. The pass/fail of the suite,
> not the coverage %, is what gates correctness.

## Out of scope (future increments)

- The **`auto` intelligent-routing** path (`resolveRoute` / `selectCostAwareModel`
  → the `routing` block + routing log fields) and the `openai-responses` /
  `openai-models` routes. (The handler harness drives these too — supply a
  routing-shaped body and mock the routing engine.)
- Mid-stream **`clientGone` handling** (client disconnects partway through the
  stream) and the streaming **output-guardrail** detect pass — both reachable via
  the handler harness but not yet asserted.
- Cost-aware / `auto` routing, the guardrails engine, and the deep Anthropic
  streaming cases.
- CI (GitHub Actions) and coverage thresholds.
