import { env } from "../../config/env";
import { createLogger } from "../../lib/logger";
import { fetchWithRetry } from "../../lib/fetch-retry";
import { OPENAI_BASE } from "../../providers/openai.adapter";
import { MODERATION_CATEGORIES, type ModerationCategory } from "../types";

// =========================================================================
// Content-moderation detector — thin wrapper over OpenAI's moderations endpoint.
//
// FAILS OPEN: if the platform key is unset, or the call errors/times out/returns
// a non-2xx or malformed body, this returns "nothing flagged" so the request
// proceeds. A moderation outage must never hard-fail traffic (mirrors the
// getActiveGuardrails + payload-logging philosophy).
//
// PRIVACY: only category names + scores leave this module. The scanned text is
// sent to OpenAI's moderations endpoint (the one guardrail that inspects content
// off-box) but is never logged or returned.
// =========================================================================

const log = createLogger();

export interface ModerationScan {
  // Category names (from MODERATION_CATEGORIES) whose score met the threshold,
  // restricted to the org's selected categories. Empty when nothing flagged.
  flagged: ModerationCategory[];
  // Score per flagged category (0–1), for the redacted violation reason.
  scores: Record<string, number>;
}

const EMPTY: ModerationScan = { flagged: [], scores: {} };

interface ModerationOptions {
  categories?: readonly ModerationCategory[];
  threshold: number;
}

// OpenAI moderations response (only the fields we read).
interface ModerationApiResponse {
  results?: Array<{
    category_scores?: Record<string, number>;
  }>;
}

export async function scanModeration(
  text: string,
  opts: ModerationOptions,
): Promise<ModerationScan> {
  if (!env.OPENAI_API_KEY) return EMPTY;
  if (text.trim().length === 0) return EMPTY;

  // Own AbortController so a slow moderation call can't stall the request beyond
  // its dedicated budget; on timeout we fail open below.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.MODERATION_TIMEOUT_MS);

  let json: ModerationApiResponse;
  try {
    const res = await fetchWithRetry(`${OPENAI_BASE}/moderations`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({ model: env.MODERATION_MODEL, input: text }),
      signal: controller.signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      log.warn("guardrail", "Moderation API returned non-2xx; failing open", {
        status: res.status,
      });
      return EMPTY;
    }
    json = (await res.json()) as ModerationApiResponse;
  } catch (err) {
    log.warn("guardrail", "Moderation API call failed; failing open", {
      error: err instanceof Error ? err.message : String(err),
    });
    return EMPTY;
  } finally {
    clearTimeout(timer);
  }

  const categoryScores = json.results?.[0]?.category_scores;
  if (!categoryScores || typeof categoryScores !== "object") return EMPTY;

  // Restrict to the org's selected categories (default: all canonical ones).
  const selected: readonly ModerationCategory[] =
    opts.categories && opts.categories.length > 0
      ? opts.categories
      : MODERATION_CATEGORIES;

  const flagged: ModerationCategory[] = [];
  const scores: Record<string, number> = {};
  for (const cat of selected) {
    const score = categoryScores[cat];
    if (typeof score === "number" && score >= opts.threshold) {
      flagged.push(cat);
      scores[cat] = score;
    }
  }

  return flagged.length > 0 ? { flagged, scores } : EMPTY;
}

// Redacted, safe-to-log summary: category names + rounded scores only, never the
// scanned text. Shape: "hate(0.91), violence(0.72)".
export function describeModerationFlags(scan: ModerationScan): string {
  return scan.flagged
    .map((cat) => `${cat}(${scan.scores[cat].toFixed(2)})`)
    .join(", ");
}
