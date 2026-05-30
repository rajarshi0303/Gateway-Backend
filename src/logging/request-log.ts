import { supabase } from "../config/supabase";
import { calculateCostUsd } from "../lib/pricing";

export interface RequestLogEntry {
  orgId: string;
  userId: string | null;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  // Subset of inputTokens served from prompt cache (billed at discount).
  cachedInputTokens?: number;
  // Subset of outputTokens spent on hidden reasoning (o-series, GPT-5 reasoning).
  reasoningTokens?: number;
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
  // Full request/response bodies, written to request_log_payloads only when the
  // org has opted in (the route gates this). Undefined → no payload row written.
  requestBody?: unknown;
  responseBody?: unknown;
}

export async function logRequest(entry: RequestLogEntry): Promise<void> {
  // Cost requires token counts. Compute it for successful requests, and also
  // for errored requests that still consumed billable tokens — e.g. a mid-stream
  // upstream error or client disconnect *after* usage was captured. The provider
  // bills us for those tokens, so the log row should carry the cost too. Pure
  // failures (validation, missing key, upstream 4xx/5xx, disconnect before any
  // usage arrived) have 0 tokens and stay null.
  const hasBillableUsage = entry.inputTokens > 0 || entry.outputTokens > 0;
  const costUsd =
    entry.status === "ok" || hasBillableUsage
      ? calculateCostUsd({
          provider: entry.provider,
          model: entry.model,
          inputTokens: entry.inputTokens,
          outputTokens: entry.outputTokens,
          cachedInputTokens: entry.cachedInputTokens,
        })
      : null;

  const { data, error } = await supabase
    .from("request_logs")
    .insert({
      clerk_org_id: entry.orgId,
      clerk_user_id: entry.userId,
      provider: entry.provider,
      model: entry.model,
      input_tokens: entry.inputTokens,
      output_tokens: entry.outputTokens,
      total_tokens: entry.totalTokens,
      cached_input_tokens: entry.cachedInputTokens ?? 0,
      reasoning_tokens: entry.reasoningTokens ?? 0,
      provider_request_id: entry.providerRequestId ?? null,
      metadata: entry.metadata ?? null,
      cost_usd: costUsd,
      started_at: new Date(entry.startedAtMs).toISOString(),
      latency_ms: entry.latencyMs,
      status: entry.status,
      error_message: entry.errorMessage ?? null,
    })
    .select("id")
    .single();

  if (error) {
    // Never fail the user's request because logging broke. Surface in server logs.
    console.error("Failed to write request_log:", error);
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
      console.error("Failed to write request_log_payloads:", payloadError);
    }
  }
}
