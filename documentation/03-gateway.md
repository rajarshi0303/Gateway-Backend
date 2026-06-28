# 03 — Gateway / Proxy Routes

## Purpose
The HTTP surface clients hit. Three routes under `/openai`, all authenticated
once by `requireGatewayAuth` (see [02-auth.md](02-auth.md)). The chat route is
the full multi-provider gateway; the other two are OpenAI-only passthroughs.

## Key files
- [src/routes/openai-proxy.route.ts](../src/routes/openai-proxy.route.ts) — `POST /openai/v1/chat/completions`
- [src/routes/openai-responses.route.ts](../src/routes/openai-responses.route.ts) — `POST /openai/v1/responses` (+ `GET`/`POST .../cancel`/`DELETE` sub-resources)
- [src/routes/openai-models.route.ts](../src/routes/openai-models.route.ts) — `GET /openai/v1/models`
- [src/routes/proxy-shared.ts](../src/routes/proxy-shared.ts) — shared helpers
- [src/index.ts](../src/index.ts) — mounting + server hardening

---

## Route 1 — `POST /v1/chat/completions` (the gateway)
The only route with **provider routing, translation, and fallback**. Full
lifecycle in [01-architecture.md](01-architecture.md).

### Intelligent routing (`model: "auto"`)
When `model` is `"auto"`, the route resolves a concrete provider/model via
`resolveRoute` ([14-routing.md](14-routing.md)) **before** building the attempt
list — it then feeds the resolved model + a provider override into the existing
`buildAttemptList`/`executeWithFallback` path unchanged. The gateway-only
`routing` envelope (`{ goal, task }`) is stripped from the body before forwarding
(`extractRoutingConfig`, like `extractReliabilityConfig`). The decision is logged
as `requested_model` / `routing_goal` / `routing_reason`. Any other model skips
routing entirely.

### Guardrails (org safety / usage controls)
When the org has guardrails enabled, three phases run inside this route:
**Safety** after envelope extraction (before routing) — PII, prompt-injection,
keyword blocking, max input tokens; **Usage** after the attempt list is built
(provider/model resolved) — max cost per request; **Output** before `res.json`
(non-streaming: mask/block) and after stream completion (streaming: detect-only).
A block returns `403 guardrail_blocked` (safety) or `400 guardrail_limit_exceeded`
(usage). `getActiveGuardrails` is 60s-cached and returns `null` when disabled, so
the engine is skipped entirely (zero overhead). Full design in
[15-guardrails.md](15-guardrails.md).

### Streaming (two modes)
Set on `ProviderAdapter.streamHandling`:
- **passthrough** (OpenAI): raw upstream SSE bytes are written to the client
  immediately (lowest latency); each event is decoded once and `observe()`d only
  to extract usage from the final chunk.
- **translate** (Anthropic): a **fresh per-request** stateful translator rewrites
  each event into OpenAI-shaped SSE chunks before writing. Never reuse a
  translator across requests (it carries message id, block→tool-index map,
  accumulated usage).

### Cost in streaming responses (`gateway_metadata` event)

After stream completion the gateway emits a custom SSE event carrying the request's `cost_usd` and final usage counts:

```
event: gateway_metadata
data: {"cost_usd":0.000750,"usage":{"prompt_tokens":100,"completion_tokens":50,"total_tokens":150,"cached_tokens":0}}
```

- **Translate mode (Anthropic):** injected immediately **before** `data: [DONE]`. Visible to all compliant SSE parsers.
- **Passthrough mode (OpenAI):** injected **after** `data: [DONE]` (before `res.end()`). The gateway cannot intercept `[DONE]` in the raw byte stream without buffering. Standard OpenAI SDKs stop consuming at `[DONE]` and will not see this event; custom clients that read past the sentinel will.

`cost_usd` is `null` when the model is not in the pricing table (see [08-billing.md](08-billing.md)).

For `model: "auto"` requests the event also carries a `routing` object (the resolved routing
decision); it is omitted for concrete models. See [14-routing.md](14-routing.md).

