# 15 — Organization-Level Guardrails

Per-org safety, privacy, and usage controls enforced automatically during request
processing. Configured from the dashboard, stored per org, and applied on every
proxied request — with **zero overhead when disabled**.

## Mental model

Three phases run inside the proxy routes, ordered so each has the context it needs:

```
request → SAFETY (pre-routing) → Intelligent Routing → USAGE (post-routing)
        → provider call → OUTPUT (post-response) → response
```

- **Safety** (`guardrails/plugins/*`, phase `safety`) — runs before routing, so it
  needs no provider/model. PII detection, prompt-injection, keyword blocking, max
  input tokens. A block here rejects the request before any provider cost.
- **Usage** (phase `usage`) — runs after routing so cost uses the actually-selected
  model's pricing. Max cost per request (the only usage guardrail).
- **Output** (phase `output`) — runs after the provider response. PII only in V1.
  Non-streaming: mask/block. Streaming: **detect-only** (bytes already sent can't be
  retracted).

## Zero overhead when disabled

`getActiveGuardrails(orgId)` (`services/guardrails.service.ts`) is a 60s-cached read
that returns `null` when the org has no row, the master toggle is off, or no
guardrail block is active. On `null` the proxy routes skip the engine entirely — the
only added work is one in-memory map lookup. The read **fails open** (returns `null`)
on a DB error and logs it: a transient blip must not hard-fail every request.
*Tradeoff:* a DB error briefly bypasses enforcement rather than blocking traffic.

## Engine & plugin architecture

The engine (`guardrails/engine.ts`) is **pure** — no DB or I/O of its own (same
spirit as the routing engine). The route owns config loading, the HTTP response, and
violation logging.

- `guardrails/types.ts` — `Guardrail` interface, `GuardrailPhase`, and the canonical
  Zod `guardrailConfigSchema` (single source of truth, used by both the CRUD route
  and the service's defensive parse).
- `guardrails/registry.ts` — `GUARDRAILS: Guardrail[]`. **Add a guardrail = add an
  entry** tagged with its phase + a `checkInput`/`checkOutput` implementation.
- `runSafetyGuardrails` / `runUsageGuardrails` / `runOutputGuardrails` iterate the
  registry filtered by phase, skip any guardrail whose config block is
  absent/`disabled`, thread the (possibly PII-masked) content/text through, and stop
  at the first guardrail that blocks.
- Detectors: `detectors/pii.ts` (regex: email, phone, SSN, credit-card+Luhn, IP),
  `detectors/prompt-injection.ts` (heuristic phrase list). Content-shape-agnostic:
  they handle both chat `messages` and the Responses API `input`.

PII runs in two phases, so it's registered as two entries (`piiInputGuardrail`
safety, `piiOutputGuardrail` output) sharing one detector.

## Config (`org_guardrails` table — singleton per org)

`{ clerk_org_id (PK), enabled, config jsonb, created_by, created_at, updated_at }`.
The `config` shape (each block independent; absent or `action:"disabled"` = off):

```jsonc
{
  "pii":              { "action": "detect"|"mask"|"block", "types": ["email","phone","ssn","credit_card","ip"] },
  "prompt_injection": { "action": "warn"|"block" },
  "keyword_blocking": { "action": "warn"|"block", "keywords": ["..."] },
  "max_input_tokens": { "limit": 20000 },
  "max_cost_per_request": {
    "limit_usd": 0.50,
    "cost_aware_routing": false,        // opt-in; see below
    "candidates": ["gpt-4o-mini", "claude-haiku-4-5"]  // optional, catalog models only
  }
}
```

### `max_cost_per_request` & Cost-Aware Routing

The guardrail estimates the request's cost **before** the provider call
(`estimateRequestCostUsd`, `src/lib/cost-estimate.ts`) and blocks (HTTP 400) when
it exceeds `limit_usd`. It runs in the **usage** phase (after routing resolves the
concrete model) and **fails open** when the model isn't priced.

