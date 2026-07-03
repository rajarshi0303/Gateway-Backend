import { env } from "../config/env";
import { createLogger } from "../lib/logger";
import { fetchWithRetry } from "../lib/fetch-retry";
import { OPENAI_BASE } from "../providers/openai.adapter";
import { verdictSchema, type HallucinationVerdict } from "./types";

// =========================================================================
// Hallucination judge — thin wrapper over OpenAI's chat/completions endpoint,
// run as an LLM-as-a-Judge over a completed (prompt, response) pair.
//
// Uses the PLATFORM env.OPENAI_API_KEY — never an org's provider key. Runs off
// the request hot path (in a background task), so its timeout is generous.
//
// FAILS OPEN: if the platform key is unset, the call errors/times out/returns a
// non-2xx, or the body can't be parsed into a valid verdict, this returns null
// (→ nothing is stored). Detection must never affect or block anything.
//
// PRIVACY: the prompt + response text are sent to OpenAI's chat endpoint (the
// same off-box trust boundary as the moderation guardrail) but are never logged
// here — only the resulting confidence/risk leaves this module.
// =========================================================================

const log = createLogger();

// Bound the text we send so a huge prompt/response can't blow up judge cost or
// latency. The head of each is the most informative for grounding.
const MAX_PROMPT_CHARS = 12_000;
const MAX_COMPLETION_CHARS = 12_000;

const SYSTEM_PROMPT =
  "You are a hallucination detector for an AI gateway. You are given the USER " +
  "PROMPT sent to an AI model and the ASSISTANT RESPONSE it produced. Judge how " +
  "factually grounded and trustworthy the response is — i.e. whether it is free " +
  "of fabricated, unsupported, or self-contradictory claims and actually answers " +
  "the prompt. Reply with ONLY a JSON object of the form " +
  '{"confidence": <integer 0-100>, "risk": "low"|"medium"|"high", "explanation": <short string>}. ' +
  "confidence is how trustworthy/grounded the response is (100 = fully grounded " +
  "and well-supported, 0 = almost certainly hallucinated). risk is the INVERSE " +
  "of confidence (high confidence → low risk). explanation is one or two short " +
  "sentences naming the main concern (or confirming it looks well-grounded).";

// OpenAI chat-completion response (only the field we read).
interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: unknown } }>;
}

/**
 * Run the judge over a (prompt, completion) pair. Returns a validated verdict,
 * or null on any failure (fail-open). Never throws.
 */
export async function judgeHallucination(
  prompt: string,
  completion: string,
): Promise<HallucinationVerdict | null> {
  if (!env.OPENAI_API_KEY) return null;
  // Nothing to judge if the model produced no text.
  if (completion.trim().length === 0) return null;

  // Own AbortController so a slow judge call can't run unbounded; on timeout we
  // fail open below.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.HALLUCINATION_TIMEOUT_MS);

  const userContent =
    `USER PROMPT:\n${prompt.slice(0, MAX_PROMPT_CHARS)}\n\n` +
    `ASSISTANT RESPONSE:\n${completion.slice(0, MAX_COMPLETION_CHARS)}`;

  let json: ChatCompletionResponse;
  try {
    const res = await fetchWithRetry(`${OPENAI_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: env.HALLUCINATION_MODEL,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userContent },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      log.warn("hallucination", "Judge API returned non-2xx; failing open", {
        status: res.status,
      });
      return null;
    }
    json = (await res.json()) as ChatCompletionResponse;
  } catch (err) {
    log.warn("hallucination", "Judge API call failed; failing open", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  } finally {
    clearTimeout(timer);
  }

  const content = json.choices?.[0]?.message?.content;
  if (typeof content !== "string") return null;

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(content);
  } catch {
    log.warn("hallucination", "Judge returned non-JSON content; failing open", {});
    return null;
  }

  const verdict = verdictSchema.safeParse(parsedJson);
  if (!verdict.success) {
    log.warn("hallucination", "Judge verdict failed validation; failing open", {
      issues: verdict.error.issues.length,
    });
    return null;
  }

  return verdict.data;
}
