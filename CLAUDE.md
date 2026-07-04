# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Tech stack

- **Runtime**: Node.js + TypeScript (compiled to `dist/`), `ts-node` + `nodemon` in dev
- **Web**: Express 5, `cors`
- **Auth**: Clerk (`@clerk/express`) for sessions; custom `ag_live_` bearer tokens for programmatic access
- **DB**: Supabase (`@supabase/supabase-js`) with service-role key; raw SQL migrations in `migrations/`
- **Validation**: Zod (env + request shapes)
- **Crypto**: Node `crypto` — AES-256-GCM for provider keys, SHA-256 for gateway-key hashes
- **Upstream calls**: native `fetch` with a custom retry wrapper (`src/lib/fetch-retry.ts`)

## Folder structure

```
src/
  index.ts              # Express bootstrap, route mounting, global error handler
  config/
    env.ts              # Zod-validated process.env; exits on invalid config
    supabase.ts         # service-role Supabase client (server-only)
  middleware/
    clerk-auth.ts       # requireOrg — Clerk session, requires active org
    gateway-auth.ts     # requireGatewayAuth — accepts ag_live_ key OR Clerk session
  routes/
    openai-proxy.route.ts   # POST /openai/v1/chat/completions (the gateway)
    provider-keys.route.ts  # CRUD for org's upstream provider API keys
    api-keys.route.ts       # CRUD for ag_live_ gateway keys
  providers/
    types.ts            # ProviderAdapter, NormalizedUsage, StreamHandling, ProviderValidationError
    registry.ts         # selectAdapter() — prefix / provider_options / resolveModel
    openai.adapter.ts   # passthrough adapter (identity reshape, observe-only streaming)
    anthropic.adapter.ts # translate adapter (reshapes req + SSE into OpenAI form)
  services/
    provider-keys.service.ts  # encrypt/decrypt + Supabase IO for provider keys
    gateway-keys.service.ts   # hash + lookup for ag_live_ keys
  logging/
    request-log.ts      # logRequest() → request_logs row with computed cost
  lib/
    crypto.ts           # AES-256-GCM encrypt/decrypt + key preview
    gateway-keys.ts     # ag_live_ generation, hashing, prefix detection
    fetch-retry.ts      # retry wrapper around fetch (respects AbortSignal)
    pricing.ts          # per-provider/model token → USD cost table
migrations/             # NNN_*.sql, applied manually in numeric order
seed/                   # seed.sql (idempotent E2E test data) + verify.sql
scripts/                # standalone .mjs tooling: seed.mjs, generate-catalog.mjs
dist/                   # tsc output (gitignored)
```

## Commands

