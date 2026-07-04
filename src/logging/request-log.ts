import { supabase } from "../config/supabase";
import { calculateCostUsd } from "../lib/pricing";
import { runBackgroundTask } from "../lib/background-tasks";
import { createLogger } from "../lib/logger";
import type { ErrorType, RateLimitSnapshot } from "../lib/rate-limit";
import type { RetryEvent } from "../lib/fetch-retry";
import { computeResponseScore } from "../scoring/response-score";

const log = createLogger();

export interface RequestLogEntry {
  orgId: string;
  userId: string | null;
  // Gateway-issued request id (`req_<uuid>`) for this request. Threaded through
  // the structured logs and returned to the caller as x-gateway-request-id;
  // stored so a log line and its DB row share one id. Absent for callers/paths
  // that don't mint one.
  requestId?: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  // Subset of inputTokens served from prompt cache (billed at discount).
  cachedInputTokens?: number;
  // Subset of outputTokens spent on hidden reasoning (o-series, GPT-5 reasoning).
  reasoningTokens?: number;
  // Anthropic cache-WRITE tokens by TTL (billed at a premium over input — see
  // pricing.ts). Stored as their sum in cache_creation_input_tokens. 0 for OpenAI.
  cacheCreation5mInputTokens?: number;
  cacheCreation1hInputTokens?: number;
  // Upstream x-request-id (OpenAI tells customers to cite this in support
  // tickets). Absent for early failures (timeout, abort, network error).
  providerRequestId?: string;
  // Caller-supplied tags (`metadata` field on the request body). Stored as
  // JSONB for cost-attribution / tracing queries. Validated and size-capped
  // by the route before reaching here.
  metadata?: Record<string, string>;
  // When the gateway began handling the request (route `t0`, ms epoch),
  // stored as started_at. Paired with latencyMs (AI/upstream time) this is
  // the full timing the system keeps — there is no gateway-completion column.
  startedAtMs: number;
  // AI/upstream processing time in ms (measured from just before the provider
  // fetch), NOT total gateway time. Stored as latency_ms.
  latencyMs: number;
  status: "ok" | "error";
  errorMessage?: string;
  // Upstream HTTP status of the terminal attempt (e.g. 200, 429, 503). Stored
  // as provider_status_code. Null/absent when there was no HTTP response
  // (timeout, client disconnect, network error, pre-upstream preflight).
  providerStatusCode?: number | null;
  // Normalized failure classification for analytics (rate_limit, timeout, …),
  // stored as error_type. Absent/null on success.
  errorType?: ErrorType | null;
  // Normalized rate-limit header snapshot captured from the upstream response,
  // stored as rate_limit (jsonb). Null/absent when the provider sent no
  // recognized rate-limit headers (or there was no HTTP response).
  rateLimit?: RateLimitSnapshot | null;
  // Full request/response bodies, written to request_log_payloads only when the
  // org has opted in (the route gates this). Undefined → no payload row written.
  requestBody?: unknown;
  responseBody?: unknown;
  // Pre-computed cost from the route, set whenever cost_usd was injected into
  // the API response. When present, logRequest uses this value directly instead
  // of recalculating — guaranteeing the DB row matches what the caller received.
  // Undefined on error paths and intermediate failover rows (those never carry
  // cost in the response either), where logRequest falls back to its own calc.
  costUsd?: number | null;
  // Number of HTTP-level retries that fired inside fetchWithRetry before the
  // terminal outcome. 0 (or absent) when the first attempt succeeded or failed
  // without retrying. Present on both intermediate failover rows and the
  // terminal row so per-provider retry behaviour is visible in analytics.
  retryCount?: number;
  // Structured per-retry detail. Null/absent when retryCount is 0.
  retryEvents?: RetryEvent[];
  // Intelligent-routing decision (`model: "auto"`). requestedModel is what the
  // caller asked for ("auto" when routing ran, else the concrete model); the
  // resolved provider/model are the existing provider/model fields. routingGoal
  // is the applied policy goal (or "input_token" / "budget_fallback"). Absent on
  // non-auto requests (routing didn't run).
  requestedModel?: string;
  routingGoal?: string;
  routingReason?: string;
  // Cost Governance metadata. Present only for orgs with budgets enabled.
  // budgetUsagePercent is recorded spend / limit at the time of the budget check
  // (before this request's cost). budgetAction is what the gateway did:
  // none | alert_sent | fallback_applied | request_blocked.
  budgetLimitUsd?: number | null;
  budgetUsagePercent?: number | null;
  budgetPolicy?: string;
  budgetAction?: string;
  // When true, compute and store a base Response Score (reliability + latency)
  // for this row from status/latencyMs/retryCount. Set only by the chat route's
  // terminal success sites for a delivered response — omitted for intermediate
  // failover, error, preflight, and budget-block rows (they stay unscored/NULL).
  // Trustworthiness is folded in later by the async hallucination job. See
  // src/scoring/response-score.ts.
  scoreResponse?: boolean;
}

