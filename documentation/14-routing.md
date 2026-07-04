# 14 — Intelligent Routing (`model: "auto"`)

Lets a client send `model: "auto"` and have the gateway pick a concrete
provider/model automatically, using the org's **Feature Routing Policies**
(Intelligent Routing V2). Routing runs **before** the attempt/fallback machinery
(`src/lib/fallback.ts`) and only rewrites the model — everything downstream
(`buildAttemptList` → `executeWithFallback` → `selectAdapter`) is unchanged.
Non-`auto` requests are completely unaffected (no extra work).

The SDK only declares **what** the request is via the `metadata.feature` tag; the
dashboard decides **how** to route it. There is no per-request routing goal/task
envelope anymore. Code lives in `src/routing/`.

## Request shape

```jsonc
{ "model": "auto", "metadata": { "feature": "chat" } }   // load the "chat" policy
{ "model": "auto" }                                       // load the Default policy
```

`metadata.feature` is one of the gateway's supported metadata keys
(`pickMetadata` in `src/routes/proxy-shared.ts`); it's read for routing and
persisted to `request_logs.metadata`, then stripped before the body is forwarded
upstream. There is no `routing` envelope.

## Resolution

```
model: "auto"
  → feature policy for metadata.feature   (if one exists)
  → else the org Default Routing Policy
  → else a hardcoded balanced default
```

Once a policy is chosen, the engine resolves a model from it:

1. **Candidate set** = catalog entries whose provider the org has a key for.
2. **Pinned Model** — if set, route directly to it, skipping every step below
   (required capabilities, input-token rule, preferred providers/models, goal
   ranking) entirely. Only takes effect when the model is a known catalog
   entry AND the org has a connected key for its provider; otherwise it's
   skipped (fails open) and resolution continues at step 3.
3. **Required Capabilities** — hard filter; a candidate must support every
   listed capability. Fails open (filter ignored) if it would empty the set.
4. **Input-Token rule** — if present and the estimated prompt size matches,
   pin its model (overrides goal). Skipped if the model isn't in the catalog or
   its provider isn't configured.
5. **Preferred Providers, then Preferred Models** — soft preference; narrows the
   candidates when at least one is viable, otherwise ignored.
6. **Goal** — rank the survivors: `cheapest` = min cost, `fastest` = min latency,
   `best_quality` = max quality × success rate, `balanced` = equal-weight
   normalized blend. Latency, reliability, **and quality** now fold in **live
   metrics** from `routing_metrics` when a model has enough recent traffic;
   otherwise they fall back to the hand-curated catalog values. See **Live routing
   metrics** below.

## Model catalog — `src/routing/catalog.ts`

The single source of truth for routing metadata. One `CatalogEntry` per row in
`model_pricing` (every synced OpenAI + Anthropic chat model): `provider`, `model`,
`avgLatencyMs`, `qualityScore` (0–100), `contextWindow`, `capabilities`
(reasoning/coding/vision/tools). Also exports `ROUTING_GOALS`/`RoutingGoal`,
`CAPABILITY_KEYS`/`CapabilityKey`, and `hasCapabilities(entry, required)`.

- **Cost is not stored here.** `costScorePer1K(entry)` reads the billing table
  (`src/lib/pricing.ts`) with a fixed 1K-in/1K-out reference mix, so routing and
  billing can't drift. A model with no price has a null cost score and is skipped
  by cost-sensitive goals.
- `model` MUST match a `model_pricing` row AND be claimed by the provider's
  `adapter.resolveModel()`, or routing to it fails downstream.
- `contextWindow` and `capabilities.reasoning` are aligned with the synced
  pricing row (`max_input_tokens`, `supports_reasoning`). `avgLatencyMs` /
  `qualityScore` are hand-curated per tier (dated variants inherit the family
  values), used for relative ranking. `avgLatencyMs` and `qualityScore` are now
  the **fallbacks**: the engine prefers the live `routing_metrics` values when
  enough recent traffic exists (see **Live routing metrics** below).

Adding a model/provider = add a catalog entry (+ adapter + pricing). No
routing-logic change.

## Live routing metrics — `routing_metrics` + the sweep

Static catalog `avgLatencyMs`/`qualityScore` drift from reality. Live metrics
replace the static latency/reliability/quality signals with numbers derived from
production traffic, keeping the catalog only as the fallback for new or
low-traffic models.

