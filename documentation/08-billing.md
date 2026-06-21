# 08 — Billing / Pricing

## Purpose
Turn normalized token counts into a USD cost (`request_logs.cost_usd`), the basis
for all cost analytics. There is **no invoicing/payment system** in this
backend — "billing" here means cost *calculation* per request. The same
`calculateCostUsd` output feeds organization budgets — see
[16 — Cost Governance](16-cost-governance.md).

## Key files
- [src/lib/pricing.ts](../src/lib/pricing.ts) — `calculateCostUsd` + math helpers
- [src/services/pricing.service.ts](../src/services/pricing.service.ts) — in-memory pricing cache + DB lookup
- [src/services/pricing-sync.service.ts](../src/services/pricing-sync.service.ts) — LiteLLM registry sync
- [src/routes/pricing-sync.route.ts](../src/routes/pricing-sync.route.ts) — `POST /internal/sync-pricing`
- [src/logging/request-log.ts](../src/logging/request-log.ts) — calls `calculateCostUsd` at log time
- [src/routes/openai-proxy.route.ts](../src/routes/openai-proxy.route.ts) — injects `cost_usd` into API responses
- [src/lib/cost-estimate.ts](../src/lib/cost-estimate.ts) — pre-flight cost **estimate** (`estimateRequestCostUsd`)

## Pre-flight cost estimation

Distinct from the authoritative post-call cost above, `estimateRequestCostUsd`
estimates a request's cost **before** the provider call from `estimatePromptTokens`
(~chars/4) for input and the request's `max_tokens` / the model's `max_output_tokens`
/ a 1024 fallback for output. It returns `null` for unpriced models (callers fail
open). It is the **single** estimate shared by the `max_cost_per_request` guardrail
(enforces the limit) and Cost-Aware Routing (optimizes against it) so the two can
never disagree. Approximate by design — never used for `cost_usd`.

## Pricing data source

Model pricing is stored in the `model_pricing` database table and kept current by
a daily sync from the [LiteLLM pricing registry](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json)
— a community-maintained JSON file that tracks provider price changes within hours
of publication. The gateway syncs **OpenAI and Anthropic `chat` models only**.