export async function logRequest(entry: RequestLogEntry): Promise<void> {
  // Cost requires token counts. Compute it for successful requests, and also
  // for errored requests that still consumed billable tokens — e.g. a mid-stream
  // upstream error or client disconnect *after* usage was captured. The provider
  // bills us for those tokens, so the log row should carry the cost too. Pure
  // failures (validation, missing key, upstream 4xx/5xx, disconnect before any
  // usage arrived) have 0 tokens and stay null.
  // Use the route's pre-computed value when available — this guarantees the DB
  // row stores exactly what the caller received. Fall back to recalculating only
  // for paths that don't inject cost into the response (error rows, intermediate
  // failover rows, mid-stream disconnects).
  const hasBillableUsage = entry.inputTokens > 0 || entry.outputTokens > 0;
  const costUsd =
    entry.costUsd !== undefined
      ? entry.costUsd
      : entry.status === "ok" || hasBillableUsage
      ? await calculateCostUsd({
          provider: entry.provider,
          model: entry.model,
          inputTokens: entry.inputTokens,
          outputTokens: entry.outputTokens,
          cachedInputTokens: entry.cachedInputTokens,
          cacheCreation5mInputTokens: entry.cacheCreation5mInputTokens,
          cacheCreation1hInputTokens: entry.cacheCreation1hInputTokens,
        })
      : null;

  // Base Response Score (reliability + latency), written on the same insert so it
  // never races the row's creation. Only for rows the route flagged as a delivered
  // response; the async hallucination job re-writes it with trustworthiness folded
  // in for sampled requests. Best-effort like everything else here.
  const scoreCols =
    entry.scoreResponse === true
      ? (() => {
          const { score, breakdown } = computeResponseScore({
            status: entry.status,
            latencyMs: entry.latencyMs,
            retryCount: entry.retryCount ?? 0,
          });
          return {
            response_score: score,
            response_score_breakdown: breakdown,
            response_scored_at: new Date().toISOString(),
          };
        })()
      : {};

  const { data, error } = await supabase
    .from("request_logs")
    .insert({
      clerk_org_id: entry.orgId,
      clerk_user_id: entry.userId,
      gateway_request_id: entry.requestId ?? null,
      provider: entry.provider,
      model: entry.model,
      input_tokens: entry.inputTokens,
      output_tokens: entry.outputTokens,
      total_tokens: entry.totalTokens,
      cached_input_tokens: entry.cachedInputTokens ?? 0,
      reasoning_tokens: entry.reasoningTokens ?? 0,
      cache_creation_input_tokens:
        (entry.cacheCreation5mInputTokens ?? 0) +
        (entry.cacheCreation1hInputTokens ?? 0),
      provider_request_id: entry.providerRequestId ?? null,
      metadata: entry.metadata ?? null,
      cost_usd: costUsd,
      started_at: new Date(entry.startedAtMs).toISOString(),
      latency_ms: entry.latencyMs,
      status: entry.status,
      error_message: entry.errorMessage ?? null,
      provider_status_code: entry.providerStatusCode ?? null,
      error_type: entry.errorType ?? null,
      rate_limit: entry.rateLimit ?? null,
      retry_count: entry.retryCount ?? 0,
      retry_events: entry.retryEvents?.length ? entry.retryEvents : null,
      requested_model: entry.requestedModel ?? null,
      routing_goal: entry.routingGoal ?? null,
      routing_reason: entry.routingReason ?? null,
      budget_limit_usd: entry.budgetLimitUsd ?? null,
      budget_usage_percent: entry.budgetUsagePercent ?? null,
      budget_policy: entry.budgetPolicy ?? null,
      budget_action: entry.budgetAction ?? null,
      ...scoreCols,
    })
    .select("id")
    .single();

  if (error) {
    // Never fail the user's request because logging broke. Surface in server logs.
    log.error("log", "Failed to write request_log", {
      org: entry.orgId,
      req: entry.requestId,
      error: error.message,
    });
    return;
  }

  // Payload capture is opt-in (the route only sets these when the org enabled
  // it). Write the bodies to the 1:1 payloads table. Best-effort like above —
  // a payload write failure must never surface to the user.
  if (entry.requestBody !== undefined || entry.responseBody !== undefined) {
    const { error: payloadError } = await supabase
      .from("request_log_payloads")
      .insert({
        request_log_id: data.id,
        request_body: entry.requestBody ?? null,
        response_body: entry.responseBody ?? null,
      });
    if (payloadError) {
      log.error("log", "Failed to write request_log_payloads", {
        org: entry.orgId,
        req: entry.requestId,
        error: payloadError.message,
      });
    }
  }
}

/**
 * Fire-and-forget variant for the request hot path. Schedules the log write
 * without awaiting it, so the request handler returns the moment the client
 * response has been flushed instead of holding the async context (and a pooled
 * DB connection) open for the duration of the insert. logRequest already
 * swallows expected DB errors; the .catch here guards against any *unexpected*
 * throw becoming an unhandledRejection (which crashes the process on Node ≥15).
 *
 * Safe only in this long-lived `app.listen` server, where the background write
 * runs to completion after the handler returns. A serverless/edge runtime could
 * freeze or recycle the process before the write lands — do NOT use it there
 * without an explicit flush hook.
 *
 * Routed through `runBackgroundTask`, which (a) caps how many of these run
 * concurrently so a degraded DB can't let detached writes grow the heap without
 * bound, and (b) tracks them so the shutdown handler in index.ts can drain the
 * in-flight tail before exit. A row is still best-effort: it may be dropped
 * under extreme DB backpressure or if the drain window elapses on shutdown —
 * never on the user's critical path.
 */
export function logRequestInBackground(entry: RequestLogEntry): void {
  runBackgroundTask(
    () => logRequest(entry),
    (err) =>
      log.error("log", "Unexpected error in background logRequest", {
        org: entry.orgId,
        req: entry.requestId,
        error: err instanceof Error ? err.message : String(err),
      }),
  );
}