**Data flow.** An in-process `node-cron` sweep
(`src/jobs/routing-metrics-cron.ts`) runs every 12h (`ROUTING_METRICS_CRON`,
UTC), calling `runMetricsSweep()` in `src/services/routing-metrics.service.ts`.
That invokes the `refresh_routing_metrics(p_window_hours)` Postgres function
(migrations 032 + 039), which aggregates the trailing `ROUTING_METRICS_WINDOW_HOURS`
(default 24) of `request_logs` and upserts one row per `(provider, model)` into
`routing_metrics`. The sweep is **global, not per-org** — latency/reliability are
properties of the upstream model, so all orgs' traffic pools into one measurement
(more data, faster threshold crossing, one cheap sweep). Enable on **exactly one
instance** via `ROUTING_METRICS_ENABLED=true` (cache invalidation isn't
cross-instance); the cron is a structural twin of the forecast sweep
([17-cost-forecast.md](17-cost-forecast.md)) with an in-flight guard.

**Read path.** `getRoutingMetrics()` returns a `Map<"provider:model", row>` from a
global in-memory cache (`ROUTING_METRICS_CACHE_TTL_MS`, default 30s), refreshed
lazily and invalidated by a successful sweep. On any DB error it returns an empty
Map (fail open) and the engine uses catalog values.

**Goal → metric mapping:**

| Goal | Metric | Source → fallback |
|---|---|---|
| `cheapest` | live pricing | `model_pricing` (already live; unchanged) |
| `fastest` | live latency | `routing_metrics.average_latency_ms` → `catalog.avgLatencyMs` |
| `best_quality` | quality × reliability | `(routing_metrics.live_quality_score → catalog.qualityScore) × routing_metrics.success_rate` |
| `balanced` | cost + latency + quality + reliability | 4-way normalized blend → 3-way (cost/latency/quality) when no candidate has live reliability data |

**Threshold & fallback semantics:**

- A live latency/reliability row is used only when
  `requestCount >= ROUTING_METRICS_MIN_REQUEST_COUNT` (default 100); below that,
  the model ranks on catalog latency/reliability silently.
- Live **quality** is gated separately, on `evaluation_count >=
  ROUTING_QUALITY_MIN_EVAL_COUNT` (default 20) — a *lower*, independent threshold,
  because quality is a **sampled** signal (only a fraction of requests get a
  quality verdict). Below that, quality falls back to `catalog.qualityScore`.
- `average_latency_ms` is nullable (a model with 0 successful requests has no
  average) — a null falls back to `catalog.avgLatencyMs`. `live_quality_score` is
  likewise null (and ignored) until the model has evaluated traffic.
- In `balanced`, models without live data are scored with `successRate = 1.0`
  (neutral — no penalty for new/low-volume models), and the reliability dimension
  is only added when **at least one** candidate has live data, so a quiet system
  degrades cleanly to the original 3-way `/3` blend (backward compatible).
- `best_quality`/`balanced` routing logs carry `qualitySource: "live" | "catalog"`
  (and `fastest`/`balanced` carry `source` for latency) so you can see which
  signal won.

### Live quality score — the pluggable quality signal

`live_quality_score` (0–100, same scale/polarity as `catalog.qualityScore`) is
**derived** from real production quality signals in the sweep. Today the only
signal is **Hallucination Detection**: `refresh_routing_metrics` averages
`request_logs.hallucination_confidence` (an LLM-as-a-Judge trustworthiness score,
HIGH = good; see [22-hallucination.md](22-hallucination.md)) over the evaluated
rows in the window (`hallucination_confidence IS NOT NULL`). Unevaluated requests
are ignored — neither counted in `evaluation_count` nor averaged.

The derivation is a **single SQL seam** inside `refresh_routing_metrics` (migration
039). Future quality signals — Groundedness (RAG), Cross-Model Verification,
Human/AI Evaluations, Benchmarks, Citation Verification, Internal Scoring — are
added by aggregating their raw columns and blending them into that one
`live_quality_score` expression. **The routing engine consumes only
`live_quality_score` (+ `evaluation_count` as the min-sample gate) and stays
unaware of how it's derived** — no engine change is needed to add a new signal.

New `routing_metrics` columns (migration 039): `average_confidence`,
`evaluation_count`, `live_quality_score`, `quality_computed_at` (see
[12-database.md](12-database.md)).

## Engine — `src/routing/engine.ts`

`resolveRoute({ orgId, feature?, messages })` returns
`{ provider, model, goal, reason }`. It loads the active policy set via
`getActivePolicies(orgId)` (cached 60s) and derives the feature policy / default
policy from it, then runs the resolution above. `goal` carries the policy goal,
`"pinned_model"` when the policy's Pinned Model resolved the request, or
`"input_token"` when the token rule pinned the model.

