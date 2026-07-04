# 22 — Hallucination Detection

An asynchronous, best-effort quality signal. For a sampled fraction of
successful chat completions, an **LLM-as-a-Judge** rates how factually grounded
the response was and records a **Confidence Score (0–100)**, a **Risk Level**
(low/medium/high), and a short explanation on the request log.

It is **off the request path**: the judge runs in a background task *after* the
client already has its response. It never blocks, modifies, or regenerates
anything. When the feature is disabled for an org or a request isn't sampled, the
cost is one cached config read and nothing else.

## Confidence semantics

**HIGH confidence = trustworthy** (the response looks factually grounded and
well-supported). Risk is the inverse (high confidence → low risk). This is the
opposite polarity of a "hallucination probability" — a 90 means *good*.

## Platform key, never the org's

The judge always calls OpenAI with the **platform** `OPENAI_API_KEY` (the same
gateway-owned key the content-moderation guardrail uses) and the cheapest
suitable model (`HALLUCINATION_MODEL`, default `gpt-4o-mini`). It **never** uses
an org's connected provider key or consumes their quota. The judge's own token
cost is absorbed by the platform and is **not** recorded on `request_logs` in V1.
Fails **open** (stores nothing) when the key is unset or the call fails.

## Configuration (per org)

`org_hallucination_settings` (singleton per org, migration `036`):

| Column | Meaning |
|---|---|
| `enabled` | master toggle; the judge never runs when false |
| `sample_rate` | percent of successful responses to evaluate — any whole number `1`–`100` (migration 038; the dashboard offers `1/5/10/25/50/100` as quick-picks). DB CHECK: `between 1 and 100` |

Managed via `GET`/`PUT /hallucination` (`src/routes/hallucination.route.ts`,
`requireOrg`). The service (`src/services/hallucination.service.ts`) follows the
standard 60s-TTL cache + upsert-invalidates pattern; `getActiveHallucinationConfig`
is the hot-path read and **fails closed** (null → disabled) on any error.

Env knobs (`src/config/env.ts`): `HALLUCINATION_MODEL` (default `gpt-4o-mini`),
`HALLUCINATION_TIMEOUT_MS` (default `15000` — generous, it's off the hot path).

## Where the verdict is stored

Nullable columns on `request_logs` (migration `037`), mirroring the Cost
Governance columns (migration 025). All null unless the request was sampled and
successfully evaluated — existing rows stay valid with no backfill.

| Column | Meaning |
|---|---|
| `hallucination_confidence` | 0–100, HIGH = trustworthy |
| `hallucination_risk` | `low` / `medium` / `high` |
| `hallucination_explanation` | short judge rationale |
| `hallucination_evaluated_at` | when the verdict was written |

The dashboard reads these columns directly (see [07 — Analytics](07-analytics.md));
there is no dedicated backend read endpoint.

## Request lifecycle integration

In `src/routes/openai-proxy.route.ts` (chat completions only in V1):

1. **Setup** — `getActiveHallucinationConfig(orgId)` is kicked off concurrently
   with the guardrail/budget/payload reads (no serial round trip).
2. **Sampling decision** — once those resolve, roll the dice once:
   `sampled = cfg?.enabled && Math.random()*100 < cfg.sampleRate`.
3. **Capture gate** — `sampled` is OR-ed into the streaming `shouldCapture` flag
   so a sampled stream's assistant text is assembled only when needed.
4. **After the response is flushed** — on a sampled, successful, *delivered*
   response (skipped if an output guardrail blocked the body), the route calls
   `evaluateHallucinationInBackground({ requestId, orgId, prompt, completion })`
   next to the existing `logRequestInBackground` / `recordSpendInBackground`
   calls.

The prompt is assembled from the request `messages` (`extractMessagesText`); the
completion is `extractChatCompletionText(openaiJson)` (non-streaming) or
`extractStreamedAssistantText(...)` (streaming).

## Background job

`src/hallucination/`:

- `judge.ts::judgeHallucination(prompt, completion)` — POSTs to
  `${OPENAI_BASE}/chat/completions` with the platform key, `response_format:
  json_object`, own `AbortController` + timeout. Validates the JSON verdict with
  `verdictSchema` (clamps confidence, checks risk enum). Returns `null` on any
  failure (fail-open). Modeled on the moderation detector.
- `evaluate.ts::evaluateHallucinationInBackground(input)` — routes through
  `runBackgroundTask` (concurrency-capped, drained on shutdown), runs the judge,
  then `UPDATE request_logs … WHERE gateway_request_id = requestId AND
  clerk_org_id = orgId`. The judge call (seconds) dwarfs the row insert (tens of
  ms), so the row exists by the time we update; if it doesn't (0 rows) or the
  judge fails open, it logs and drops. Never throws.
  - When the route passes `scoreInput` (reliability + latency signals), the same
    UPDATE also re-writes `response_score` with trustworthiness folded in — the
    enriched [Response Score](23-response-score.md). Omitted → the row's
    insert-time base score stands.

## Extensibility (future)

V1 is one check type (LLM-as-a-Judge). Cross-Model Verification, Groundedness
(RAG), and Citation Verification can be added later as additional check types
(e.g. a `hallucination_evaluations` detail table keyed on the request), while the
headline verdict stays on `request_logs` for fast list rendering.

## Invariants

- Off the request path: the client always gets its response before any judge
  work; detection never blocks/alters/regenerates.
- Platform key only — never an org provider key or quota.
- Fails open everywhere (missing key, timeout, non-2xx, unparseable verdict, DB
  error) → nothing stored, request unaffected.
