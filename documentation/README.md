# Backend Notes — Index

Developer-focused notes for the **AI Gateway backend**: an OpenAI-compatible,
multi-tenant gateway that accepts OpenAI-shaped requests, routes them to a
provider (OpenAI / Anthropic) using the org's stored key, and logs token usage +
cost. Read these instead of the whole codebase to get productive fast.

## Start here
- [01 — Architecture & Request Lifecycle](01-architecture.md) — the 10-step
  flow, tech stack, folder map. **Read this first.**

## Domain notes
| # | Domain | What it covers |
|---|--------|----------------|
| 02 | [Auth](02-auth.md) | Clerk sessions + `ag_live_` gateway keys, `req.gateway` |
| 03 | [Gateway / Proxy Routes](03-gateway.md) | `/openai/v1/chat/completions`, `/responses`, `/models` |
| 04 | [Providers & Adapters](04-providers.md) | registry, OpenAI passthrough, Anthropic translation, streaming |
| 05 | [Reliability](05-reliability.md) | retries, fallback, timeouts, background tasks, shutdown |
| 06 | [Request Logs](06-request-logs.md) | `request_logs` + `request_log_payloads`, what's logged where |
| 07 | [Analytics](07-analytics.md) | the `analytics_overview` SQL RPC (the dashboard engine) |
| 08 | [Billing / Pricing](08-billing.md) | `pricing.ts`, cost formulas, cache discounts |
| 09 | [Gateway API Keys](09-api-keys.md) | `ag_live_` key lifecycle, hashing, `last_used_at` |
| 10 | [Provider Keys (BYOK)](10-provider-keys.md) | AES-256-GCM encryption, key storage |
| 11 | [Organizations & Users](11-organizations.md) | multi-tenancy, org settings, Clerk mirroring |
| 12 | [Database](12-database.md) | schema, migrations, indexes, conventions |
| 13 | [Rate-Limit Intelligence](13-rate-limiting.md) | header normalization, error classification |
| 14 | [Intelligent Routing](14-routing.md) | `model: "auto"`, feature routing policies, model catalog |
| 15 | [Guardrails](15-guardrails.md) | org safety/privacy controls: PII, injection, keywords, max input tokens |
| 16 | [Cost Governance](16-cost-governance.md) | org monthly budgets: enforcement policies, spend tracking, threshold alerts |
| 17 | [Cost Forecast](17-cost-forecast.md) | daily spend prediction: run-rate + trend, snapshots, projected-overage alerts |
| 18 | [Structured Logging](18-logging.md) | the `logger`, step taxonomy, log levels, env-aware format, `x-gateway-request-id` |
| 19 | [Automated Testing](19-testing.md) | Vitest harness, test env injection, conventions, what's covered vs deferred |
| 20 | [Cost Anomaly Detection](20-cost-anomaly.md) | daily spend-spike detection: baseline vs day, guards, `cost_anomalies`, anomaly alerts |
| 21 | [What-If Cost Calculator](21-whatif-calculator.md) | offline cost simulation: re-price a feature's logged traffic against another model, `whatif_*` RPCs |
| 22 | [Hallucination Detection](22-hallucination.md) | async LLM-as-a-Judge: confidence/risk/explanation on `request_logs`, org config + sampling, platform key |
| 23 | [Response Score](23-response-score.md) | per-response 0–100 quality score on `request_logs`: reliability + latency + trustworthiness, base on insert, enriched by the hallucination job |
| 24 | [Organization AI Quality Score](24-org-quality-score.md) | org-scoped 0–100 rollup of Response Score, the dashboard's primary AI-quality KPI: `org_quality_scores`, daily sweep, Today/7d/30d trend, drilldowns by model/provider/feature |
| 25 | [AI Cost Insights](25-cost-insights.md) | deterministic, on-demand plain-language callouts from usage/cost data: `insights_scan` RPC + rule engine, per-dimension deltas, trends/comparisons/top-spender/anomaly/optimization |
| 26 | [AI Failure Intelligence](26-failure-intelligence.md) | deterministic, on-demand failure clustering from `request_logs` + `guardrail_violations`: `failure_scan` RPC + rule engine, per-cluster count/root-cause/fix/severity/trend |
| 27 | [Prompt Analytics](27-prompt-analytics.md) | deterministic, on-demand per-prompt performance from `request_logs` grouped by `metadata.prompt_name`: `prompt_analytics_scan` RPC + rule engine, usage/cost/latency/quality/failure/hallucination + leaderboards + version drilldown |

## The one-paragraph mental model
A client calls `POST /openai/v1/chat/completions` with an OpenAI body and an
`ag_live_…` bearer token. Auth resolves the **org** (the tenant boundary). The
**registry** picks a provider adapter from the model name. The org's **encrypted
provider key** is decrypted and the adapter **translates** the request to the
provider's native shape. A **reliability layer** (retry + fallback + timeouts)
makes the upstream call. The response is streamed/forwarded back, and a
**fire-and-forget log write** records tokens, cost, latency, and error
classification to `request_logs`. A SQL **analytics RPC** aggregates those rows
for the dashboard. `orgId` always comes from auth, never the client.

> Conventions: `orgId` is the multi-tenant boundary on every query. Never log or
> return decrypted provider keys / raw gateway keys. Migrations are append-only.
