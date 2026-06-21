# 14 — Intelligent Routing (`model: "auto"`)

Lets a client send `model: "auto"` and have the gateway pick a concrete
provider/model automatically. Routing runs **before** the attempt/fallback
machinery (`src/lib/fallback.ts`) and only rewrites the model — everything
downstream (`buildAttemptList` → `executeWithFallback` → `selectAdapter`) is
unchanged. Non-`auto` requests are completely unaffected (no extra work).

Code lives in `src/routing/`.

## Priority (first match wins)

```
Org routing rules   →   Request routing.goal   →   System default (balanced)
```

An explicit org rule beats a generic goal. Example: a rule
`task = code_generation → gpt-5.5` overrides `routing.goal = cheapest`.

## Request shape

```jsonc
{
  "model": "auto",
  "routing": {
    "goal": "cheapest",          // cheapest | fastest | best_quality | balanced
    "task": "code_generation"    // optional, client-supplied; only used to match rules
  }
}
```

The `routing` envelope is stripped from the body before it's forwarded upstream
(`extractRoutingConfig`, mirroring `extractReliabilityConfig`) — providers never
see it. `task` is **client-supplied**; the gateway never classifies prompts.

## Model catalog — `src/routing/catalog.ts`

The single source of truth for routing metadata. One `CatalogEntry` per routable
model: `provider`, `model`, `avgLatencyMs`, `qualityScore` (0–100),
`contextWindow`, `capabilities` (reasoning/coding/vision/tools).

- **Cost is not stored here.** `costScorePer1K(entry)` reads the billing table
  (`calculateCostUsd` in `src/lib/pricing.ts`) with a fixed 1K-in/1K-out
  reference mix, so routing and billing can't drift. A model with no price has a
  null cost score and is skipped by cost-sensitive goals.
- `model` MUST match a `pricing.ts` key AND be claimed by the provider's
  `adapter.resolveModel()`, or routing to it fails downstream.
- `avgLatencyMs` / `qualityScore` are hand-curated, used only for relative
  ranking. Keep them roughly current.

Adding a model/provider = add a catalog entry (+ adapter + pricing). No
routing-logic change.

## Engine — `src/routing/engine.ts`

`resolveRoute({ orgId, routing, messages })` returns
`{ provider, model, goal, reason }`:

1. **Candidate set** = catalog entries whose provider the org has a key for
   (`getConfiguredProviders`, cached 60s). If the org has no keys, falls back to
   the full catalog so the normal missing-key preflight still surfaces.
2. **Rules** — `getActiveRoutingRules(orgId)` (cached 60s) evaluated in `priority`
   order; first rule whose condition matches AND whose action model is in the
   catalog AND whose provider the org has a key for wins → `goal: "rule"`. A rule
   resolving to an unconfigured provider is skipped, so it degrades to goal
   routing rather than hard-failing the request with a missing-key 400.
3. **Goal** — validated `routing.goal`; rank candidates:
   `cheapest` = min cost, `fastest` = min latency, `best_quality` = max quality,
   `balanced` = equal-weight normalized blend of all three.
4. **Default** — `balanced`.

The engine's dependencies fail open (DB blip → empty rules/providers), so it
doesn't throw on the hot path.

`estimatePromptTokens` (`src/routing/estimate-tokens.ts`) is a coarse `~chars/4`
heuristic — good enough for a `prompt_tokens` rule threshold, **not** for billing.
It's computed lazily: only when at least one active rule has a `prompt_tokens`
condition, so a typical `auto` request never pays the `JSON.stringify` cost.

## Cost-Aware Routing — `src/routing/cost-aware.ts`

An opt-in extension that runs **after** `resolveRoute` picks a model and **before**
the attempt list is built. Instead of letting the `max_cost_per_request` usage
guardrail block an over-budget `model: "auto"` request outright, it re-pins the
**best model that still fits** under the limit — ranked by a weighted blend of
quality, cost, and latency (not the absolute cheapest).

- **Scope:** only `model: "auto"` requests. An explicitly-requested concrete model
  is never swapped — it keeps the original guardrail-block behavior.
