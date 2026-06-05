# 01 — Architecture & Request Lifecycle

## Purpose
An **OpenAI-compatible AI gateway**. Clients point their OpenAI SDK at this
server, authenticate with a gateway key, and get: multi-provider routing
(OpenAI + Anthropic behind one OpenAI-shaped API), BYOK key management, per-org
usage/cost logging, reliability (retry/fallback/timeouts), and analytics.

## Tech stack
- **Runtime**: Node.js + TypeScript, compiled to `dist/` (`tsc`). Dev =
  `nodemon` + `ts-node`.
- **Web**: Express 5, `cors`.
- **Auth**: Clerk (`@clerk/express`) for dashboard sessions; custom `ag_live_`
  bearer tokens for programmatic gateway access.
- **DB**: Supabase (`@supabase/supabase-js`) with the **service-role key**
  (bypasses RLS — server-only). Raw SQL migrations in `migrations/`.
- **Validation**: Zod (env + request shapes).
- **Crypto**: Node `crypto` — AES-256-GCM for provider keys, SHA-256 for
  gateway-key hashes.
- **Upstream calls**: native `fetch` + a custom retry wrapper.

No test runner or linter is configured. `npm run build` (tsc) is the only
automated check.

## Commands
- `npm run dev` — nodemon + ts-node, watches `src/`, entry `src/index.ts`.
- `npm run build` — compile to `dist/`.
- `npm start` — run compiled `dist/index.js`.

## Folder map
```
src/
  index.ts                  # Express bootstrap, route mounting, server hardening, graceful shutdown
  config/
    env.ts                  # Zod-validated process.env; exits on invalid config
    supabase.ts             # service-role Supabase client (server-only)
  middleware/
    clerk-auth.ts           # requireOrg — Clerk session, requires active org
    gateway-auth.ts         # requireGatewayAuth — ag_live_ key OR Clerk session
  routes/
    openai-proxy.route.ts   # POST /openai/v1/chat/completions (the main gateway)
    openai-responses.route.ts # POST /openai/v1/responses (OpenAI-only passthrough)
    openai-models.route.ts  # GET  /openai/v1/models (OpenAI-only passthrough)
    provider-keys.route.ts  # CRUD for org's upstream provider API keys
    api-keys.route.ts       # CRUD for ag_live_ gateway keys
    proxy-shared.ts         # timeouts, header forwarding, metadata pick, deadlines
  providers/
    types.ts                # ProviderAdapter, NormalizedUsage, StreamHandling, errors
    registry.ts             # selectAdapter() — prefix / provider_options / resolveModel
    openai.adapter.ts       # passthrough adapter (+ Responses + Models helpers)
    anthropic.adapter.ts    # translate adapter (reshapes req + SSE → OpenAI form)
  services/
    provider-keys.service.ts  # encrypt/decrypt + Supabase IO for provider keys
    gateway-keys.service.ts   # hash + lookup for ag_live_ keys
    org-settings.service.ts   # cached getOrgLogPayloads()
  logging/
    request-log.ts          # logRequest() / logRequestInBackground() → request_logs
  lib/
    crypto.ts               # AES-256-GCM encrypt/decrypt + key preview
    gateway-keys.ts         # ag_live_ generation, hashing, prefix detection
    fetch-retry.ts          # retry wrapper around fetch (respects AbortSignal)
    fallback.ts             # per-request retry + provider fallback orchestrator
    rate-limit.ts           # rate-limit header normalization + error classification
    pricing.ts              # per-provider/model token → USD cost table
    background-tasks.ts     # bounded fire-and-forget runner + shutdown drain
migrations/                 # NNN_*.sql, applied manually in numeric order
dist/                       # tsc output (gitignored)
```

## Request lifecycle (chat completions — the canonical path)
Source: [src/routes/openai-proxy.route.ts](../src/routes/openai-proxy.route.ts)

1. **Auth** — `requireGatewayAuth` accepts a Clerk session **or** an `ag_live_…`
   key. Both populate `req.gateway = { orgId, userId, … }`. `orgId` is the
   tenant boundary for every downstream lookup.
2. **Config extraction** — `extractReliabilityConfig` strips gateway-only
   `fallback` / `retry` / `timeout` fields off the body. `cleanBody` is what's
   forwarded upstream; the original `body` is what gets audited (payload log).
3. **Timeouts resolved** — global (`totalMs`, default 300s) and per-attempt
   budgets. A single `AbortController` governs every attempt + the stream reader;
   it trips on the global timeout (`timedOut=true`) or client disconnect.
4. **Adapter selection + fallback** — `executeWithFallback` builds the attempt
   list `[primary, …targets]`, resolves each adapter via `selectAdapter`,
   fetches + decrypts the org key, calls `adapter.buildUpstream`, and fires
   `fetchWithRetry`. Returns the first success or the terminal failure.
5. **Forward / stream** — observability + rate-limit headers are forwarded to
   the client. Streaming is either **passthrough** (raw bytes, OpenAI) or
   **translate** (Anthropic → OpenAI SSE rewrite). Non-streaming reshapes JSON.
6. **Log** — every terminal path calls `logRequestInBackground` →
   `request_logs` (+ optional `request_log_payloads`), with cost from
   `pricing.ts`. Fire-and-forget; never blocks or fails the client response.

A pre-upstream failure (unknown model, missing key) returns 400 without ever
calling a provider. See [05 — Reliability](05-reliability.md) for the error/
timeout/abort taxonomy and [03 — Gateway](03-gateway.md) for the streaming code.

## Key cross-cutting invariants
- `orgId` always comes from the auth layer — never client input.
- Never log/return decrypted provider keys or raw gateway keys.
- New migrations are append-only: next `migrations/NNN_*.sql` in numeric order.
- Payload/log writes are intentionally best-effort and must never fail a request.
