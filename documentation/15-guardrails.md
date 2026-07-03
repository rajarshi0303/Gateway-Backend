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
  input tokens, content moderation, custom regex rules. A block here rejects the
  request before any provider cost.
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
  (OpenAI moderations endpoint), `detectors/custom-regex.ts` (admin-defined patterns).
  Content-shape-agnostic: they handle both chat `messages` and the Responses API
  `input` (via the shared `collectText` helper / the same content-walk shape).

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

### Custom regex rules (`custom_regex`, safety phase)

Admin-defined regex patterns for org-specific sensitive tokens — Employee IDs,
internal project names, API keys, customer numbers, proprietary codes — added from
the dashboard with **no code change** (`detectors/custom-regex.ts` +
`plugins/custom-regex.ts`). Input-only. Fully local (in-process, zero network).

- **List of rules, per-rule action.** Unlike the other blocks, `custom_regex` holds a
  `rules[]` array; each rule is `{ id, label, pattern, flags?, action, enabled }` with
  its own action. One config can `mask` Employee IDs while it `block`s API keys.
  Precedence when several match: **block > mask > detect**.
- **Masking uses the rule label.** A `mask` match is replaced with
  `[REDACTED_<LABEL>]` (label uppercased, non-alphanumerics → `_`, e.g.
  `[REDACTED_EMPLOYEE_ID]`). The engine writes the masked content back to the request.
- **ReDoS-safe by construction at save time.** Patterns are validated in the Zod
  schema (`guardrails/types.ts`): they must compile, and they must pass the
  `safe-regex` catastrophic-backtracking check. Hard caps apply — ≤ 50 rules, pattern
  ≤ 300 chars, flags restricted to `g i m s u` (sticky `y` rejected; `g` is forced
  internally). An invalid/unsafe pattern is rejected with `400` at save and never
  reaches the request hot path. The same validation re-runs on the defensive hot-path
  re-parse, so a stored config that no longer passes is treated as off (fail-open).
- **Privacy.** The violation `reason` is redacted — rule labels + counts only (e.g.
  `custom rule(s) matched: Employee ID (2), API Key (1)`), never the matched value.
- **Zero overhead when empty.** `isActive` treats a `custom_regex` block with no
  enabled rules as inactive, preserving the engine-skip fast path.

## Config (`org_guardrails` table — singleton per org)

`{ clerk_org_id (PK), enabled, config jsonb, created_by, created_at, updated_at }`.
The `config` shape (each block independent; absent or `action:"disabled"` = off):

```jsonc
{
  "pii":              { "action": "detect"|"mask"|"block", "types": ["email","phone","ssn","credit_card","ip"] },
  "prompt_injection": { "action": "warn"|"block" },
  "keyword_blocking": { "action": "warn"|"block", "keywords": ["..."] },
  "max_input_tokens": { "limit": 20000 },
  "content_moderation": { "action": "detect"|"block", "categories": ["hate","violence","sexual","harassment","self-harm",...], "threshold": 0.5 },
  "custom_regex":       { "rules": [ { "id": "emp", "label": "Employee ID", "pattern": "EMP-\\d{6}", "flags": "i", "action": "mask", "enabled": true } ] }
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
- `POST /guardrails/simulate` → body `{ prompt }` (1–50 000 chars). Runs the Policy
  Simulator (below) against the org's **saved** config. Returns
  `{ data: { engineEnabled, decision: "allow"|"block", results: [{ guardrailType, status, reason }] } }`.
  Invalid body → `400 { error, details }`.

## Policy Simulator (`guardrails/simulator.ts`)

A read-only, off-the-request-path tool for onboarding/testing/demos/debugging. An
admin pastes a prompt and sees the verdict of **every active safety guardrail**
(`pass | detect | mask | warn | block`), each one's redacted reason, and the overall
decision.

- **Reuses the plugin registry, not the engine.** `simulateGuardrails(config, ctx)`
  iterates the same `GUARDRAILS` registry and calls each safety plugin's `checkInput`
  directly, so any guardrail later added to the registry is included automatically
  (safety phase only — a pasted prompt has no model response). Unlike the engine it
  **does not short-circuit** at the first block: every active guardrail is evaluated
  independently on the raw prompt so each row reflects that guardrail's own verdict.
- **Zero impact on the request path.** No edits to `engine.ts`/`registry.ts`/plugins.
  It logs nothing, writes nothing (no `guardrail_violations` rows), and never blocks —
  the `decision` field (block iff any guardrail blocks) is for display only. It runs on
  the control-plane `/guardrails` route (`requireOrg`), never inside the proxy.
- **One external call, same as production.** `content_moderation` still calls OpenAI's
  moderations endpoint (gateway key, not org-billed, fails open) so the simulation is
  faithful. The prompt is capped at 50 000 chars to bound that call.
- **Engine off / nothing enabled** → `{ engineEnabled: false, decision: "allow", results: [] }`.

## Error responses (on block)

Reuses the gateway envelope:

- Safety/policy block (PII / prompt-injection / keyword / content moderation /
  custom regex) → **403** `{ error: { message, type: "guardrail_blocked", code: <type> } }`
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
- **Custom regex is input-only and ReDoS-guarded, not ReDoS-proof.** `safe-regex` +
  caps reject pathological patterns at save time; it's a strong heuristic, not a
  formal linear-time guarantee (RE2 is a future upgrade path). Sequential masking can
  in theory let one rule match another rule's `[REDACTED_…]` placeholder (accepted
  edge, mirrors PII).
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