- **Config** lives with the guardrail it relates to (the limit and the over-limit
  behavior are coupled): `max_cost_per_request` in the org guardrail config (see
  [the guardrails doc](#) / `src/guardrails/types.ts`):
  - `cost_aware_routing: true` — enable (absent/false → skipped, **zero overhead**).
  - `candidates?: string[]` — optional ordered candidate models (each must be a
    catalog model, validated at write time). Omitted → candidates derive from the
    catalog (the org's configured providers).
- **Selection** (`selectCostAwareModel`):
  1. Estimate the picked model's cost (shared helper `estimateRequestCostUsd`,
     `src/lib/cost-estimate.ts` — the **same** estimate the guardrail enforces, so
     they can't disagree). If it already fits, do nothing.
  2. Build candidates (configured list or catalog), restricted to the org's
     configured providers, excluding the picked model.
  3. Drop candidates that can't serve the request: missing a required capability
     (vision when the prompt has images, tools when tools/functions are defined)
     or whose `contextWindow` is below the estimated input.
  4. Estimate each remaining candidate; keep those `≤ limit_usd`.
  5. Among the in-budget candidates, pick the **best value** — a weighted score
     (`pickBestValue`) over relative quality / cost / latency, mirroring the engine's
     `pickBalanced` normalization but with quality-leaning weights
     (`SELECTION_WEIGHTS = quality 0.60, cost 0.25, latency 0.15`). So a stronger
     model that still fits beats a cheaper, lower-quality one.
  6. If none qualifies, return the selection **unchanged** — the `max_cost_per_request`
     guardrail then blocks exactly as before.
- **Provider-agnostic & fallback-safe:** it only re-pins the primary model (like
  the routing engine); `buildAttemptList`/`executeWithFallback` are unchanged.
- **Observability:** on a swap, the reason is appended to `routing_reason` (the
  swap is also visible as `requested_model` vs resolved `model`). `routing_goal`
  keeps the original goal. No `guardrail_violations` row — a swap is a success.

## Routing rules — `routing_rules` table

Org-wide, stored via `src/services/routing-rules.service.ts`, CRUD'd through
`/routing-rules` (`src/routes/routing-rules.route.ts`, `requireOrg` + Zod,
mirrors `/provider-keys`).

- `condition` (jsonb): `{ field: "task" | "prompt_tokens", operator: "eq"|"gt"|"gte"|"lt"|"lte", value }`
  (task uses `eq` only and only fires when a task is supplied).
- `action` (jsonb): `{ model, provider? }` — `model` must exist in the catalog
  (validated at create time); `provider` is derived from the catalog if omitted.
  When `provider` is supplied, the `(provider, model)` pair must exist in the
  catalog (rejected at create time), so a mismatched pair can't be saved as a
  rule that silently never matches.
- `priority` (lower runs first), `enabled`.
- A rule whose model isn't in the catalog is skipped at evaluation time so a
  stale/typo'd rule can't break routing.

`GET /routing-rules/catalog` (read-only, `requireOrg`) exposes the model catalog
+ relative cost score so the dashboard can populate the "route to" dropdown.

## Observability

Every `request_logs` row carries the routing decision (see
[06 — Request Logs](06-request-logs.md)):

- `requested_model` — what the caller asked for (`"auto"`, or the concrete model).
- `provider` / `model` — the **resolved** provider/model (existing columns).
- `routing_goal` — `"rule"` when a rule matched, else the applied goal.
- `routing_reason` — human-readable explanation (e.g. `cheapest model at $0.0012/1K reference tokens`).

These are null on non-`auto` requests.

## Routing decision in the response

For `model: "auto"` the same decision is also returned to the caller in the response
(no extra round-trip), so clients/the Playground can show what routing picked:

- **Non-streaming** — a top-level `routing` object on the chat-completion JSON.
- **Streaming** — a `routing` object inside the `gateway_metadata` SSE event (see
  [03 — Gateway](03-gateway.md)), alongside `cost_usd`/`usage`.

```jsonc
"routing": {
  "requested_model": "auto",
  "resolved_provider": "openai",
  "resolved_model": "gpt-4o-mini",
  "goal": "balanced",          // "rule" when a rule matched
  "reason": "system default (balanced): best cost/speed/quality tradeoff (...)"
}
```

`resolved_provider`/`resolved_model` reflect the **routing decision** (independent of any
later fallback). The field is omitted entirely for non-`auto` requests.

## Logging (control-plane `/routing-rules`)

Dashboard CRUD logs **mutations only** (see [18-logging.md](18-logging.md)):

| Event | Step | Level | Fields |
|---|---|---|---|
| Rule created | `[routing]` | INFO | `ruleId`, `userId`, `priority` |
| Rule deleted | `[routing]` | INFO | `ruleId`, `userId` |

List/catalog reads and expected 4xx responses are omitted. Rule conditions and
actions are not logged (may contain org-specific task labels).

At inference time (`model: "auto"`), the engine emits the full `[routing]` /
`[cost-routing]` trace documented in [18-logging.md](18-logging.md). A DB read
failure on the hot path logs `[routing] ERROR Failed to read active routing rules`
(fails open to goal routing).
