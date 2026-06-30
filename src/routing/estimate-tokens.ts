// Coarse prompt-token estimate used ONLY by feature-policy input-token rules
// (e.g. prompt_tokens > 100000 → pin a big-context model). It runs before the
// upstream call, so we can't use the provider's real tokenizer. ~4 chars/token
// is the standard rough heuristic for English text; it's deliberately
// approximate — good enough for a routing threshold, not for billing.
export function estimatePromptTokens(messages: unknown): number {
  if (messages === undefined || messages === null) return 0;
  let chars: number;
  try {
    chars = typeof messages === "string" ? messages.length : JSON.stringify(messages).length;
  } catch {
    // Circular/unserializable body — treat as zero rather than throwing on the
    // routing path. The request will still be forwarded normally.
    return 0;
  }
  return Math.ceil(chars / 4);
}
