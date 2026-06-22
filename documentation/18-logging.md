# 18 — Structured Logging

Goal: **reconstruct the entire journey of any request from logs alone** — which
step ran, which feature executed, what the system decided, every retry/fallback,
where it failed, and how it ended — all correlated by `org` + a gateway request
id. This complements the `request_logs` DB rows (one row per request) with a
live, greppable step-by-step trace.

## The logger — `src/lib/logger.ts`

A tiny wrapper over `console` (no dependency). Two factories:

```ts
import { createRequestLogger, createLogger } from "../lib/logger";

// Per-request (hot path): org + req bound, rendered as leading brackets / keys.
const log = createRequestLogger({ org: orgId, req: requestId });
log.info("routing", "Selected route", { provider, model, goal });

// Context-free (background jobs, startup, services).
const log = createLogger();
log.error("forecast", "Sweep failed", { error });
```

`StepLogger` methods: `info` / `warn` / `error` `(step, msg, fields?)`, plus
`child(extra)` to bind more context (the route calls `log.child({ provider,
model })` once routing resolves them, so every later line carries them).

`fields` is `Record<string, string|number|boolean|null|undefined>` — **scalars
only**, no objects/arrays. Extract a message or a count instead
(`{ error: err.message }`, `{ issues: parsed.error.issues.length }`).

### Guarantees (baked in)
- **Never throws.** The emit path is wrapped + swallowed — logging can never
  break a request (mirrors the best-effort request-logging rule).
- **Secret-safe.** Callers pass identifiers/metrics only. A redaction guard also
  drops any field whose name looks like a secret (`key`, `token`,
  `authorization`, `secret`, …). Never pass decrypted provider keys, raw
  `ag_live_` keys, message content, or matched PII values. `keyPreview`-style
  display strings are fine.
- `null` / `undefined` fields are omitted from output.

### Env-aware format (one renderer chosen at startup from `NODE_ENV`)
- **dev** — human-readable bracketed line:
  ```
  [org:org_123][req:req_456][routing] INFO Selected route — provider=openai model=gpt-5 goal=balanced
  ```
- **prod** — one JSON object per line (indexable by Datadog/CloudWatch/Loki):
  ```
  {"level":"info","org":"org_123","req":"req_456","step":"routing","msg":"Selected route","provider":"openai","model":"gpt-5","goal":"balanced"}
  ```
  No timestamp — the platform/log shipper stamps it.

## Request id + `x-gateway-request-id`

The route mints `requestId = \`req_${randomUUID()}\`` at entry
(`openai-proxy.route.ts`) and uses it three ways:
1. returned to the caller as the **`x-gateway-request-id`** response header (set
   before any write, so it lands on streaming responses too),
2. bound into every structured log line for the request,
3. stored on the **`request_logs.gateway_request_id`** column (migration
   `028_requestLogsGatewayRequestId.sql`) and on `guardrail_violations.request_id`.

So one `req_…` ties a log line, the customer-visible header, and the DB rows
together. `grep req_<id>` over stdout reproduces the whole journey.

## Step taxonomy (the `[step]` tags)

A fixed vocabulary so logs stay greppable.

| Tag | Stage / feature |
|-----|------|
| `auth` | gateway-key / Clerk session **rejections** (`gateway-auth.ts`) |
| `request` | request entry + the single terminal completion/failure line |
| `guardrail` | safety / usage / output checks, masks, and blocks |
| `budget` | budget evaluation + enforcement decision |
| `routing` | intelligent (`auto`) routing decision |
| `cost-routing` | cost-aware model swap |
| `provider` | adapter / preflight failures (unknown model, missing key) |
| `upstream` | the provider HTTP call: start + result |
| `retry` | HTTP-level retries within one provider |
| `fallback` | switching/skipping provider targets |
| `rate-limit` | provider throttling (429 / retry-after + limit/remaining snapshot) |
| `stream` | streaming lifecycle (start, truncation, mid-stream error, disconnect) |
| `cost` | computed cost + token breakdown |
| `log` | persistence-write **errors** only (request_logs, payloads, gateway-key `last_used_at`) |
| `circuit-breaker` | breaker open/probe/recover |
| `pricing` / `pricing-sync` | pricing cache load + LiteLLM sync |
| `forecast` | daily cost-forecast sweep |
| `email` | budget-alert email dispatch |
| `org` | org-settings / admin lookups |
| `api-key` / `provider-key` | BYOK / gateway-key **mutations** only (save, create, revoke, delete) |
| `startup` / `shutdown` / `background` | process lifecycle + background-task infra |

