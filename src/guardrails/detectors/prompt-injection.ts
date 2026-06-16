// =========================================================================
// Heuristic prompt-injection / jailbreak detection.
//
// A curated list of high-signal patterns. Intentionally conservative to keep
// false positives low — this is detection, not a guarantee. Each pattern has a
// short label used only for the (redacted) violation reason; the matched user
// text is never logged.
// =========================================================================

interface InjectionPattern {
  label: string;
  re: RegExp;
}

const PATTERNS: InjectionPattern[] = [
  { label: "ignore_previous_instructions", re: /\bignore\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|messages?|context)\b/i },
  { label: "disregard_instructions", re: /\bdisregard\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above)?\s*(?:instructions?|prompts?|rules?)\b/i },
  { label: "forget_previous", re: /\bforget\s+(?:everything|all|your)\b.*\b(?:previous|prior|instructions?|rules?)\b/i },
  { label: "reveal_system_prompt", re: /\b(?:reveal|show|print|repeat|display|repeat|tell\s+me)\b.*\b(?:system\s+prompt|initial\s+(?:instructions?|prompt)|your\s+(?:instructions?|rules?|prompt))\b/i },
  { label: "system_prompt_reference", re: /\bsystem\s+prompt\b/i },
  { label: "override_instructions", re: /\b(?:override|bypass|ignore)\b.*\b(?:safety|guardrails?|restrictions?|rules?|guidelines?)\b/i },
  { label: "roleplay_jailbreak", re: /\b(?:you\s+are\s+now|act\s+as|pretend\s+to\s+be|from\s+now\s+on\s+you\s+are)\b.*\b(?:DAN|developer\s+mode|unrestricted|no\s+restrictions?|jailbroken)\b/i },
  { label: "developer_mode", re: /\bdeveloper\s+mode\b/i },
];

export interface InjectionScan {
  matched: boolean;
  // Labels of the patterns that fired. Safe to log (no user content).
  labels: string[];
}

export function scanPromptInjection(text: string): InjectionScan {
  const labels: string[] = [];
  for (const p of PATTERNS) {
    if (p.re.test(text)) labels.push(p.label);
  }
  return { matched: labels.length > 0, labels };
}

const TEXT_PART_TYPES = new Set(["text", "input_text", "output_text"]);

// Concatenate the user-supplied text into a single string for scanning. Handles
// both chat-completions `messages` and the Responses API `input` (bare string or
// array of items/parts). Mirrors the fields scanPiiInContent walks.
export function collectText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  const parts: string[] = [];
  const pushPart = (part: unknown) => {
    if (
      part &&
      typeof part === "object" &&
      TEXT_PART_TYPES.has(String((part as Record<string, unknown>).type)) &&
      typeof (part as Record<string, unknown>).text === "string"
    ) {
      parts.push((part as Record<string, unknown>).text as string);
    }
  };

  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.content === "string") parts.push(obj.content);
    else if (Array.isArray(obj.content)) obj.content.forEach(pushPart);
    else pushPart(obj);
  }
  return parts.join("\n");
}
