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
- **Increment 8** — **intelligent routing** (`model: "auto"`): the routing engine
  (`routing/engine.test.ts` — goal ranking, candidate scoping to configured
  providers, feature→policy resolution + default/hardcoded fallback,
  required-capability filtering, preferred-provider/model soft narrowing, and the
  input-token pin), the routing-policies CRUD route
  (`routing-policies.route.test.ts` — validation, 409 on duplicate feature/second
  default), plus the route's routing wiring (`openai-proxy.routing.test.ts`)
  through the handler harness — resolved model on the attempt list, the `routing`
  block surfaced (top-level non-streaming / inside `gateway_metadata` streaming),
  and the routing log fields. The engine runs for real; only its DB seams + the
  pricing cache are mocked.
- **Increment 9** — the **streaming edge paths** (`openai-proxy.streaming.test.ts`):
  mid-stream **client disconnect** (a failing `res.write` trips `clientGone` →
  reader cancelled, `gateway_metadata` suppressed, terminal row
  `error`/`client_disconnect`, no spend recorded) for both passthrough and
  translate adapters, and the streaming **output-guardrail detect pass**
  (assistant text reconstructed from the assembled SSE and run through output
  guardrails in observe-only `streaming: true` mode; violations logged; bytes
  unchanged; skipped entirely when no output guardrail is active).
- **Increment 11** — the **`openai-responses` + `openai-models` routes**
  (`openai-responses.route.test.ts`, `openai-models.route.test.ts`): the two
  OpenAI-only passthrough routers. Unlike chat, they call `fetchWithRetry`
  directly (no fallback chain), so that is the upstream mock seam; `selectAdapter`,
  the Responses/Models upstream builders, and `normalizeResponsesUsage` stay real.
  Covers `/v1/responses` non-streaming (cost injected into `usage`, unknown-model
  400, non-OpenAI→`unsupported_provider` 400 logged against the routed provider,
  missing-key 400, classified upstream-error forwarding), streaming
  (`gateway_metadata` appended after `[DONE]`, mid-stream disconnect → no cost,
  upstream error wrapped as a synthetic SSE event), guardrails (safety block→403
  with **no** request_logs row, non-streaming output block→403 on a billed `ok`
  row), the sub-resource proxies (GET retrieve / DELETE / cancel observability-only
  rows with zero tokens, missing-key 400, upstream-error forwarding), and
  `/v1/models` (verbatim list, missing-key 400, bad-key 401 passthrough,
  network→502). No request_logs row is written for `/v1/models`.

- **Increment 12** — **mock HTTP end-to-end smoke tests** (`e2e-smoke.test.ts`):
  a real HTTP request driven through the whole stack via `supertest` +
  `makeTestApp`, mounted as production does (`requireGatewayAuth` then the chat
  router). The **only** mocked boundary is the global `fetch` (the real
  external-provider seam) plus the DB/Clerk-backed service functions and
  background loggers — so auth, `selectAdapter`, `buildAttemptList` +
  `executeWithFallback` + `fetchWithRetry` + circuit-breaker, both adapters, and
  `calculateCostUsd` all run for real. **Zero cost, zero real provider calls.**
  Covers: OpenAI + Anthropic non-streaming success (cross-provider translation +
  cost injection + correct upstream host/auth header), invalid-key 401,
  missing-key + unknown-model preflight 400s, verbatim upstream-error forwarding,
  a 429→fallback failover, a real-engine keyword safety block (403, no upstream
  call, no request_logs row), a budget hard-stop 403, and end-to-end cost-math
  correctness. (Streaming success uses the handler harness — see its note.)
  **Extended** with: Clerk **session** auth (success + unauthenticated 401),
  `model: "auto"` **intelligent routing** (routing block surfaced), budget
  **`fallback_model`** rerouting, **PII safety mask** + non-streaming **output
  block**, **rate-limit header** forwarding, opt-in **payload logging**, and the
  **`/v1/responses` + `/v1/models`** routers through the full app. The PII-mask
  E2E test surfaced a real bug — `scanPiiInContent` (`detectors/pii.ts`) returned
  `total: 0` for chat/Responses content because the result object read `total`
  before the masking pass mutated it, so the **input** PII guardrail never
  masked/blocked. Fixed (bind `masked` before returning) and locked with a new
  `detectors/pii.test.ts`.

