# 19 — Automated Testing

The test suite is built **incrementally**. This first increment establishes the
harness and unit-tests the **pure, deterministic core logic** (crypto, key
generation, pricing math, adapter selection/translation, rate-limit
classification, the circuit breaker). Integration tests (routes, middleware) and
CI are intentionally deferred to later increments — see *Out of scope* below.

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

Most targets are pure and need no mocking. The one exception so far:

- **`pricing.test.ts`** mocks the whole `services/pricing.service` module
  (`vi.mock`) so its Supabase import never runs; `getModelPricing` is stubbed
  per-test to drive `calculateCostUsd`.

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

> **Coverage display quirk:** the `text` reporter cosmetically omits some
> 100%-covered TS files from its table (same on the v8 and istanbul providers).
> `coverage/coverage-summary.json` (json-summary reporter) has the accurate
> per-file numbers — treat it as the source of truth. The pass/fail of the suite,
> not the coverage %, is what gates correctness.

## Out of scope (future increments)

- Route/middleware integration tests (`openai-proxy`, `requireGatewayAuth`,
  provider-keys / api-keys routes) with Supabase / Clerk / `fetch` mocked.
- `lib/fetch-retry.ts` (timers + abort), full `lib/fallback.ts` orchestration,
  cost-aware routing, guardrails engine, and the deep Anthropic streaming cases.
- CI (GitHub Actions) and coverage thresholds.
