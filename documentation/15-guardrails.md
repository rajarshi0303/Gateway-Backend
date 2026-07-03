# 15 — Organization-Level Guardrails

Per-org safety, privacy, and usage controls enforced automatically during request
processing. Configured from the dashboard, stored per org, and applied on every
proxied request — with **zero overhead when disabled**.

## Mental model

Two phases run inside the proxy routes, ordered so each has the context it needs:

```
request → SAFETY (pre-routing) → Intelligent Routing → provider call
        → OUTPUT (post-response) → response
```

- **Safety** (`guardrails/plugins/*`, phase `safety`) — runs before routing, so it
  needs no provider/model. PII detection, prompt-injection, keyword blocking, max
  input tokens, content moderation. A block here rejects the request before any
  provider cost.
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
- `runSafetyGuardrails` / `runOutputGuardrails` iterate the
  registry filtered by phase, skip any guardrail whose config block is
  absent/`disabled`, thread the (possibly PII-masked) content/text through, and stop
  at the first guardrail that blocks.
- Detectors: `detectors/pii.ts` (regex: email, phone, SSN, credit-card+Luhn, IP),
  `detectors/prompt-injection.ts` (heuristic phrase list), `detectors/moderation.ts`
  (OpenAI moderations endpoint). Content-shape-agnostic: they handle both chat
  `messages` and the Responses API `input` (via the shared `collectText` helper).

PII runs in two phases, so it's registered as two entries (`piiInputGuardrail`
safety, `piiOutputGuardrail` output) sharing one detector.

### Content moderation (`content_moderation`, safety phase)

Classifies request content for hate, violence, sexual, harassment, self-harm, and
related categories via OpenAI's `omni-moderation-latest` endpoint
(`detectors/moderation.ts` + `plugins/content-moderation.ts`). Input-only in V1.

- **Classifier is a platform feature, not billed to the org.** It uses the
  gateway-level `OPENAI_API_KEY` (env) — the one gateway-owned OpenAI call; normal
  proxy traffic uses per-org provider keys, never this. Model and per-call timeout are
  `MODERATION_MODEL` / `MODERATION_TIMEOUT_MS`.
- **Fails open.** If `OPENAI_API_KEY` is unset, or the call errors / times out /
  returns non-2xx / returns a malformed body, the detector returns "nothing flagged"
  and the request proceeds. A moderation outage never hard-fails traffic (same spirit
  as `getActiveGuardrails`). When the key is unset the feature is fully disabled.
- **Per-category + threshold.** The org picks which categories to enforce (default:
  all) and one score threshold (0–1); a category counts as flagged when its returned
  score is `>=` the threshold. One action (`detect` | `block`) applies to any flag.
- **Privacy.** Only category names + scores appear in the violation `reason` (e.g.
  `content flagged: hate(0.91)`). The scanned text is sent to OpenAI's moderations
  endpoint — this is the **one** guardrail that inspects content off-box (PII,
  prompt-injection, and keyword checks are all local, in-process). Worth flagging for
  privacy-sensitive orgs.
- **"Extremism"** is not a native OpenAI category; it's approximated by
  `hate/threatening` + `illicit/violent`. Label it accordingly in the dashboard.

## Config (`org_guardrails` table — singleton per org)

`{ clerk_org_id (PK), enabled, config jsonb, created_by, created_at, updated_at }`.
The `config` shape (each block independent; absent or `action:"disabled"` = off):

```jsonc
{
  "pii":              { "action": "detect"|"mask"|"block", "types": ["email","phone","ssn","credit_card","ip"] },
  "prompt_injection": { "action": "warn"|"block" },
  "keyword_blocking": { "action": "warn"|"block", "keywords": ["..."] },
  "max_input_tokens": { "limit": 20000 },
  "content_moderation": { "action": "detect"|"block", "categories": ["hate","violence","sexual","harassment","self-harm",...], "threshold": 0.5 }
}
```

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

- Safety/policy block (PII / prompt-injection / keyword / content moderation) → **403**
  `{ error: { message, type: "guardrail_blocked", code: <type> } }`
- Token limit block (max input tokens) → **400**
  `{ error: { message, type: "guardrail_limit_exceeded", code: <type> } }`
- Output block (non-streaming PII) → **403** `guardrail_blocked`. The provider call
  already happened, so the `request_logs` row still records `status:"ok"` + cost.

## Enforcement points

`routes/openai-proxy.route.ts` (chat) and `routes/openai-responses.route.ts`
(Responses, `input` field). Safety after envelope extraction (pre-routing); Output
before `res.json`
(non-streaming) and after stream completion (streaming, detect-only). The proxy
generates a `requestId` (`crypto.randomUUID()`) per request to correlate violations.

## Limitations (V1)

- **Streaming output is detect-only** — true mask/block would require buffering the
  whole stream (defeats streaming).
- **Regex PII** has lower recall on names/addresses than NER.
- **Token limits are pre-call estimates** (~4 chars/token via
  `estimatePromptTokens`); not exact provider counts.
- **Content moderation is input-only and detection, not a guarantee** — recall
  depends on OpenAI's classifier, it adds a network hop (~50–150ms, bounded by
  `MODERATION_TIMEOUT_MS`, fails open), and it sends request content off-box.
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

At inference time, the proxy routes emit `[guardrail]` safety/output lines
(documented in [18-logging.md](18-logging.md)). Hot-path read failures log
`[guardrail] ERROR` in `guardrails.service.ts` (fails open). Violation rows are
persisted to `guardrail_violations`; persistence failures log
`[guardrail] Failed to log guardrail violations`.