## What's logged, when, at what level

Levels: **INFO** = normal progress + decisions; **WARN** = recoverable/degraded
(retry, fallback, guardrail block, over-budget, truncation, client disconnect);
**ERROR** = request failed or a write/job errored.

A normal successful request emits, in order:
```
[request] INFO Request received            (includes authType)
[routing] INFO Selected route             (only for model:"auto")
[upstream] INFO Calling provider
[upstream] INFO Provider responded
[cost] INFO Calculated cost
[request] INFO Request completed
```
Guardrail/budget lines appear only on enforcement outcomes (block, mask, violations,
over-budget block/fallback) — not on every pass-through when enabled. Under-budget
spend is recorded on the `request_logs` row (`budget_*` columns).
Auth failures emit `[auth] WARN` in `gateway-auth.ts` before any route handler runs.
Failure/branch lines slot in where they occur: `[guardrail] WARN Violations detected …`
or `Blocked …`, `[budget] WARN Over budget …`, `[cost-routing] INFO` (only when a
search/swap runs), `[retry] WARN Retrying after 429`, `[rate-limit] WARN Provider rate-limited`
(carrying `classification` + `retryAfterSeconds` + `requestsRemaining`/`tokensRemaining`),
`[fallback] WARN Switching provider …`, `[upstream] WARN Global timeout reached`,
`[stream] ERROR Upstream error mid-stream`, and a terminal `[request] ERROR
Request failed` carrying `http` + `errorType` + `totalMs`.

Every terminal path emits exactly one `[request]` completion/failure line, so a
request always has a clear end with its HTTP status and total gateway time.

## Coverage — every documented domain emits logs

| Doc | Domain | Where it's logged |
|-----|--------|-------------------|
| 01 | Architecture / request lifecycle | the ordered `[request]` … `[request]` trace below |
| 02 | Auth | `gateway-auth.ts` rejections; successful `authType` on `[request] Request received` |
| 03 | Gateway routes | **all three** data-plane routes: `/chat/completions`, `/responses` (+ retrieve/cancel/delete sub-resources), `/models` |
| 04 | Providers / adapters | `[provider]` preflight + `[upstream]` start/result in the proxy + `fallback.ts` |
| 05 | Reliability | `[retry]` / `[fallback]` / `[circuit-breaker]` / `[rate-limit]` (fallback.ts) + `[upstream] Global timeout reached` (route) + terminal `[request] errorType=timeout`, `background` (background-tasks.ts), `shutdown` (index.ts) |
| 06 | Request logs | `[log]` persistence errors; `gateway_request_id` on every row |
| 07 | Analytics | read-only SQL RPC — no backend write path to log |
| 08 | Billing / pricing | `[pricing]` cache + `[pricing-sync]` (service + route) |
| 09 | Gateway API keys | `[auth]` lookup failures (service) + `[api-key]` create/revoke (route) |
| 10 | Provider keys | `[provider-key]` save/delete (route) |
| 11 | Orgs / settings | `[org]` settings/admin lookups |
| 13 | Rate limiting | dedicated `[rate-limit]` line on every 429 / retry-after (classification + limit/remaining/retryAfter), plus `[retry]` on 429 backoff and status on `[upstream]` |
| 14 | Intelligent routing | full `[routing]` decision trace on `model:"auto"` (engine + cost-aware) + `[routing]` rule save/delete (route) |
| 15 | Guardrails | `[guardrail]` safety/usage/output on gateway routes + config update (dashboard route); violation DB write errors |
| 16 | Cost governance | `[budget]` evaluate/enforce + spend/alert services on gateway path + config update (dashboard route) |
| 17 | Cost forecast | `[forecast]` cron + sweep service |

The `/models` route and the `/responses` sub-resources (retrieve/cancel/delete)
intentionally write no `request_logs` row (control-plane reads / no billable
tokens), so their structured logs are the sole trace — each still carries
`x-gateway-request-id`.

## Auto / intelligent routing — detailed trace

