# 19 — Automated Testing

The test suite is built **incrementally**.

- **Increment 1** — harness + **pure, deterministic core logic** (crypto, key
  generation, pricing math, adapter selection/translation, rate-limit
  classification, the circuit breaker).
- **Increment 2** — **HTTP-boundary integration tests** for auth and the
  session-protected routes (`requireGatewayAuth`, `/provider-keys`, `/api-keys`)
  using `supertest`, with Clerk + the service layer mocked.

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
| `providers/anthropic.adapter.ts` | request/response translation, usage, one streaming happy-path | ~67% |
| `middleware/gateway-auth.ts` | `ag_live_` key + Clerk session fallback, 401/400/500 paths | 100% |
| `routes/provider-keys.route.ts` | CRUD, Zod validation, org-from-auth invariant, 401/404/500 | ~94% |
| `routes/api-keys.route.ts` | create/list/revoke, Zod validation, 400/401/404 | ~91% |

> **Coverage display quirk:** the `text` reporter cosmetically omits some
> 100%-covered TS files from its table (same on the v8 and istanbul providers).
> `coverage/coverage-summary.json` (json-summary reporter) has the accurate
> per-file numbers — treat it as the source of truth. The pass/fail of the suite,
> not the coverage %, is what gates correctness.

## Out of scope (future increments)

- The `/openai` proxy routes (`openai-proxy`, `openai-responses`,
  `openai-models`) end-to-end with `getDecryptedProviderKey` + `fetchWithRetry`
  mocked — adapter selection, cost injection, and 400/502/504 mapping.
- `lib/fetch-retry.ts` (timers + abort), full `lib/fallback.ts` orchestration,
  cost-aware routing, guardrails engine, and the deep Anthropic streaming cases.
- CI (GitHub Actions) and coverage thresholds.
