# 23 — Response Score

A per-response **0–100 quality score** for a single delivered chat completion
(HIGH = better). It blends the quality signals the gateway already records into one
at-a-glance number shown on the request row.

**Not** the same as the **Live Quality Score** ([14 — Routing](14-routing.md)),
which is a per-`(provider, model)` 24h *aggregate* on `routing_metrics` consumed by
the routing engine. Response Score is per **single response**; Live Quality Score
is per **model**. They're complementary — Response Score is the natural future
feeder into the `live_quality_score` derivation seam (migration 039), but that
wiring is not built yet.

## What it combines (V1)

Each component is 0–100; the final score is a weighted blend **re-normalized over
only the components present**, so a signal that wasn't measured never lowers the
score:

```
final = round( Σ(componentᵢ · weightᵢ) / Σ(weightᵢ present) )
```

| Component | Source (already on the row / in hand) | Weight |
|---|---|---|
| Reliability | `status` + `retry_count` | 0.45 |
| Latency | `latency_ms` vs a fixed band | 0.20 |
| Trustworthiness | `hallucination_confidence` (0–100) — only when sampled + judged | 0.35 |

- **Reliability:** `ok` starts at 100 and loses `PENALTY_PER_RETRY` (20) per HTTP
  retry, floored at `RELIABILITY_RETRY_FLOOR` (40); an `error` response is 0.
- **Latency:** full marks at/under `LATENCY_FULL_MS` (2s), linear decay to
  `LATENCY_FLOOR_SCORE` (40) at/over `LATENCY_FLOOR_MS` (60s). Generous ceiling so
  slow reasoning models aren't unfairly punished.
- **Trustworthiness:** the hallucination judge's confidence, clamped to 0–100.

Guardrails are **not** a V1 component (deferred): a guardrail *block* never
produces a `request_logs` row, and the softer detect/mask/warn actions add the
most plumbing for the least signal.

The math lives in one pure function, `computeResponseScore`
([src/scoring/response-score.ts](../src/scoring/response-score.ts)) — no I/O, same
spirit as the guardrails/routing engines. Weights and bands are named constants;
`SCORE_VERSION` is stamped into every stored breakdown.

## Where it's stored

Nullable columns on `request_logs` (migration `040`), mirroring the hallucination
columns (037). All null unless the request was a delivered chat response.

| Column | Meaning |
|---|---|
| `response_score` | 0–100 smallint, HIGH = better; NULL until scored |
| `response_score_breakdown` | jsonb: `{ version, score, components, coverage, inputs }` |
| `response_scored_at` | when the score was last written |

`coverage` lists the components that contributed (e.g. `["reliability","latency"]`
vs `[…,"trustworthiness"]`) so the UI can say *"scored on reliability + latency"*.

The dashboard reads these columns directly on request-detail rows — there is no
read endpoint and no `analytics_overview` change (same precedent as hallucination).

## Write model (two sites, one function, no new background task)

1. **Base score on insert.** When the chat route flags a delivered response
   (`scoreResponse: true` on the `RequestLogEntry`), `logRequest`
   ([src/logging/request-log.ts](../src/logging/request-log.ts)) computes the base
   score (Reliability + Latency) and writes the three columns on the **same
   INSERT** — so it never races the row's own creation.
2. **Trustworthiness enrichment on the hallucination UPDATE.** For sampled +
   successfully-judged requests, `evaluate`
   ([src/hallucination/evaluate.ts](../src/hallucination/evaluate.ts)) re-runs the
   same pure function with `hallucination_confidence` folded in and re-writes
   `response_score` in the **same UPDATE** that stores the verdict (no extra
   query). The judge takes seconds, so the row reliably exists by then.

Unsampled requests keep their base score; a judge that fails open leaves the base
score untouched.

## Request lifecycle integration

In [src/routes/openai-proxy.route.ts](../src/routes/openai-proxy.route.ts), the two
terminal **success** sites (streaming ~L945, non-streaming ~L1095):

- set `scoreResponse: !clientGone && !streamError` (streaming) / `!outputBlocked`
  (non-streaming) on the `logRequestInBackground({...})` call — the same predicate
  that gates cost and hallucination;
- pass `scoreInput: { status, latencyMs, retryCount }` into the existing
  `evaluateHallucinationInBackground({...})` call.

Intermediate failover, preflight, budget-block, upstream-error, and catch rows are
**not** scored → `response_score` stays NULL. Chat completions only in V1
(mirrors Hallucination Detection); the Responses API route is not scored.

## Extensibility (future)

New signals (Guardrails, Groundedness, Citation Verification, Cross-Model
Verification, Human/AI evals) are added as new components + weights in
`computeResponseScore`. Bump `SCORE_VERSION`; stored breakdowns carry the version
and raw `inputs` so old scores stay interpretable. No schema change needed.

## Invariants

- **Off the request path:** computed from data already in hand; the client always
  has its response before any score is written. Never blocks/alters/regenerates.
- **Fail-open:** absent components re-normalize (never zero-fill); any write failure
  is best-effort and never surfaces to the client (same as request logging).
- **Backward compatible:** nullable columns, no backfill; unscored/older rows read
  as NULL ("not scored").