`model_pricing` stores per-token rates (matching LiteLLM's convention). The math
helpers in `pricing.ts` multiply by 1000 to get per-1K rates for the formulas.

## Request-time pricing lookup

`calculateCostUsd` calls `getModelPricing(model)` which follows a two-level chain:

```
1. In-memory Map (populated at startup, refreshed after each sync)
   → hit: return row immediately (zero DB I/O)
   → miss: log "[pricing] Cache miss: <model>"

2. DB query: SELECT * FROM model_pricing WHERE model_name = $1
   → hit: populate Map for next time, return row
       log "[pricing] DB fallback hit: <model>"
   → miss: return null
       log "[pricing] No pricing found for model: <model>"
```

`null` → `cost_usd = NULL` in `request_logs`. The caller is never blocked or
errored; cost just stays unset for unknown models.

## Startup cache load

Before the HTTP server starts accepting traffic, `index.ts` calls `loadPricingCache()`,
which reads the full `model_pricing` table into the in-memory Map:

```
DB Ready → loadPricingCache() → [success or logged failure] → app.listen()
```

If the load fails, the error is logged and the server starts anyway. All requests
fall through to per-request DB lookups until the cache is refreshed by a sync.

## Pricing sync (`POST /internal/sync-pricing`)

Protected by `Authorization: Bearer <PRICING_SYNC_SECRET>`. Returns 503 if the
env var is not set (endpoint disabled).

**Sync flow:**
1. Fetch LiteLLM JSON (~2000 model entries)
2. Filter to `litellm_provider` in `['openai', 'anthropic']` and `mode = 'chat'`
3. Compare incoming rates to current DB rows
   - All cost changes → recorded in `pricing_sync_logs.changes`
   - Changes above `PRICING_CHANGE_ALERT_THRESHOLD_PCT` (default 20%) → also in
     `pricing_sync_logs.high_changes` + `[pricing-sync] WARN` in server logs
4. Bulk upsert all models (unconditionally — threshold never blocks updates)
5. Refresh in-memory Map from updated DB
6. Write audit row to `pricing_sync_logs`

### Structured logging
The route logs **auth rejections only** (`[pricing-sync] Sync rejected` on bad
Bearer). Sync work logs in `pricing-sync.service.ts`: `Starting sync` → per-model
`Input/Output cost changed` WARN when above `PRICING_CHANGE_ALERT_THRESHOLD_PCT`
→ `[pricing] Pricing cache refreshed` → terminal `Completed` (counts + duration)
or `Sync failed`. Intermediate fetch/upsert steps are omitted; counts appear on
`Completed`. Full change detail is in `pricing_sync_logs` / the HTTP response body.

**Environment variables:**
| Variable | Type | Default | Purpose |
|---|---|---|---|
| `PRICING_SYNC_SECRET` | string optional | — | Bearer token; endpoint disabled if absent |
| `PRICING_CHANGE_ALERT_THRESHOLD_PCT` | number optional | `20` | Flag threshold for `high_changes` |

## How it works

`calculateCostUsd({ provider, model, inputTokens, outputTokens, ... })`:
1. Calls `getModelPricing(model)` (cache → DB → null).
2. **Unknown model → `null`** (cost stays NULL; logged per-miss).
3. Applies the provider's cost formula and rounds to 6 dp (fits `numeric(12,6)`).

## Cost formula
```
cached        = min(cachedInputTokens, inputTokens)   // clamp: cached ⊆ input
uncachedInput = inputTokens - cached
cost = uncachedInput/1000 * input_rate
     + cached/1000        * cached_rate
     + outputTokens/1000  * output_rate
```

**Anthropic adds cache-WRITE lines** (OpenAI has no cache-write charge):
```
     + cacheCreation5mInputTokens/1000 * cache_write_5m_rate    // 5-minute TTL
     + cacheCreation1hInputTokens/1000 * (input_rate * 2)       // 1-hour TTL
```
`cache_write_5m_rate` is the synced `cache_creation_input_token_cost` column when
present, otherwise `input_rate * 1.25` (Anthropic's documented 5m premium). The
1-hour rate has no dedicated column, so it's always `input_rate * 2`.
Cache-write tokens are **not** part of `inputTokens` — Anthropic reports and
bills them as a separate, premium-priced bucket. The per-TTL split comes from
`usage.cache_creation.{ephemeral_5m,ephemeral_1h}_input_tokens`; when only the
aggregate `cache_creation_input_tokens` is present, the adapter attributes it to
the 5m bucket (the default TTL). Without this, every cache-warming request
(typically the first turn of a cached conversation) undercounts by the **entire**
cache-write cost, not merely the premium.

### Why Input Cost = Normal Input Cost + Cached Input Cost

Not all input tokens cost the same. When a portion of the prompt was served
from the provider's prompt cache, those tokens are billed at a **discount rate**
— not the standard input rate. So the input cost line has to be split into two:

```
Input Cost  =  Normal Input Cost       (uncached tokens × full input rate)
            +  Cached Input Cost       (cached tokens   × discounted rate)
```

Treating all input tokens at the full rate would **overcharge** requests that
benefited from caching. The split ensures each token is billed at exactly what
the provider charges.

### Why cached tokens cannot be ignored

`cachedInputTokens` is always a **subset** of `inputTokens` — the provider
already counts them inside the total. If you simply applied `inputTokens × input_rate`
across the board, cached tokens would be charged at the full rate instead of
the discount, making every cache-hit request more expensive than it actually is.

| Provider  | Cached rate default | Effect of ignoring |
|-----------|---------------------|--------------------|
| OpenAI    | 50% of input rate   | 2× overcharge on cached tokens |
| Anthropic | 10% of input rate   | 10× overcharge on cached tokens |

Anthropic's discount is far larger (90% off), so the error would be especially
significant for Claude requests with long cached system prompts.

The `cache_read_input_token_cost` DB column is used when present; otherwise the
provider default applies (50% for OpenAI, 10% for Anthropic).

**Concrete example** — 1 000 cached input tokens on `gpt-4o`:
```
Correct:   1000/1000 × $0.00125  =  $0.00125   (50% cached rate)
Wrong:     1000/1000 × $0.0025   =  $0.00250   (full rate — overcharge by $0.00125)
```

The formula subtracts cached tokens from the full-rate bucket and re-bills them
at the cached rate, so the total is always accurate.

- **`cachedInputTokens` is always a subset of `inputTokens`** by the
  `NormalizedUsage` contract — OpenAI reports it that way natively; the Anthropic
  adapter folds `cache_read_input_tokens` into `inputTokens` so the same rule
  holds (see [04-providers.md](04-providers.md)).
- **`reasoningTokens` is NOT a separate line** — it's already inside
  `outputTokens` and billed at the output rate (see [reasoning_tokens](#reasoning_tokens) below).

## reasoning_tokens

Certain models (OpenAI `o1`, `o3`, `o4-mini`, GPT-5 series) perform hidden
chain-of-thought reasoning before producing their visible answer. The provider
reports this as `reasoning_tokens` — a subset of `output_tokens` the model
consumed on internal thinking that never appears in the response text.

```
output_tokens  =  reasoning_tokens  +  visible answer tokens
                  (hidden thinking)     (what the caller sees)
```

**Why it is not a separate cost line:**
The provider bills reasoning tokens at the standard output rate and already
includes them in `output_tokens`. The cost formula therefore needs no special
case — the output line covers everything:

```
cost = uncachedInput/1000 * input_rate
     + cached/1000        * cached_rate
     + outputTokens/1000  * output_rate   ← includes reasoning_tokens
```

**Why it is stored in `request_logs`:**
`reasoning_tokens` is recorded as a diagnostic column (`int`, default 0) so
operators can see what fraction of output cost came from thinking vs. the
visible answer — useful for understanding costs on reasoning-heavy workloads
without affecting the billing math.

Currently `reasoning_tokens` is populated for OpenAI o-series and GPT-5 models
only. Anthropic's extended thinking tokens are billed within `output_tokens` but
not reported separately in usage today, so the column stays `0` for Claude
requests.

## Cost in API responses

`cost_usd` is returned to the caller on every successful request — no extra round-trip needed.

**Non-streaming:** the gateway calls `await calculateCostUsd()` right after `adapter.parseResponse()`, then injects `cost_usd` into the `usage` object before `res.json()`.

```json
{
  "usage": {
    "prompt_tokens": 100,
    "completion_tokens": 50,
    "total_tokens": 150,
    "cost_usd": 0.000750
  }
}
```

**Streaming — translate mode (Anthropic):** a `gateway_metadata` SSE event is emitted immediately **before** `data: [DONE]`:

```
event: gateway_metadata
data: {"cost_usd":0.000750,"usage":{"prompt_tokens":100,"completion_tokens":50,"total_tokens":150,"cached_tokens":0}}

data: [DONE]
```

**Streaming — passthrough mode (OpenAI):** raw upstream bytes are forwarded before event parsing, so the gateway cannot intercept `[DONE]` mid-stream without buffering. The `gateway_metadata` event is emitted **after** `data: [DONE]` (before `res.end()`). Standard OpenAI SDKs (which stop at `[DONE]`) will not see it; custom clients that continue reading past the sentinel will.

## Business rules / edge cases
- **Un-priced model ⇒ `cost_usd = NULL`**, not 0. Analytics coalesces NULL→0 when
  summing, but the row honestly records "not calculated."
- Models not in `model_pricing` stay NULL until the next sync populates them.
- **Anthropic cache *creation* tokens are billed** at the write premium (1.25× for
  5m TTL, 2× for 1h), split by TTL from the `usage.cache_creation` breakdown, and
  stored summed in `request_logs.cache_creation_input_tokens`.
- Cost is computed for errored rows **only if** they carried billable usage
  (mid-stream failure after tokens were counted); pure failures stay NULL.

## Routing cost scores (`costScorePer1K`)

The routing engine uses `costScorePer1K(entry)` to rank models for
cost-sensitive goals (`cheapest`, `balanced`). This function reads from the
in-memory Map synchronously (no DB I/O — the routing hot path must stay sync).
Returns `null` when a model is absent from the cache, excluding it from
cost-sensitive ranking. Models missing from the cache degrade gracefully: they
are still routable via `quality` and `fastest` goals.

## When you add a model/provider
Run a pricing sync (`POST /internal/sync-pricing`) after adding new models to
LiteLLM's registry. For a new provider, also add a cost formula branch in
`pricing.ts` and widen the `provider_keys` CHECK constraint (migration).