> **`/v1/responses` field names differ.** The Responses API route uses `input_tokens` / `output_tokens` inside `gateway_metadata.usage` (matching the Responses API convention), not `prompt_tokens` / `completion_tokens`:
> ```
> event: gateway_metadata
> data: {"cost_usd":0.000750,"usage":{"input_tokens":100,"output_tokens":50,"total_tokens":150,"cached_tokens":0}}
> ```

### SSE parsing detail
Events are split on blank line (`\n\n`); `data:` lines within an event are joined
with `\n` (per spec, a single leading space after `data:` is stripped). A single
`TextDecoder.decode(value, {stream:true})` per chunk — decoding twice corrupts
multi-byte state.

### Error handling on this route
- Adapter `buildUpstream` may throw `ProviderValidationError` → **400** (e.g.
  Anthropic rejects empty messages).
- `!upstream.ok` → forward upstream status + body; for streaming clients the
  error is wrapped as a synthetic `event: error` + `[DONE]` SSE frame so their
  parser doesn't choke on JSON.
- Mid-stream translate errors: the translator emits synthetic error chunks
  itself; the route only flips the log row to `status:"error"`.
- Client disconnect → `499`; global timeout → `504`; per-attempt timeout (no
  fallback left) → typed `504`; other thrown errors → `502`.

### Payload capture (opt-in)
If `organizations.log_payloads = true` (cached ~60s via `getOrgLogPayloads`),
the full request body + assembled response are written to
`request_log_payloads`. Streaming responses stored as raw assembled SSE text,
capped at `MAX_PAYLOAD_CAPTURE_CHARS` (2 MB) then flagged `truncated`. The flag
read is kicked off **without await** so it runs concurrently with the upstream
call; it's only awaited at the terminal log site (always after the response is
written). Fails closed → false.

### Structured logging
Per-request trace via `x-gateway-request-id` and `[request]` terminal lines (see
[18-logging.md](18-logging.md)). Happy-path guardrails and under-budget checks are
silent; log only on violations, blocks, masks, and over-budget enforcement.
`model:"auto"` emits the full `[routing]` engine trace plus `[routing] Selected route`.
Cost-aware routing logs only when a swap search runs (`cost-aware.ts`).

---

## Route 2 — `POST /v1/responses` (OpenAI-only)
Mirrors the chat route's passthrough path (auth, abort/timeout, header
forwarding, retry, logging) but targets OpenAI's **Responses API** and **never
translates** — OpenAI's native SSE is already what the client's Responses SDK
expects. Non-OpenAI models are rejected early (**400 `unsupported_provider`**).

Key differences from chat:
- **No fallback chain** — only OpenAI has a Responses API, so a fallback target
  can't serve the request. `retry` (`fetchWithRetry`, honoring `retry.maxAttempts`)
  and `timeout` (`totalMs`/`perAttemptMs`) **are** honored; per-attempt timeout
  defaults to the full `totalMs` since there's a single attempt target.
- Different usage shape: Responses uses `input_tokens`/`output_tokens` with
  nested `*_details` — normalized by `normalizeResponsesUsage` (not the chat
  normalizer). Streaming usage arrives only on the `response.completed` event.
- `metadata` is handled exactly as on the chat route: the gateway-only keys
  (`env`, `feature`, `customer_user_id`) are read for our own log row and then
  stripped via `stripGatewayMetadata` before forwarding; any other user-defined
  keys are forwarded unchanged (the `metadata` field is dropped if none remain).
- **Guardrails** apply here too ([15-guardrails.md](15-guardrails.md)), scanning the
  Responses `input` field (and `output[].content[]` for output PII). Same three
  phases as the chat route; the sub-resource proxies below are not guarded (no user
  input).

### Structured logging
Same conventions as the chat route ([18-logging.md](18-logging.md)): `authType` on
`[request] Request received`, terminal `[request] completed`/`failed`, and
guardrail lines only on violations/blocks/masks. Sub-resources use
`Sub-resource request received` / `completed` / `failed` (no guardrails).

