# AI Failure Intelligence — Failure Clustering

Companion to [Analytics](07-analytics.md), [Rate-Limit Intelligence](13-rate-limiting.md),
[Guardrails](15-guardrails.md), [Hallucination Detection](22-hallucination.md), and
[AI Cost Insights](25-cost-insights.md). The analytics dashboard shows failures as
raw counts and status codes; Failure Intelligence turns the same signals into a small
set of named, **actionable clusters** — "Rate Limit Errors (12) · openai · gpt-4o ·
Root cause: provider TPM limit hit · Suggested fix: raise TPM tier". It answers
"what's actually failing and what do I do about it?" without reading individual rows.

**100% deterministic — no LLM.** SQL aggregates the raw signals; a pure rule engine
maps them to clusters and computes severity/trend. Identical input → identical output,
fully unit-tested. No writes anywhere, no impact on the request path.

## Mental model

On demand (no cron, no snapshot table — mirrors [Cost Insights](25-cost-insights.md)).
When the Request Analytics page loads for a range (24h/7d/30d/90d), the backend
aggregates that window **and** the immediately preceding equal-length window in one
SQL call, then the rule engine emits a ranked, capped list of clusters. The panel
reacts to the shared analytics range + filter toolbar.

## The three failure surfaces

1. **`request_logs` errors** (`status='error'`) — grouped by a normalized *signal*
   derived from `error_type`, with a 401/403 split into `auth`. See the
   `error_type` vocabulary in [13-rate-limiting.md](13-rate-limiting.md) (incl. the
   new `token_limit`).
2. **`guardrail_violations`** with `action in ('block','cap')` — grouped by
   `guardrail_type` (prompt_injection, content_moderation, pii, keyword_blocking,
   max_input_tokens). Windowed on `created_at` (no `started_at` on this table).
3. **High-risk hallucinations** — `request_logs.hallucination_risk = 'high'`. These
   are `status='ok'` rows (a trustworthiness concern, not a hard failure), surfaced
   as their own cluster.

## The aggregation (SQL function `failure_scan`, migration `043`)

`failure_scan(p_org_id, p_from, p_to, p_provider, p_model, p_env, p_feature)` returns
one jsonb blob (STABLE, read-only), aggregating over `(clerk_org_id, started_at)`:

- **`totals`** — `failures_cur` / `failures_prev` across all three surfaces (for the
  engine's share-of-failures math).
- **`by_signal` / `by_guardrail`** — per-key `{ count_cur, count_prev, top_provider,
  top_model, models_affected }`, full-outer-joined so a key present in only one window
  still appears. `top_provider/top_model` use `mode()` (most frequent).
- **`hallucination`** — the single high-risk bucket with the same shape.
- Optional filters mirror the analytics toolbar (equality for provider/model, jsonb
  `@>` containment for env/feature). `guardrail_violations` carry no metadata, so the
  service omits guardrail clusters when an env/feature filter is active.

## The rule engine (`src/services/failure-intelligence.rules.ts`)

Pure, I/O-free `buildFailureClusters(scan, range, includeGuardrails)` → ranked
`FailureCluster[]`. **All cluster metadata lives in ONE central catalog**
(`CLUSTER_CATALOG`) keyed by cluster id; `SIGNAL_TO_CLUSTER` / `GUARDRAIL_TO_CLUSTER`
map raw signals → catalog ids (several signals may merge into one cluster, e.g.
`invalid_request` + non-auth `upstream_client_error` → "Invalid Requests"). The build
loop is fully generic — **adding a cluster is: add a catalog entry + map its signal,
with no engine-logic change.**

Each cluster carries: `count`, `delta_pct` + `trend` (up/down/flat vs the previous
window), `root_cause`, `suggested_fix`, `top_provider`/`top_model`/`models_affected`,
`share_pct`, and a computed `severity`:

- Base severity from the catalog.
- `auth` / `quota` / `configuration` are **inherently critical**.
- Any cluster that **dominates** the mix (`share ≥ 40%` and `count ≥ 25`) → critical.
- An `info` cluster with a **spike** (`delta ≥ 100%` and `count ≥ 5`) → warning.

Ranked by severity then count (stable id tiebreak), capped at 12. Only clusters with
current-window activity are surfaced.

## The service (`src/services/failure-intelligence.service.ts`)

`getFailureClusters(orgId, range, filters, signal)` computes the window from the
range, calls `failure_scan` via `supabase.rpc`, coerces the jsonb, and returns
`buildFailureClusters(...)` — passing `includeGuardrails=false` when an env/feature
filter is active. Read conventions mirror the insights service.

## API + dashboard (frontend)

- `GET /failures` (backend, `requireOrg`, **all org members**) → `{ data: FailureCluster[] }`.
  Query params: `range` (default `7d`), `provider`, `model`, `env`, `feature`.
  `orgId` always from the verified session.
- The frontend BFF `app/api/failures/route.ts` proxies it via `backend.get`
  (`Cache-Control: private, max-age=300`); the `FailureIntelligencePanel`
  (`app/dashboard/failure-intelligence-panel.tsx`) fetches it with TanStack Query
  keyed on `["failures", range, filters]`, rendered as a new `AnalyticsSection` in the
  Request Analytics view, under Reliability.

## Environment

None — on-demand, deterministic. No feature flag, no cron, no new secrets.

## Edge cases

- **No failures / low volume** → empty list → friendly empty state.
- **No previous-window count** → `delta_pct` null, `trend` flat (no divide-by-zero).
- **`token_limit` has no historical rows** (no backfill) → old context-length 400s
  stay under "Invalid Requests (4xx)" until new data flows.
- **Failover produces multiple error rows per logical request** → counts are
  attempt-level, consistent with the analytics `errors[]` list.
- **Filtered (env/feature) view** → guardrail-sourced clusters are omitted (that table
  carries no metadata), matching how Cost Insights omits anomalies under filters.
- **Unknown/new `error_type`** → folds into an "Other Failures" cluster (nothing
  dropped).

## Roadmap (not built)

JSON-parsing and tool-call failures happen client-side *after* a 200 response, so the
gateway has no deterministic signal for them today. When added, each is just a new
`CLUSTER_CATALOG` entry + a payload-derived signal (opt-in `request_log_payloads`
inspection) — no engine change.
