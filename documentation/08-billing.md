# 08 — Billing / Pricing

## Purpose
Turn normalized token counts into a USD cost (`request_logs.cost_usd`), the basis
for all cost analytics. There is **no invoicing/payment system** in this
backend — "billing" here means cost *calculation* per request.

## Key files
- [src/lib/pricing.ts](../src/lib/pricing.ts) — price tables + `calculateCostUsd`
- [src/logging/request-log.ts](../src/logging/request-log.ts) — calls it at log time
- [src/routes/openai-proxy.route.ts](../src/routes/openai-proxy.route.ts) — injects `cost_usd` into API responses

## How it works
`calculateCostUsd({ provider, model, inputTokens, outputTokens, cachedInputTokens, cacheCreation5mInputTokens, cacheCreation1hInputTokens })`:
1. Picks the provider's per-1K-token price table (`OPENAI_PRICES_PER_1K` or
   `ANTHROPIC_PRICES_PER_1K`). Unknown provider → `null`.
2. Looks up the model. **Unknown model → `null`** (cost stays NULL until the
   table is updated) and logs a one-shot warning per `provider:model`.
3. Applies the provider's cost formula and rounds to 6 dp (fits
   `numeric(12,6)`).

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
     + cacheCreation5mInputTokens/1000 * (input_rate * 1.25)   // 5-minute TTL
     + cacheCreation1hInputTokens/1000 * (input_rate * 2)      // 1-hour TTL
```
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

| Provider  | Cached rate         | Effect of ignoring |
|-----------|---------------------|--------------------|
| OpenAI    | 50% of input rate   | 2× overcharge on cached tokens |
| Anthropic | 10% of input rate   | 10× overcharge on cached tokens |

Anthropic's discount is far larger (90% off), so the error would be especially
significant for Claude requests with long cached system prompts.

**Concrete example** — 1 000 cached input tokens on `gpt-4o` ($0.0025/1K input):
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
- Default cached rate when a model omits one: **50% of input (OpenAI)**, **10% of
  input (Anthropic)** — matching each vendor's published cache-read discount.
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

## Price tables
Per-1K-token USD, `{ input, output, cached? }`. Covers OpenAI GPT-5.x/4.1/4o/legacy
+ o-series, and Anthropic Fable/Mythos 5 + Claude 4 / 3.7 / 3.5 / 3 families.
Sources + last-verified dates are documented at the top of `pricing.ts`
(Anthropic per-MTok rates verified 2026-06: Opus 4.5–4.8 = $5/$25, Sonnet 4.x =
$3/$15, Haiku 4.5 = $1/$5, Fable/Mythos 5 = $10/$50).

> ⚠️ **OpenAI long-context surcharge is not modeled.** `gpt-5.5`/`gpt-5.4` charge a
> higher input/output rate once total input exceeds OpenAI's long-context
> threshold (e.g. gpt-5.5 input rises $5→$10/MTok). The table encodes the
> standard (short-context) tier only, so very large `gpt-5.x` prompts can
> undercount. Add a tiered branch here if long-context traffic becomes material.

## Cost in API responses

`cost_usd` is returned to the caller on every successful request — no extra round-trip needed.

**Non-streaming:** the gateway calls `calculateCostUsd()` (pure CPU, ~1 µs) right after `adapter.parseResponse()`, then injects `cost_usd` into the `usage` object before `res.json()`. Net latency impact: < 0.1 ms.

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
- Legacy models without a `cached` rate and no prompt caching simply never
  accrue a cached component (cached tokens are 0).
- **Anthropic cache *creation* tokens are billed** at the write premium (1.25× for
  5m TTL, 2× for 1h), split by TTL from the `usage.cache_creation` breakdown, and
  stored summed in `request_logs.cache_creation_input_tokens`.
- Cost is computed for errored rows **only if** they carried billable usage
  (mid-stream failure after tokens were counted); pure failures stay NULL.
- The warn-set prevents log spam — an unknown model logs once per process.

## Model alias policy

OpenAI and Anthropic publish **date-versioned aliases** (e.g. `gpt-4o-2024-08-06`, `o4-mini-2025-04-16`) that map to the same pricing as the base model name. Add an explicit entry for each alias in `OPENAI_PRICES_PER_1K` / `ANTHROPIC_PRICES_PER_1K` — do not rely on the per-process warning to discover missing aliases in production. Omitting an alias causes `cost_usd = NULL` for all requests that specify that exact string.

## When you add a model/provider
Add the price entry here (keep in sync with the vendor's published pricing), or
`cost_usd` silently becomes NULL for that model. For a new provider, also add a
cost formula branch and widen the `provider_keys` CHECK (migration).

## Dependencies
Consumes `NormalizedUsage` from the adapters; consumed by `request-log.ts`. No
external pricing API — the table is hand-maintained.