- **Increment 13** — **live routing metrics**
  (`services/routing-metrics.service.test.ts` + a new block in
  `routing/engine.test.ts`): the cache/sweep contract (Supabase + env mocked) —
  Map keyed `provider:model` with typed fields, cache hit / TTL re-fetch (fake
  timers), fail-open empty Map not cached on DB error or exception, and
  `runMetricsSweep` calling `refresh_routing_metrics` with the configured window,
  invalidating the cache on success, throwing on a DB error — plus the engine
  integration: `getRoutingMetrics` mocked (empty Map by default so prior cases
  keep testing catalog fallback), `fastest` preferring live latency above the
  request-count threshold and falling back below it / on null latency,
  `best_quality` scaling quality by success rate (winner flip), `balanced` adding
  the reliability dimension only when live data exists, and the fail-open path.
  The `openai-proxy.routing.test.ts` + `e2e-smoke.test.ts` harnesses gained a
  `getRoutingMetrics` mock so the new engine dependency stays off the network.

- **Increment 14** — **cost anomaly detection**
  (`services/cost-anomaly.service.test.ts` + `routes/budgets.route.test.ts`):
  the anomaly sweep's decision contract (Supabase + env + budget-service seams
  mocked) — flags a day when spend ≥ multiplier × baseline with all guards passing
  (asserts the `cost_anomalies` upsert, `anomaly_detected` action, and one email),
  and does **not** flag when the ratio is under the multiplier, the day is below the
  min-spend floor, `days_with_data` is under the minimum, or the baseline is zero;
  disabled orgs skip the scan entirely; **idempotency** — a pre-existing row for the
  day still upserts but fires no duplicate action/email; per-org failures are
  isolated and counted; and the org-listing failure path. The budgets route tests
  cover `GET /budgets` returning `recentAnomalies`, `PUT /budgets` round-tripping the
  anomaly fields (and applying defaults when omitted), and a sub-1× multiplier → 400
  with the service untouched. The `cost_anomaly_scan` SQL function is exercised
  indirectly (RPC result mocked) — it can't run under Vitest without a DB; it's
  covered by the manual verification in [20-cost-anomaly.md](../documentation/20-cost-anomaly.md).

- **Increment 15** — **live quality score** (extends `routing_metrics`;
  `routing/engine.test.ts` + `services/routing-metrics.service.test.ts`): the
  `metricsEntry` fixture gained the quality fields (defaulting to no live quality so
  prior cases keep testing catalog fallback), and the service test asserts the new
  `average_confidence`/`evaluation_count`/`live_quality_score` columns are selected
  and mapped (numeric + null + count-defaults-0). Engine behavior cases:
  `best_quality` prefers `live_quality_score` over catalog when
  `evaluation_count >= ROUTING_QUALITY_MIN_EVAL_COUNT` (a low-catalog model wins) and
  falls back to `catalog.qualityScore` below the threshold; `balanced` shifts its
  winner when live quality diverges from catalog quality (two same-cost/latency/quality
  variants where quality is the only non-uniform dimension). The SQL derivation in
  `refresh_routing_metrics` (migration 039) is covered by the manual verification in
  [14-routing.md](../documentation/14-routing.md).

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
- **Excluded from the build:** `tsconfig.json` excludes `**/*.test.ts`,
  `vitest.config.ts`, and `src/test-helpers`, so `npm run build` never emits
  tests or harnesses into `dist/`.
- **No real network (enforced):** a Vitest `setupFiles` entry
  (`src/test-helpers/setup-network-guard.ts`) installs a guard as the default
  global `fetch` that **rejects** every call, re-applied before each test. A test
  that forgets to stub `fetch` (or mock `fetchWithRetry` / the service layer)
  fails loudly instead of opening a socket — guaranteeing **$0 provider cost and
  zero external network**. Tests that need an upstream call stub `fetch`
  themselves; `vi.unstubAllGlobals()` restores the guard. Self-tested in
  `setup-network-guard.test.ts`.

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

