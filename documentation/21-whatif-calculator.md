# What-If Cost Calculator

An offline, read-only cost simulation for the Cost Governance dashboard. It
answers: *"if all `<feature>` traffic that ran on `<currentModel>` had instead
run on `<targetModel>`, how much would we have spent this period?"* — a headline
savings figure plus a small breakdown.

## Mental model

Pure reporting over historical `request_logs`. It touches **neither the request
path nor the schema** — no new columns, no writes, no hot-path cost. Cost per
request is **linear in token counts**, so we don't replay every row through the
pricer: we aggregate the slice's token *sums* once and price those sums a single
time. Summing per-row costs equals pricing the summed tokens.

The cost math is **not duplicated**. The counterfactual is computed by the same
[`calculateCostUsd`](../src/lib/pricing.ts) that billing uses, fed the aggregated
sums — so a What-If estimate can never drift from real billing.

## Flow

1. **Aggregate in Postgres** — `whatif_token_sums(p_org_id, p_feature, p_model,
   p_from, p_to)` (migration 035) sums `baseline_cost_usd` (actual billed) and the
   billed token buckets for the slice (`status = 'ok'`, `model = currentModel`,
   `metadata @> {"feature": …}`, `started_at` in a half-open UTC window). The
   `metadata @>` filter is served by `request_logs_metadata_idx` (migration 009).
2. **Resolve the target** — `getModelPricing(targetModel)`
   ([pricing.service.ts](../src/services/pricing.service.ts)) gives the provider
   and confirms the model is priced; an unpriced target short-circuits to a 422
   (`unpriced_target`) with no aggregation.
3. **Price the sums once** — `calculateCostUsd({ provider, model: targetModel,
   inputTokens, cachedInputTokens, outputTokens, cacheCreation5mInputTokens })`.
4. **Return** `{ baseline, counterfactual, savings, requestCount }` (money rounded
   to cents). `savings` is signed — a dearer target yields a negative value shown
   as "extra cost", never hidden.

Dropdowns are driven by `whatif_facets(p_org_id, p_from, p_to)`, which returns the
distinct `(feature, models[])` pairs actually present in the window — so the
current-model options reflect what really ran (the "slice by logged model" basis).

## Endpoints (`src/routes/whatif.route.ts`, mounted at `/whatif`, `requireOrg`)

- `GET /whatif/facets?range=` → `{ data: [{ feature, models }] }`.
- `GET /whatif?feature&currentModel&targetModel&range` → `{ data: { … } }`;
  `422` when the target model has no pricing; `400` on an invalid query.

`range` is one of `7d | 30d | 90d | this_month` (month-to-date). All windows are
computed in **UTC**, consistent with the analytics/forecast aggregations.

## Assumptions & limits (surfaced in the UI)

Token counts are reused **as-is** from the source model. Tokenizers, output
verbosity, cache-hit behavior and reasoning tokens differ across models, so this
is a **directional estimate**, not a quote. For reasoning-model sources
(o-series / GPT-5) it slightly *overstates* the target's cost — reasoning tokens
are billed at the output rate and won't recur on a non-reasoning target — so real
savings are **≥** what's shown (a conservative, safe direction).

## Reuse

- Cost: [`calculateCostUsd`](../src/lib/pricing.ts),
  [`getModelPricing`](../src/services/pricing.service.ts) — see [08-billing.md](08-billing.md).
- RPC shape/convention modeled on `cost_anomaly_scan` / `cost_forecast`
  (see [16-cost-governance.md](16-cost-governance.md), [17-cost-forecast.md](17-cost-forecast.md)).