It also loads live metrics in the same `Promise.all` via
`getRoutingMetrics()` (a single global cache, not per-org), threaded into the goal
ranking. A file-scope `liveFor(entry, metrics)` helper returns a model's live row
only when `requestCount >= ROUTING_METRICS_MIN_REQUEST_COUNT` (default 100),
otherwise `null` → catalog fallback for latency/reliability. A sibling
`liveQualityFor(entry, metrics)` gates the quality signal on
`evaluation_count >= ROUTING_QUALITY_MIN_EVAL_COUNT` (default 20) and returns
`live_quality_score` or `null` → `catalog.qualityScore`. The metrics read fails
open (empty Map), so the engine never blocks the hot path on it.

The engine's dependencies fail open (DB blip → empty policy set → hardcoded
balanced default; capability filter that empties the set is ignored), so it
doesn't throw on the hot path.

`estimatePromptTokens` (`src/routing/estimate-tokens.ts`) is a coarse `~chars/4`
heuristic — good enough for an input-token threshold, **not** for billing. It's
computed lazily: only when the resolved policy has an input-token rule, so a
typical `auto` request never pays the `JSON.stringify` cost.

## Feature routing policies — `feature_routing_policies` table

Org-wide, stored via `src/services/feature-policies.service.ts`, CRUD'd through
`/routing-policies` (`src/routes/routing-policies.route.ts`, `requireOrg` + Zod).
**Exactly one policy per feature**, plus one Default Routing Policy per org.

- `feature` (text, null on the default policy) / `is_default` (boolean). DB
  unique indexes enforce one policy per `(org, feature)` and one default per org;
  the route maps a unique violation to **409**.
- `goal` — `cheapest` | `fastest` | `best_quality` | `balanced`.
- `required_capabilities` (jsonb array) — subset of `reasoning`/`coding`/`vision`/`tools`.
- `preferred_providers` (jsonb array) / `preferred_models` (jsonb array of catalog
  model names, validated at create time).
- `input_token` (jsonb, nullable): `{ operator: "eq"|"gt"|"gte"|"lt"|"lte", value,
  action: { model, provider? } }` — the migrated Input-Token routing. `model`
  must exist in the catalog; when `provider` is supplied the `(provider, model)`
  pair must exist (rejected at create time).
- `pinned_model` (text, nullable) — a catalog model name to always route this
  policy to, skipping the rest of the pipeline. Validated against the catalog
  at create time (`isCatalogModel`); provider connectivity is checked live at
  request time in the engine (see **Resolution** above), not at save time,
  since a provider key can be connected/disconnected after the policy is saved.
- `enabled`.

`GET /routing-policies/catalog` (read-only, `requireOrg`) exposes the model
catalog + relative cost score so the dashboard can populate the preferred-model
and input-token pickers.

## Observability

Every `request_logs` row carries the routing decision (see
[06 — Request Logs](06-request-logs.md)):

- `requested_model` — what the caller asked for (`"auto"`, or the concrete model).
- `provider` / `model` — the **resolved** provider/model (existing columns).
- `routing_goal` — the applied policy goal, `"pinned_model"` when the policy's
  Pinned Model resolved it, or `"input_token"` when the token rule pinned the
  model.
- `routing_reason` — human-readable explanation (e.g. `highest quality score (96)`).

These are null on non-`auto` requests. The request's `feature` is captured in the
existing `request_logs.metadata`.

## Routing decision in the response

For `model: "auto"` the same decision is also returned to the caller (no extra
round-trip), so clients/the Playground can show what routing picked:

- **Non-streaming** — a top-level `routing` object on the chat-completion JSON.
- **Streaming** — a `routing` object inside the `gateway_metadata` SSE event (see
  [03 — Gateway](03-gateway.md)), alongside `cost_usd`/`usage`.

```jsonc
"routing": {
  "requested_model": "auto",
  "resolved_provider": "anthropic",
  "resolved_model": "claude-opus-4-8",
  "goal": "best_quality",        // or "pinned_model" / "input_token" when pinned
  "reason": "highest quality score (96)"
}
```

`resolved_provider`/`resolved_model` reflect the **routing decision** (independent
of any later fallback). The field is omitted entirely for non-`auto` requests.

## Logging (control-plane `/routing-policies`)

Dashboard CRUD logs **mutations only** (see [18-logging.md](18-logging.md)):

| Event | Step | Level | Fields |
|---|---|---|---|
| Policy created | `[routing]` | INFO | `policyId`, `feature`, `isDefault`, `userId` |
| Policy updated | `[routing]` | INFO | `policyId`, `feature`, `isDefault`, `userId` |
| Policy deleted | `[routing]` | INFO | `policyId`, `userId` |

List/catalog reads and expected 4xx responses are omitted.

At inference time (`model: "auto"`), the engine emits the full `[routing]` trace
documented in [18-logging.md](18-logging.md). A DB read failure on the hot path
logs `[routing] ERROR Failed to read active routing policies` (fails open to the
hardcoded balanced default).