Five files build on this harness:
- `openai-proxy.handler.test.ts` — streaming loop + abort error mappings.
- `openai-proxy.enforcement.test.ts` — guardrail + budget enforcement, additionally
  mocking the guardrail engine (`runSafetyGuardrails`/`runOutputGuardrails`/
  `runOutputGuardrails`) and the budget service so each policy branch is driven
  deterministically. `selectAdapter` stays real (budget-fallback model
  resolution run for real).
- `openai-proxy.routing.test.ts` — intelligent-routing wiring with the routing
  engine running for real (see *Intelligent routing* above).
- `openai-proxy.streaming.test.ts` — mid-stream disconnect + the streaming
  output-guardrail detect pass. The disconnect is simulated with
  `makeRes({ failWriteAfter: 0 })`: after N writes every `res.write()` returns
  `false`, which the route reads as a dead socket (`clientGone`) — the in-test
  equivalent of the supertest request-stream close, but fired exactly when the
  test wants it (here, on the first streamed chunk).

The harness also exposes `getRouteHandler(router, method, path)` — a generic
variant of `getChatHandler` that locates a route layer by HTTP method + path, for
routers with more than one route (the responses router has POST `/v1/responses`
plus the GET/POST/DELETE sub-resource routes). `makeReq` takes an optional third
`extras` arg to merge extra `Request` fields (`params`, `originalUrl`) the
sub-resource proxies read, and `makeRes` implements `res.send()` (the passthrough
routes forward bodies with `send`, not `json`).

### The passthrough routes (`openai-responses.route.test.ts`, `openai-models.route.test.ts`)

These OpenAI-only routers don't go through `executeWithFallback`; they call
`fetchWithRetry` directly, so **that** is the upstream mock seam (a queued
`vi.fn` returning real `Response`s). `getDecryptedProviderKey` is mocked;
`selectAdapter`, `buildResponsesUpstream`/`buildResponsesSubresourceUpstream`/
`buildModelsUpstream`, and `normalizeResponsesUsage` stay real so model
resolution and usage shaping run for real. The responses test additionally mocks
the guardrail config getter + engine (as the chat enforcement test does) to drive
the safety/output branches. The mid-stream disconnect reuses
`makeRes({ failWriteAfter: 0 })`.

### The E2E smoke suite (`e2e-smoke.test.ts`)

The most "real" tests in the suite: a `supertest` request enters the same Express
pipeline production uses (`makeTestApp` mounting `requireGatewayAuth` then the chat
router), and the **only** external seam is the global `fetch`, stubbed with
`vi.stubGlobal` so each upstream is a hand-built `Response` — no socket ever opens
to a provider. Everything between auth and the wire runs for real:
`executeWithFallback`/`fetchWithRetry`/circuit-breaker, both adapters,
`calculateCostUsd` (only its DB lookup `getModelPricing` is mocked, against fixed
rates so cost is asserted exactly). The DB/Clerk-backed services (`lookupGatewayKey`,
`getDecryptedProviderKey`, guardrail/budget config getters) and the background
loggers are mocked. Two harness notes:

- **Streaming uses the handler harness, not supertest** — supertest's request-stream
  auto-close trips the route's mid-stream client-disconnect abort (see the proxy
  route note above), which would suppress the `gateway_metadata` injection. The
  happy-path stream is asserted through `getChatHandler` instead, which owns the
  AbortController. `fetch` (and thus the real passthrough streaming) stays real.
- **Mock state reset** — `vi.clearAllMocks()` clears call history but **not**
  implementations, so `beforeEach` re-asserts the "feature off" defaults
  (guardrails/budget `null`) and resets the per-provider circuit breaker
  (`recordSuccess`) so test order can't leak open state or an over-budget config.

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

### Intelligent routing (`routing/engine.test.ts`)

Runs the real ranking logic and the real `MODEL_CATALOG` + token estimator;
only the I/O seams are mocked. `engine.test.ts` mocks `getConfiguredProviders`,
`getActivePolicies`, and `getModelPricingSync` (a fixed per-model cost map so
the cheapest/balanced winners are deterministic), and asserts the **extreme-goal**
winners by re-deriving them independently from the catalog (min latency / max
quality / min cost score) rather than hardcoding model names — so the tests
validate the selection logic, not a particular catalog snapshot. It also covers
feature→policy resolution (feature policy / default policy / hardcoded fallback),
the required-capability hard filter, preferred-provider/model soft narrowing, and
the input-token pin.