When `model: "auto"`, the routing engine (`src/routing/engine.ts`) and cost-aware
selector (`src/routing/cost-aware.ts`) log every internal step, so you can see
*why* a model was chosen, not just *which*:

```
[routing] INFO Auto routing — candidate set built — candidates=12 source=configured configuredProviders=openai,anthropic
[routing] INFO Evaluating org routing rules — rules=3 task=summarization promptTokens=null
[routing] INFO Routing rule condition matched — priority=10 condition=task eq summarization
[routing] INFO Resolved by org rule — provider=anthropic model=claude-sonnet-4-5 reason=matched rule #10: ...
```
…or, when no rule matches:
```
[routing] INFO No rule matched — applying goal — goal=balanced requestedGoal=null systemDefault=true
[routing] INFO Goal pick: balanced — provider=openai model=gpt-5-mini qualityScore=82 avgLatencyMs=600 systemDefault=true
```
Stale rules are surfaced (`Rule matched but skipped — model not in catalog` /
`— provider not configured`), as are unpriced fallbacks. Cost-aware routing then
traces its own search when the picked model is over the org's
`max_cost_per_request` limit:
```
[cost-routing] INFO Selected model over cost limit — searching cheaper candidates — model=gpt-5 estUsd=0.0142 limitUsd=0.0100
[cost-routing] INFO Capability-filtered candidates — remaining=7 needVision=false needTools=true inputTokens=900
[cost-routing] INFO In-budget candidates found — qualifying=4 limitUsd=0.0100
[cost-routing] INFO Best-value candidate selected — provider=openai model=gpt-5-mini estUsd=0.0061 qualityScore=78
```
The route then emits `[routing] Selected route` when `model:"auto"`. Cost-aware
routing logs in `cost-aware.ts` only when the picked model is over the limit
(search + swap); a model that already fits is silent. The engine/selector take an
optional `log` (defaulting to a context-free logger) so tests/other callers need none.

## Where it lives in code
- `src/lib/logger.ts` — the logger.
- `src/routes/openai-proxy.route.ts`, `openai-responses.route.ts`,
  `openai-models.route.ts` — the data-plane request journey: entry, all phases,
  response paths, catch, and the `x-gateway-request-id` header.
- `src/routes/{provider-keys,api-keys,routing-rules,guardrails,budgets,pricing-sync}.route.ts`
  — control-plane outcome logs (org-scoped, no req id). `/provider-keys`,
  `/api-keys`, and `/routing-rules` log **mutations only** (credential or rule
  create/save/delete/revoke); `/guardrails` and `/budgets` log **config updates
  only** (PUT). `/internal/sync-pricing` logs **auth rejections** in the route;
  sync progress in `pricing-sync.service.ts`. List reads and expected 4xx
  responses are omitted to avoid dashboard-poll noise.
- `src/lib/fallback.ts` — `upstream` / `retry` / `fallback` / `circuit-breaker`
  steps (the orchestrator receives the route's scoped `log`).
- `src/middleware/gateway-auth.ts` — `auth` rejections.
- `src/logging/request-log.ts` — `log` persistence errors; writes
  `gateway_request_id`.
- Background services/jobs (`pricing`, `pricing-sync`, `budget`, `cost-forecast`,
  `email`, `org-settings`, `routing-rules`, `circuit-breaker`, `background-tasks`,
  `index.ts`) use `createLogger()` with the matching step tag.

> `src/config/env.ts` keeps its raw `console.error` — it runs before the logger
> (which imports `env`) can safely exist.

## Conventions
- Pick a step tag from the table above; don't invent ad-hoc tags.
- Keep `fields` scalar; pass `{ error: err instanceof Error ? err.message : String(err) }`
  for caught errors and `{ error: error.message }` for Supabase error objects.
- Don't log success of the audit write or per-token detail beyond the `cost`
  line — keep the trace one line per meaningful step.
- Control-plane **list** endpoints and expected client **4xx** responses are
  usually omitted (HTTP access logs suffice); always log credential, routing rule,
  and guardrail config **mutations** (`[api-key]` / `[provider-key]` / `[routing]`
  save/delete on the dashboard routes; `[guardrail]` / `[budget]` PUT on
  `/guardrails` and `/budgets`).