When `cost_aware_routing: true` **and** the request used `model: "auto"`, an
over-limit request is **not** blocked outright. Before this guardrail runs, the
router (`src/routing/cost-aware.ts`) re-pins the **best model that still fits** under
`limit_usd` — ranked by a weighted blend of quality, cost, and latency (not the
absolute cheapest) — while preserving the request's capabilities
(vision/tools/context). If a qualifying model is found, this guardrail then passes;
if none qualifies, the selection is unchanged and the guardrail blocks exactly as
before. `candidates` optionally constrains the eligible set (each must be a
routing-catalog model, validated at write time); omitted → the catalog (the org's
configured providers). See [14 — Intelligent Routing](14-routing.md#cost-aware-routing--srcroutingcost-awarets).

## Violations (`guardrail_violations` table)

Every detect/warn/mask/block is logged fire-and-forget
(`logging/guardrail-violation-log.ts`, via `runBackgroundTask`) with
`{ clerk_org_id, request_id, guardrail_type, phase, action, reason, model, provider,
created_at }`. **Privacy:** `reason` is redacted by the plugins (counts/types/labels
only) — never the matched PII value or blocked content.

## API (CRUD — `routes/guardrails.route.ts`, `requireOrg`, mounted `/guardrails`)

- `GET /guardrails` → `{ data: { enabled, config } }`
- `PUT /guardrails` → body `{ enabled, config }` (Zod-validated); upserts + invalidates
  the cache so changes take effect immediately. Invalid → `400 { error, details }`.
- `GET /guardrails/violations?from=&to=&type=&limit=` → recent violations, org-scoped.

## Error responses (on block)

Reuses the gateway envelope:

- Safety/policy block (PII / prompt-injection / keyword) → **403**
  `{ error: { message, type: "guardrail_blocked", code: <type> } }`
- Usage-limit block (max input tokens / max cost) → **400**
  `{ error: { message, type: "guardrail_limit_exceeded", code: <type> } }`
- Output block (non-streaming PII) → **403** `guardrail_blocked`. The provider call
  already happened, so the `request_logs` row still records `status:"ok"` + cost.

## Enforcement points

`routes/openai-proxy.route.ts` (chat) and `routes/openai-responses.route.ts`
(Responses, `input` field). Safety after envelope extraction (pre-routing); Usage
after the attempt list / model resolution (pre-call); Output before `res.json`
(non-streaming) and after stream completion (streaming, detect-only). The proxy
generates a `requestId` (`crypto.randomUUID()`) per request to correlate violations.

## Limitations (V1)

- **Streaming output is detect-only** — true mask/block would require buffering the
  whole stream (defeats streaming).
- **Regex PII** has lower recall on names/addresses than NER.
- **Token/cost limits are pre-call estimates** (~4 chars/token via
  `estimatePromptTokens`); not exact provider counts. Max cost fails open when the
  resolved model isn't priced.
- Guardrail-blocked requests are recorded in `guardrail_violations`, not as
  `request_logs` rows (so request-count dashboards don't include pure blocks).
- Subresource routes (retrieve/cancel/delete responses) carry no user input and are
  not guarded.

## Logging (control-plane `/guardrails`)

Dashboard route logs **config mutations only** (see [18-logging.md](18-logging.md)):

| Event | Step | Level | Fields |
|---|---|---|---|
| Config updated | `[guardrail]` | INFO | `userId`, `enabled` |

GET settings, GET violations, and expected 4xx responses are omitted. The full
`config` jsonb is **never** logged (may contain keywords and limits).

At inference time, the proxy routes emit `[guardrail]` safety/usage/output lines
(documented in [18-logging.md](18-logging.md)). Hot-path read failures log
`[guardrail] ERROR` in `guardrails.service.ts` (fails open). Violation rows are
persisted to `guardrail_violations`; persistence failures log
`[guardrail] Failed to log guardrail violations`.