It also mocks `getRoutingMetrics` (defaulting to an empty Map in `beforeEach`, so
the 20+ existing cases keep exercising catalog fallback) and adds a
**live-metrics** block: `fastest` prefers live latency above the request-count
threshold and falls back to catalog below it (and on a null latency),
`best_quality` scales by success rate and can flip the winner, `balanced` folds in
the reliability dimension only when live data exists, and an empty Map proves the
fail-open path uses catalog values without throwing. The **live quality**
additions cover `best_quality`/`balanced` preferring `live_quality_score` over the
catalog when `evaluation_count` meets `ROUTING_QUALITY_MIN_EVAL_COUNT`, and falling
back to `catalog.qualityScore` below it.

The service's own cache/sweep contract is covered separately in
`services/routing-metrics.service.test.ts` (Supabase + env mocked): a Map keyed
`provider:model` with typed fields, cache hit / TTL re-fetch (fake timers), empty
Map not cached on DB error or exception (fail open), and `runMetricsSweep` calling
`refresh_routing_metrics` with the configured window, invalidating the cache on
success, and throwing on a DB error.

`openai-proxy.routing.test.ts` drives the **route's** routing wiring through the
handler harness with the engine running for real (its DB seams + pricing cache
mocked, `selectAdapter` real): it asserts `model: "auto"` resolves onto the attempt
list, the `routing` block is surfaced (top-level for non-streaming, inside the
`gateway_metadata` SSE event for streaming), an org rule wins over the goal, and a
concrete model leaves the response and log fields untouched.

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
| `routes/openai-proxy.route.ts` | non-streaming (supertest); streaming loop + abort mappings + mid-stream disconnect + streaming output-guardrail detect (handler harness); guardrail safety/output + budget hard_stop/fallback/notify enforcement; `auto` routing block + routing log fields | high |
| `routes/openai-responses.route.ts` | non-streaming cost injection + preflight 400s (unknown/unsupported/missing-key) + classified upstream errors; streaming metadata/disconnect/synthetic-error; safety + output guardrails; retrieve/cancel/delete sub-resources | high |
| `routes/openai-models.route.ts` | verbatim list passthrough, missing-key 400, bad-key 401 passthrough, network→502 | high |
| `e2e-smoke.test.ts` (full stack) | real HTTP through auth + route + routing + fallback + adapters + cost, mocking only global `fetch`: OpenAI/Anthropic success, gateway-key + Clerk-session auth, 401/preflight/upstream-error, 429 failover, `auto` routing, budget hard-stop + `fallback_model`, PII mask + output block, rate-limit headers, payload logging, `/v1/responses` + `/v1/models` | end-to-end |
| `guardrails/detectors/pii.ts` | `scanPii` (string) + `scanPiiInContent` (messages / Responses input): redaction, counts/total accuracy (regression guard), non-text parts untouched | high |
| `guardrails/detectors/moderation.ts` | threshold filtering, category selection, fail-open (unset key / empty text / non-2xx / network throw / malformed body), redacted `describeModerationFlags` (names + scores, no content) | high |
| `guardrails/plugins/content-moderation.ts` | detect vs block, empty scan → no violation, reason redaction (no user text leaks); detector mocked as the seam | high |
| `guardrails/detectors/custom-regex.ts` | per-rule detect/mask/block, match counting, `[REDACTED_<LABEL>]` masking, content-walk (chat `messages` + Responses `input`, non-text parts untouched), per-rule flags, redacted `describe()` | high |
| `guardrails/plugins/custom-regex.ts` | plugin decisions (no-rules/no-match → no violation, detect/mask/block, block > mask precedence, redacted reason) + write-time schema validation (invalid regex, ReDoS `safe-regex` reject, flag allowlist, rule-count + pattern-length caps); real detector | high |
| `guardrails/engine.ts` | `isActive`/`hasAnyActiveGuardrail` for list-based `custom_regex` (empty/all-disabled → inactive), end-to-end mask + block through the real registry | high |
| `routing/engine.ts` | goal ranking, candidate scoping, feature/default/hardcoded policy resolution, required-capability filter, preferred soft narrowing, input-token pin, live-metrics integration (fastest/best_quality/balanced + fail-open) | high |
| `services/routing-metrics.service.ts` | Map shape + typing, cache hit / TTL re-fetch, fail-open empty Map (not cached), sweep RPC call / cache invalidation / error throw | high |
| `routes/routing-policies.route.ts` | CRUD, Zod validation, 409 on duplicate feature/second default, catalog endpoint | high |
| `services/whatif.service.ts` | counterfactual arithmetic (real `calculateCostUsd`), signed savings, `unpriced_target` short-circuit, empty-slice + RPC-error fail-safe zeros, facet mapping/fail-open | high |
| `routes/whatif.route.ts` | 200 shape, 400 on missing/invalid query, 422 on unpriced target, 401 unauthenticated, org from session | high |
| `lib/fetch-retry.ts` | retryable-status/network classification, backoff schedule, `Retry-After` (numeric + HTTP-date), abort, body cancel | 100% |
| `lib/fallback.ts` | pure helpers; orchestration: preflight, success, terminal 401/500 (breaker), failover, circuit-open skip, chain-exhausted re-surface, validation handling | high |
| `routes/proxy-shared.ts` | `extractStreamedAssistantText`, total/per-attempt timeout resolution, `createAttemptDeadline` (timer/parent-abort/dispose), `PerAttemptTimeoutError`, `pickMetadata`/`stripGatewayMetadata` (supported-key persistence incl. `prompt_name`/`prompt_version`, upstream stripping) | high |
| `hallucination/judge.ts` | verdict parse/validate/clamp, fail-open (unset key / empty completion / non-2xx / network throw / non-JSON / invalid verdict / out-of-range confidence), platform-key + judge-model call shape | high |
| `hallucination/evaluate.ts` | verdict → `request_logs` UPDATE by `gateway_request_id`; judge-null → no write; DB-error / 0-rows never throw; `extractMessagesText` (string + multimodal parts) / `extractChatCompletionText`; `scoreInput` → enriched `response_score` in the same UPDATE, omitted → verdict-only | high |
| `scoring/response-score.ts` | `computeResponseScore` weighted blend + re-normalization over present components; reliability per-retry decay + error floor; latency band boundaries; missing trustworthiness not zero-filled; confidence clamp; version + inputs round-trip | high |
| `services/hallucination.service.ts` | active-config read (enabled + valid rate), fail-closed on error (not cached), TTL cache, defaults, upsert + cache invalidation | high |
| `routes/hallucination.route.ts` | GET settings, PUT valid config, Zod rejects bad/missing `sampleRate`, accepts every allowed rate | high |
| `routes/openai-proxy.hallucination.test.ts` | route wiring: sampled → background eval with prompt+completion; disabled/not-sampled → skipped; sampling boundary via `Math.random` spy; response unchanged | high |
| `services/failure-intelligence.rules.ts` | signal→cluster mapping incl. the 401/403 `auth` split and the 4xx merge; severity escalation (inherently-critical, dominant-share, spike); trend/`delta_pct` incl. null baseline; ranking + cap; guardrail omission under filters; unknown signal → "Other Failures"; empty input → `[]` | high |
| `routes/failure-intelligence.route.ts` | GET returns `{ data }` envelope, default range 7d, filter forwarding with empty→null, 401 unauthenticated, 500 on service reject | high |
| `services/prompt-analytics.rules.ts` | raw aggregates → per-prompt averages/rates; null metrics when denominators are zero (unpriced/unscored/unevaluated); `new` trend when no prior baseline; tag-coverage %; leaderboard ordering + the ≥5-request volume floor excluding low-volume noise from rate/latency/cost boards; version drilldown mapping; empty input → `[]` | high |
| `routes/prompt-analytics.route.ts` | GET returns `{ data }` envelope, default range 7d, filter + `prompt_name` forwarding with empty→null, 401 unauthenticated, 500 on service reject | high |

> **Coverage display quirk:** the `text` reporter cosmetically omits some
> 100%-covered TS files from its table (same on the v8 and istanbul providers).
> `coverage/coverage-summary.json` (json-summary reporter) has the accurate
> per-file numbers — treat it as the source of truth. The pass/fail of the suite,
> not the coverage %, is what gates correctness.

## Out of scope (future increments)

- CI (GitHub Actions) and coverage thresholds.
