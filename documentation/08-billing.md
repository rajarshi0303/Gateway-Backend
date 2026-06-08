# 08 — Billing / Pricing

## Purpose
Turn normalized token counts into a USD cost (`request_logs.cost_usd`), the basis
for all cost analytics. There is **no invoicing/payment system** in this
backend — "billing" here means cost *calculation* per request.

## Key files
- [src/lib/pricing.ts](../src/lib/pricing.ts) — price tables + `calculateCostUsd`
- [src/logging/request-log.ts](../src/logging/request-log.ts) — calls it at log time

## How it works
`calculateCostUsd({ provider, model, inputTokens, outputTokens, cachedInputTokens })`:
1. Picks the provider's per-1K-token price table (`OPENAI_PRICES_PER_1K` or
   `ANTHROPIC_PRICES_PER_1K`). Unknown provider → `null`.
2. Looks up the model. **Unknown model → `null`** (cost stays NULL until the
   table is updated) and logs a one-shot warning per `provider:model`.
3. Applies the provider's cost formula and rounds to 6 dp (fits
   `numeric(12,6)`).

## Cost formula (both providers, same shape)
```
cached        = min(cachedInputTokens, inputTokens)   // clamp: cached ⊆ input
uncachedInput = inputTokens - cached
cost = uncachedInput/1000 * input_rate
     + cached/1000        * cached_rate
     + outputTokens/1000  * output_rate
```
- **`cachedInputTokens` is always a subset of `inputTokens`** by the
  `NormalizedUsage` contract — OpenAI reports it that way natively; the Anthropic
  adapter folds `cache_read_input_tokens` into `inputTokens` so the same rule
  holds (see [04-providers.md](04-providers.md)).
- Default cached rate when a model omits one: **50% of input (OpenAI)**, **10% of
  input (Anthropic)** — matching each vendor's published cache-read discount.
- **`reasoningTokens` is NOT a separate line** — it's already inside
  `outputTokens` and billed at the output rate.

## Price tables
Per-1K-token USD, `{ input, output, cached? }`. Covers OpenAI GPT-5/4.1/4o/legacy
+ o-series, and Anthropic Claude 4 / 3.7 / 3.5 / 3 families. Sources + last-verified
dates are documented at the top of `pricing.ts`. **Anthropic rates reflect
training-data values (2026-01) and should be re-verified before relying on
`cost_usd` for real billing.**

## Business rules / edge cases
- **Un-priced model ⇒ `cost_usd = NULL`**, not 0. Analytics coalesces NULL→0 when
  summing, but the row honestly records "not calculated."
- Legacy models without a `cached` rate and no prompt caching simply never
  accrue a cached component (cached tokens are 0).
- **Anthropic cache *creation* tokens are not tracked** → cache-warming requests
  undercount by the write premium (1.25× for 5m TTL, 2× for 1h). Accepted for v1.
- Cost is computed for errored rows **only if** they carried billable usage
  (mid-stream failure after tokens were counted); pure failures stay NULL.
- The warn-set prevents log spam — an unknown model logs once per process.

## When you add a model/provider
Add the price entry here (keep in sync with the vendor's published pricing), or
`cost_usd` silently becomes NULL for that model. For a new provider, also add a
cost formula branch and widen the `provider_keys` CHECK (migration).

## Dependencies
Consumes `NormalizedUsage` from the adapters; consumed by `request-log.ts`. No
external pricing API — the table is hand-maintained.
