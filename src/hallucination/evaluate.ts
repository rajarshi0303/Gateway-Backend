import { supabase } from "../config/supabase";
import { createLogger } from "../lib/logger";
import { runBackgroundTask } from "../lib/background-tasks";
import { judgeHallucination } from "./judge";
import { computeResponseScore, type ResponseStatus } from "../scoring/response-score";

const log = createLogger();

export interface HallucinationEvalInput {
  // Gateway-issued request id — the key we UPDATE the request_logs row by.
  requestId: string;
  orgId: string;
  // Text of the user prompt (assembled from the request messages).
  prompt: string;
  // Assistant response text the client received.
  completion: string;
  // Reliability + latency signals for this response. When present, the verdict
  // UPDATE also re-writes response_score with trustworthiness folded in — using
  // the same pure scoring function as the terminal insert. Omitted → the row's
  // base Response Score (written on insert) is left untouched.
  scoreInput?: { status: ResponseStatus; latencyMs: number; retryCount: number };
}

// Run the judge and persist the verdict onto the request_logs row. Best-effort:
// never throws. The row is written by logRequestInBackground on the same
// terminal path; because the judge call (seconds) dwarfs that insert (tens of
// ms), the row exists by the time we UPDATE. If it doesn't (0 rows matched), we
// log and drop — detection is observability, never worth surfacing to anyone.
async function evaluate(input: HallucinationEvalInput): Promise<void> {
  const verdict = await judgeHallucination(input.prompt, input.completion);
  // Judge failed open (no key, error, timeout, unparseable) → store nothing (the
  // base Response Score written on insert stands untouched).
  if (!verdict) return;

  // Re-write the Response Score with trustworthiness folded in, in the SAME UPDATE
  // as the verdict. Same pure function as the insert-time base score, so this is
  // the enriched score for a sampled request. Omitted when the route didn't pass
  // reliability/latency signals.
  const scoreCols = input.scoreInput
    ? (() => {
        const { score, breakdown } = computeResponseScore({
          ...input.scoreInput!,
          hallucinationConfidence: verdict.confidence,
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
    .update({
      hallucination_confidence: verdict.confidence,
      hallucination_risk: verdict.risk,
      hallucination_explanation: verdict.explanation,
      hallucination_evaluated_at: new Date().toISOString(),
      ...scoreCols,
    })
    .eq("gateway_request_id", input.requestId)
    .eq("clerk_org_id", input.orgId)
    .select("id");

  if (error) {
    log.error("hallucination", "Failed to write hallucination verdict", {
      org: input.orgId,
      req: input.requestId,
      error: error.message,
    });
    return;
  }
  if (!data || data.length === 0) {
    log.warn("hallucination", "No request_logs row to attach verdict to", {
      org: input.orgId,
      req: input.requestId,
    });
    return;
  }

  log.info("hallucination", "Recorded hallucination verdict", {
    org: input.orgId,
    req: input.requestId,
    confidence: verdict.confidence,
    risk: verdict.risk,
  });
}

/**
 * Fire-and-forget: run the hallucination judge off the request hot path.
 * Mirrors logGuardrailViolationsInBackground / logRequestInBackground — routed
 * through runBackgroundTask (concurrency-capped, drained on shutdown) so it can
 * never delay or fail the user's request.
 */
export function evaluateHallucinationInBackground(input: HallucinationEvalInput): void {
  runBackgroundTask(
    () => evaluate(input),
    (err) =>
      log.error("hallucination", "Unexpected error in background hallucination eval", {
        org: input.orgId,
        req: input.requestId,
        error: err instanceof Error ? err.message : String(err),
      }),
  );
}

// Assemble a plain-text prompt from the request `messages` for the judge. The
// body's `messages` is typed `unknown` (validated upstream), so parse
// defensively: keep {role, content} entries, and support both string content
// and OpenAI's array-of-parts multimodal content (text parts only). Returns ""
// when nothing usable is present.
export function extractMessagesText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  const lines: string[] = [];
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    const role = (m as { role?: unknown }).role;
    const content = (m as { content?: unknown }).content;
    const roleLabel = typeof role === "string" ? role : "user";

    let text = "";
    if (typeof content === "string") {
      text = content;
    } else if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const part of content) {
        if (part && typeof part === "object") {
          const t = (part as { text?: unknown }).text;
          if (typeof t === "string") parts.push(t);
        }
      }
      text = parts.join(" ");
    }
    if (text.trim().length > 0) lines.push(`${roleLabel}: ${text}`);
  }
  return lines.join("\n");
}

// Assemble the assistant text from a non-streaming OpenAI chat-completion
// response, concatenating each choice's message.content. Mirrors
// extractStreamedAssistantText for the non-streaming path. Returns "" when no
// text content is present (e.g. a tool-call-only response).
export function extractChatCompletionText(openaiJson: unknown): string {
  if (!openaiJson || typeof openaiJson !== "object") return "";
  const choices = (openaiJson as { choices?: unknown }).choices;
  if (!Array.isArray(choices)) return "";
  const parts: string[] = [];
  for (const choice of choices) {
    const content = (choice as { message?: { content?: unknown } })?.message?.content;
    if (typeof content === "string" && content.length > 0) parts.push(content);
  }
  return parts.join("");
}
