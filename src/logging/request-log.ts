import { supabase } from "../config/supabase";
import { calculateCostUsd } from "../lib/pricing";

export interface RequestLogEntry {
  orgId: string;
  userId: string | null;
  provider: string;
  model: string;
  feature: string | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  latencyMs: number;
  status: "ok" | "error";
  errorMessage?: string;
}

export async function logRequest(entry: RequestLogEntry): Promise<void> {
  const costUsd =
    entry.status === "ok"
      ? calculateCostUsd({
          provider: entry.provider,
          model: entry.model,
          inputTokens: entry.inputTokens,
          outputTokens: entry.outputTokens,
        })
      : null;

  const { error } = await supabase.from("request_logs").insert({
    clerk_org_id: entry.orgId,
    clerk_user_id: entry.userId,
    provider: entry.provider,
    model: entry.model,
    feature: entry.feature,
    input_tokens: entry.inputTokens,
    output_tokens: entry.outputTokens,
    total_tokens: entry.totalTokens,
    cost_usd: costUsd,
    latency_ms: entry.latencyMs,
    status: entry.status,
    error_message: entry.errorMessage ?? null,
  });

  if (error) {
    // Never fail the user's request because logging broke. Surface in server logs.
    console.error("Failed to write request_log:", error);
  }
}