### Stateful sub-resources (retrieve / cancel / delete)
The Responses API is stateful, so three companion endpoints proxy OpenAI's
sub-resources (without them `background: true` is unusable — the client can
start a background response but can't poll it). All share one helper
(`proxyResponsesSubresource`) and the same auth/key/timeout/observability path:

- `GET /v1/responses/:id` — retrieve / poll. Supports `?stream=true&starting_after=N`
  resume; when upstream returns `text/event-stream` the raw bytes are piped
  through unmodified (no SSE parsing).
- `POST /v1/responses/:id/cancel` — cancel a background response (idempotent for
  terminal responses).
- `DELETE /v1/responses/:id` — delete a stored response.

These are **observability-only**: they forward OpenAI's status + body verbatim
and log a `request_logs` row with **0 tokens and null cost**. A retrieve of a
completed background response echoes its full `usage`, and clients poll
repeatedly, so billing here would double-count. **Consequence:** token cost for
background-mode responses is **not** captured (the create returns `queued` with
no usage). Synchronous responses are billed at create time as before. Accurate
background-mode attribution (log usage once on the first terminal-status
retrieve, deduped by response id) is a deferred follow-up.

---

## Route 3 — `GET /v1/models` (OpenAI-only)
Pure passthrough: forwards the org's OpenAI key to OpenAI's `/v1/models`, returns
the body verbatim (also validates the stored key — a bad key surfaces as
OpenAI's 401). **No request_logs write** — it's a control-plane read with no
tokens/model/cost. Fixed timeout (`UPSTREAM_TIMEOUT_MS`), no body.

### Structured logging
Minimal trace only ([18-logging.md](18-logging.md)): `[request] Request received`
(includes `authType`) → terminal `[request] completed` or `failed`. Missing keys
log `[provider] Preflight failed` plus a terminal failure line. No `[upstream]`
start/result lines — `totalMs` on the terminal line covers end-to-end latency.

---

## Shared helpers ([proxy-shared.ts](../src/routes/proxy-shared.ts))
- `resolveTotalTimeoutMs` / `resolvePerAttemptTimeoutMs` — clamp caller timeouts
  (see [05-reliability.md](05-reliability.md)).
- `createAttemptDeadline` — per-attempt child AbortController linked to the
  global signal.
- `forwardObservabilityHeaders` — forwards `x-request-id`/`request-id` (captures
  `provider_request_id`) + all `RATE_LIMIT_HEADERS` to the client.
- `pickForwardedHeaders` — forwards `openai-organization`/`-project`/`-beta`.
- `pickMetadata` — extracts the three officially supported keys (`env`,
  `feature`, `customer_user_id`) from the caller's `metadata` for persistence.
  Any other keys are accepted but ignored for storage (the request never fails).
  Coerces primitives to string and truncates values to 512 chars.
- `stripGatewayMetadata` — removes those three gateway-only keys from the body
  before it's forwarded upstream (run after `pickMetadata` on both the chat and
  Responses routes). Remaining user-defined keys are forwarded unchanged; if none
  remain the `metadata` field is dropped entirely. The gateway never sets
  `store: true` implicitly — a caller who wants OpenAI to accept forwarded
  metadata must set it themselves. Returns a new body so the original (audited in
  `request_logs` payloads) keeps its full metadata.
- `PerAttemptTimeoutError`, `MAX_PAYLOAD_CAPTURE_CHARS`, `RATE_LIMIT_HEADERS`.

## Catch-all for unsupported endpoints ([index.ts](../src/index.ts))
Any `/openai/*` path not matched by the three routes above returns **501** with
an OpenAI-style error body (auth still applies — unauthenticated callers get 401
first):
```json
{ "error": { "message": "...", "type": "invalid_request_error", "code": "unsupported_endpoint" } }
```

## Server hardening ([index.ts](../src/index.ts))
- Non-`/openai` routes get a **15s handler timeout** (`ROUTE_TIMEOUT_MS`) that
  aborts the in-flight Supabase call and returns 503. `/openai` is exempt (it
  self-manages deadlines and streams).
- `server.headersTimeout = 60s`, `requestTimeout = 300s` (slowloris guards),
  `keepAliveTimeout = 65s` (above the common 60s LB idle to avoid sporadic 502s).
- Global error handler returns 500 unless headers were already sent.

## Edge cases worth knowing
- 25 MB `express.json` limit (vision images are base64-inlined).
- The chat route logs **intermediate failover attempts** as their own
  `request_logs` rows (zero tokens); the terminal row may omit
  status-code/error-type to avoid double-counting. See [06-request-logs.md](06-request-logs.md).