- `npm run dev` — start the server with nodemon + ts-node (watches `src/`, entry `src/index.ts`)
- `npm run build` — compile TypeScript to `dist/`
- `npm start` — run the compiled server from `dist/`
- `npm test` — run the Vitest suite once (`vitest run`)
- `npm run test:watch` — Vitest in watch mode
- `npm run test:coverage` — Vitest with coverage (`coverage/coverage-summary.json` is the source of truth)
- `npm run seed` — populate the DB with E2E test data for one tenant (re-runnable; resets that org's rows). Needs `SUPABASE_DB_URL` (see below).
- `npm run seed:verify` — same, plus a per-table row-count + analytics-window summary

Tests are Vitest, co-located as `src/**/*.test.ts`, excluded from the `dist/`
build via `tsconfig`. No linter is configured.

This repo is the **single source of truth for database migrations and seed data.**
Migrations live in `migrations/NNN_*.sql` and are applied manually to Supabase in
numeric order. Seed data lives in `seed/seed.sql` (idempotent, one tenant) with a
standalone `seed/verify.sql`; the runner is `scripts/seed.mjs`. The seed connects
via `pg` using `SUPABASE_DB_URL` (Supabase transaction pooler, port 6543 — a direct
Postgres connection, **not** PostgREST/supabase-js) so it can run the DELETE/INSERT
seed as one transaction. `SUPABASE_DB_URL` is used **only** by the seed script,
never at runtime, and is not required to boot the API. The seed lives **only** in
this repo — the frontend has no seed files, scripts, or commands.

## Architecture

This is an OpenAI-compatible AI gateway. Clients call `POST /openai/v1/chat/completions` with an OpenAI-shaped body; the gateway picks a provider, swaps in the org's stored API key, forwards the request, and logs token usage + cost.

### Request lifecycle (`src/routes/openai-proxy.route.ts`)

1. `requireGatewayAuth` accepts either a Clerk session **or** a gateway API key (`ag_live_…`). Both populate `req.gateway = { orgId, userId, ... }`. `orgId` is the multi-tenant boundary for every downstream lookup.
2. `selectAdapter(model, override)` in `src/providers/registry.ts` resolves which provider handles the request. Resolution order:
   - explicit `provider/model` prefix in `model` (e.g. `anthropic/claude-...`)
   - single-key `provider_options` envelope on the body
   - first adapter whose `resolveModel()` claims the canonical name
3. The org's encrypted provider key is fetched via `getDecryptedProviderKey` and decrypted with the AES-256-GCM helpers.
4. Adapter `buildUpstream()` translates the OpenAI-shaped body into the provider's native request. It may throw `ProviderValidationError` (→ 400 to the caller).
5. A single `AbortController` governs both the upstream fetch and the stream reader; it trips on timeout (`UPSTREAM_TIMEOUT_MS = 300_000` — sized for reasoning models) **or** client disconnect. `timedOut` is set authoritatively by the timer so the catch block can distinguish 504 from 499.
6. `fetchWithRetry` performs the upstream call. Rate-limit + `x-request-id` headers are forwarded to the client (`RATE_LIMIT_HEADERS`).
7. Streaming has two modes on `ProviderAdapter.streamHandling`:
   - **passthrough** (OpenAI): raw upstream bytes are written to the client; `observe(eventData)` only extracts usage.
   - **translate** (Anthropic, future providers): `createTranslator()` returns a _fresh per-request_ stateful translator that rewrites each event into OpenAI-shaped SSE chunks. Translation is stateful (message id, block-index → tool-call-index map, accumulated usage), so never reuse a translator across requests.
8. Errors mid-stream from a translate adapter surface as `{ message, type }`; the translator emits synthetic SSE error chunks itself, the route only flips the log row to `status: "error"`.
9. Every terminal path calls `logRequest` (`src/logging/request-log.ts`) which writes to `request_logs` with cost computed by `src/lib/pricing.ts`. Cost is null for `status: "error"`.
10. **Payload logging (opt-in).** If the org has `organizations.log_payloads = true` (read via `getOrgLogPayloads` in `src/services/org-settings.service.ts`, cached ~60s), the route also hands the full request body and assembled response body to `logRequest`, which writes them to the 1:1 `request_log_payloads` table (`on delete cascade` from `request_logs`). Streaming responses are stored as the raw assembled SSE text (`{ stream: true, body }`); non-streaming as the OpenAI-shaped JSON; errors as `{ error }`. Default is off, and disabled orgs incur no accumulation. Both inserts are best-effort — logging never fails the user's request.

### Adding a provider

Implement `ProviderAdapter` in `src/providers/types.ts` and register it in the `ADAPTERS` array in `registry.ts`. Required surface:

- `id: ProviderId` (extend the union in `types.ts`)
- `resolveModel(canonical)` — return the upstream model name if you own this canonical id, else `null`
- `buildUpstream(req, apiKey)` — strip `provider_options` and any gateway-only fields (e.g. `metadata` for non-OpenAI providers; see route comment) before forwarding
- `parseResponse(json)` — return `{ openaiJson, usage }`; non-OpenAI adapters must reshape into OpenAI chat-completion form
- `streamHandling` — `passthrough` if upstream SSE already matches OpenAI, else `translate` with stateful per-request translators

`NormalizedUsage` carries optional `cachedInputTokens` (prompt-cache hits, billed at discount) and `reasoningTokens` (hidden o-series/GPT-5 reasoning). Surface them when the provider reports them — pricing depends on it.

### Auth model

Two ways to authenticate, both produce the same `req.gateway` shape (`src/middleware/clerk-auth.ts`):

- **Clerk session** (`requireOrg`) for the dashboard routes (`/me`, `/provider-keys`, `/api-keys`). Requires an active org; otherwise 400.
- **Gateway API key** (`requireGatewayAuth`, used on `/openai`). Detected by the `ag_live_` prefix (`src/lib/gateway-keys.ts`); the raw key is SHA-256 hashed and matched against `gateway_api_keys`. Falls back to Clerk session if no bearer token is present.

`orgId` always comes from the auth layer — never trust client-supplied org ids.

### Secrets handling

Provider API keys are encrypted at rest with AES-256-GCM (`src/lib/crypto.ts`) using `ENCRYPTION_KEY`. The DB stores `{ encrypted, iv, authTag }` as hex plus a non-sensitive `makeKeyPreview()` display string. Gateway API keys are stored only as SHA-256 hashes; the raw key is shown to the user exactly once at creation.

## Development guidelines

You are a senior engineer working in a production-grade, multi-tenant codebase
that handles secrets and billing. Prioritize correctness, simplicity,
maintainability, and minimal blast radius.

- **Understand before changing.** Read the relevant files first. Don't assume
  requirements, behavior, edge cases, or schemas — when anything is unclear, ask
  rather than guess. Briefly restate your understanding before non-trivial changes.
- **Smallest change that fully solves it.** Preserve existing behavior (KISS/YAGNI).
  Reuse existing patterns, utilities, and conventions before adding abstractions or
  dependencies (DRY). No unrelated refactors or speculative improvements.
- **Verify contracts.** Confirm types, Zod shapes, DB columns/migrations, and
  provider/adapter contracts before changing behavior. Your automated checks are
  `npm test` (Vitest) and `npm run build` (tsc); there is no linter.
- **Handle errors explicitly.** Never silently swallow failures; fix root causes,
  not symptoms. Exception: payload/request logging is intentionally best-effort and
  must never fail the user's request.
- **State assumptions, risks, and tradeoffs** up front, and flag affected areas.

### Keep documentation in sync

`documentation/` holds domain-grouped architecture docs (one file per domain, indexed in
`documentation/README.md`). They exist so a new engineer understands the system without
reading all the code — keep them accurate.

When a change alters behavior a doc describes, update that doc **in the same
change** (don't leave it for later). Match the change to its doc:

- auth / middleware → `documentation/02-auth.md`
- `/openai` routes, streaming, timeouts → `documentation/03-gateway.md`
- adapters / registry / translation → `documentation/04-providers.md`
- retry / fallback / background tasks → `documentation/05-reliability.md`
- `request_logs` / payload logging → `documentation/06-request-logs.md`
- `analytics_overview` migrations → `documentation/07-analytics.md`
- pricing tables / cost → `documentation/08-billing.md`
- gateway keys → `documentation/09-api-keys.md`; provider keys/crypto → `documentation/10-provider-keys.md`
- orgs / users / settings → `documentation/11-organizations.md`
- schema / migrations / indexes → `documentation/12-database.md`
- rate-limit classification → `documentation/13-rate-limiting.md`

New domain or file? Add the doc **and** its one-line entry in `documentation/README.md`.
Docs are not enforced — if a doc contradicts the code, the code wins;
fix the doc.

#### Keep `workflow_doc/` in sync

`workflow_doc/` holds human-facing, self-contained HTML workflow guides (inline
`<style>`, no build step). They are the at-a-glance product and flow overview that
mirrors what the domain `.md` docs describe in depth. Each file (except
`001_backendFeatures.html`) shares a cross-page `nav.doc-nav` bar linking the set.

Keep the affected file(s) current in the **same change** whenever you alter
user-visible behavior they describe. Match the change to its workflow doc:

- feature catalog / capabilities overview → `workflow_doc/001_backendFeatures.html`
- request lifecycle, streaming, `/openai` proxy flow → `workflow_doc/002_gatewayFlow.html`
  (see **002_gatewayFlow.html** below)
- guardrails engine → `workflow_doc/003_guardrailsEngine.html`
- intelligent routing → `workflow_doc/004_intelligentRouting.html`
- retry / fallback / reliability → `workflow_doc/005_reliabilityEngine.html`
- token cost calculation / pricing tables → `workflow_doc/006_costCalculation.html`
- budgets / cost governance → `workflow_doc/008_costGovernance.html`
- cost forecast → `workflow_doc/009_costForecast.html`
- pricing sync / `model_pricing` → `workflow_doc/010_pricingSyncSystem.html`
- Responses API → `workflow_doc/011_responsesApi.html`
- monitor runtime / payload logging → `workflow_doc/012_monitorRuntimeLogging.html`

Update rules (apply to whichever file(s) are affected):

- **New feature/capability** (new route, engine, or major behavior) → update
  `001_backendFeatures.html` with a new `<section class="section" id="...">` and
  matching sidebar `<a class="nav-link">`. If the behavior warrants a dedicated
  flow guide, add the next `NNN_*.html` in numeric order and add a link to it in
  every other file's `nav.doc-nav`.
- **Changed behavior** (new endpoint, parameter, status, default, or limit) →
  update the affected file's prose, badges, diagrams, and code blocks so they
  match the code.
- **Removed feature** → delete its section/nav entry from `001_backendFeatures.html`
  and trim or remove content from any dedicated workflow doc that described it.

Match each file's existing markup and nav structure rather than introducing new
components. If a workflow doc contradicts the code, the code wins; fix the HTML.

#### `workflow_doc/002_gatewayFlow.html`

The canonical **at-a-glance** guide for `POST /openai/v1/chat/completions`.
Source of truth: `src/routes/openai-proxy.route.ts`. Scope is chat completions
only — Responses API details live in `011_responsesApi.html`.

**What it contains** (keep `nav.page-toc` in sync if sections move):

| Section | Purpose |
|---|---|
| In One Sentence | One-paragraph summary of the full proxy path |
| High-Level Flow | 8-step skim diagram |
| Complete Request Flow | Authoritative 8-step diagram **and** matching step-by-step detail |
| Anthropic Routing | OpenAI ↔ Anthropic translation when Claude is selected |
| Streaming | Passthrough vs translate SSE, `gateway_metadata` event |

The 8 steps in the main diagram must stay aligned with step-by-step detail:

1. Authenticate (`requireGatewayAuth` → `req.gateway`)
2. Prepare request (requestId, strip gateway-only fields, background config loads)
3. Safety guardrails (block / mask)
4. Budget check (`hard_stop`, `fallback_model` → skip routing, `notify_only`)
5. Intelligent routing (`model: "auto"` only — feature routing policy by `metadata.feature`, else default policy)
6. Call provider (load key, preflight 400, retry + fallback)
7. Return response (output guardrails, cost injection, forward to client)
8. Log in background (response first, then `request_logs`)

**When to update** (same change as the code):

- Any new, removed, or reordered phase in `openai-proxy.route.ts`
- Auth, guardrails, budget, routing, retry/fallback, streaming, cost, or logging behavior
- New status codes, skip conditions (e.g. budget pins model → skip routing), or gateway-only body fields

**How to update:**

- Edit the main `pre.flow` diagram and the matching step-by-step blocks together — same 8 steps, same order.
- Keep prose short; link to `003_`, `004_`, `005_`, `012_` for engine depth — don't duplicate those docs here.
- Preserve the invariant callout: client gets the response before any DB write.

### Keep tests in sync

`src/**/*.test.ts` (Vitest, co-located) protects business logic and prevents
regressions. **Tests are part of the implementation: a change isn't complete
until its tests are updated and passing in the same change** — don't defer them.

**Write behavior-driven tests whenever possible.** Assert what a feature _does_ —
its observable inputs → outputs and contract — not how it's implemented. Drive the
unit through its public surface and check the result a caller would see (returned
value, HTTP status/body, the guardrail verdict, the cost number, the args a
collaborator was called with), never its private internals. Concretely:

- Name tests by behavior ("blocks a request over the token limit", "fails open
  when the model isn't priced"), not by method name.
- Prefer real inputs and real arithmetic over asserting that a specific internal
  function ran. Keep the logic under test _real_; mock only the external seam
  (global `fetch`, the Supabase client, Clerk) — see the invariants below.
- Cover the contract's branches, including the unhappy and fail-open/fail-closed
  paths (e.g. unknown pricing → allow; over budget → 403; invalid key → 401).
- Don't couple tests to implementation details (call order, private field shapes,
  log strings) unless that detail _is_ the contract — those tests break on
  harmless refactors without catching real regressions.

If a feature can only be tested by reaching into its internals, that's usually a
signal to test it one layer up (at the route/handler or engine boundary) where the
behavior is observable.

Match the change to its test layer:

- New/changed **pure logic** (adapters, pricing/cost, routing, guardrail engine,
  crypto, rate-limit, fallback) → add/update the co-located unit test
  (`<module>.test.ts`).
- New/changed **route or middleware** behavior → integration test via `supertest`
  - `makeTestApp` (`src/test-helpers/express-app.ts`), services mocked.
- Changes to the **request lifecycle** (`/openai`, routing, retry, fallback,
  streaming, guardrails, budget, cost) → update the HTTP smoke/E2E tests
  (`src/routes/e2e-smoke.test.ts`); for abort/streaming paths use the handler
  harness (`src/test-helpers/proxy-handler.ts`), which owns the AbortController.
- **Bug fix** → add a regression test that fails before the fix and passes after.

Rules:

- Assert behavior, not implementation (see above): a passing test should mean the
  feature _works as a caller expects_, and a refactor that preserves behavior
  should keep it green.
- Never delete or weaken an assertion to make a test pass — fix the code. Only
  change a test when the expected behavior **intentionally** changed (then update
  implementation + test together).
- Reuse existing harnesses, fixtures, and mocks before adding new ones; prefer
  extending an existing test file over duplicating a pattern.
- Verify before done: `npm test` (all green) **and** `npm run build` (tsc).
- Keep `documentation/19-testing.md` current — it's the index of what each
  increment covers (and the coverage table). If a feature genuinely can't be
  reasonably tested, say why there or in the code.

### Repo invariants — do not violate

- `orgId` always comes from the auth layer, never from client input.
- Never log, return, or expose decrypted provider keys or raw gateway keys.
- New migrations are append-only: next `migrations/NNN_*.sql` in numeric order.
- Tests never touch real OpenAI / Anthropic / Supabase / Clerk: **$0 provider
  cost, zero external network**. Mock the global `fetch` and the service layer.
  Enforced: a Vitest setup file (`src/test-helpers/setup-network-guard.ts`)
  makes the default `fetch` reject, so an un-stubbed call fails the test.
