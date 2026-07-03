import type { CustomRegexRule } from "../types";

// =========================================================================
// Custom-regex detector (in-process, zero network).
//
// Runs a set of admin-defined rules over the request content. Each rule has its
// own action (detect | mask | block). Matching + masking share one pass per
// text field, mirroring the PII detector (detectors/pii.ts) and reusing the same
// content-walk shape as scanPiiInContent so chat `messages` and Responses
// `input` are both handled and only text is touched.
//
// PRIVACY: counts + labels only ever leave here — never the matched value. The
// mask placeholder is derived from the rule's (admin-supplied) label.
//
// KNOWN LIMITATION (mirrors PII): rules apply sequentially on a working string,
// so a later rule's pattern could in theory match an earlier rule's
// [REDACTED_<LABEL>] placeholder. Accepted edge — masking is best-effort redaction.
// =========================================================================

// Content-array part types whose `text` we scan (chat: "text"; Responses API:
// "input_text"/"output_text"). Matches detectors/pii.ts + prompt-injection.ts.
const TEXT_PART_TYPES = new Set(["text", "input_text", "output_text"]);

interface CompiledRule {
  id: string;
  label: string;
  action: CustomRegexRule["action"];
  re: RegExp;
  placeholder: string;
}

// Build the [REDACTED_<LABEL>] placeholder from a rule label, e.g.
// "Employee ID" → "[REDACTED_EMPLOYEE_ID]". Falls back to CUSTOM if the label
// has no alphanumerics.
function maskPlaceholder(label: string): string {
  const slug = label
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `[REDACTED_${slug || "CUSTOM"}]`;
}

// Compile the enabled rules. The `g` flag is forced so every occurrence is
// counted/masked; `y` is rejected at the schema layer. A rule that fails to
// compile here (should not happen — the schema validated it at save time) is
// skipped rather than crashing the hot path.
function compileRules(rules: readonly CustomRegexRule[]): CompiledRule[] {
  const compiled: CompiledRule[] = [];
  for (const r of rules) {
    const flags = new Set((r.flags ?? "").split("").filter(Boolean));
    flags.add("g");
    try {
      compiled.push({
        id: r.id,
        label: r.label,
        action: r.action,
        re: new RegExp(r.pattern, [...flags].join("")),
        placeholder: maskPlaceholder(r.label),
      });
    } catch {
      // Skip an uncompilable rule (defensive — never fail the request).
    }
  }
  return compiled;
}

export interface CustomRegexScan {
  // Per-rule-id match counts (only rules that matched appear).
  counts: Record<string, number>;
  total: number;
  // True when at least one rule with action "block" matched.
  blocked: boolean;
  // True when at least one rule with action "mask" matched (i.e. `masked`
  // actually differs in content). Reference identity of `masked` is not a
  // reliable signal — the content walk rebuilds arrays even when unchanged.
  didMask: boolean;
  // Deep-copied content with `mask`-action matches replaced by placeholders.
  // Same shape as the input, identical when nothing was masked.
  masked: unknown;
  // Redacted, log-safe summary: labels + counts (e.g. "Employee ID (2), API Key (1)").
  describe(): string;
}

// Scan request content against the given (already enabled) rules.
export function scanCustomRegex(
  content: unknown,
  rules: readonly CustomRegexRule[],
): CustomRegexScan {
  const compiled = compileRules(rules);
  const counts: Record<string, number> = {};
  let total = 0;
  let blocked = false;
  let didMask = false;

  // Apply every rule to a single string. `mask` rules substitute a placeholder;
  // `detect`/`block` count without altering the text (block short-circuits at
  // the plugin, so its matches need not be redacted).
  const scanText = (text: string): string => {
    let working = text;
    for (const rule of compiled) {
      let n = 0;
      working = working.replace(rule.re, (m) => {
        n++;
        return rule.action === "mask" ? rule.placeholder : m;
      });
      if (n > 0) {
        counts[rule.id] = (counts[rule.id] ?? 0) + n;
        total += n;
        if (rule.action === "block") blocked = true;
        if (rule.action === "mask") didMask = true;
      }
    }
    return working;
  };

  // Content-walk (mirrors scanPiiInContent): a single text part.
  const maskPart = (part: unknown): unknown => {
    if (
      part &&
      typeof part === "object" &&
      TEXT_PART_TYPES.has(String((part as Record<string, unknown>).type)) &&
      typeof (part as Record<string, unknown>).text === "string"
    ) {
      return { ...part, text: scanText((part as Record<string, unknown>).text as string) };
    }
    return part;
  };

  // One item: a bare string, a { content } message, or a content part.
  const maskItem = (item: unknown): unknown => {
    if (typeof item === "string") return scanText(item);
    if (!item || typeof item !== "object") return item;
    const obj = item as Record<string, unknown>;
    if (typeof obj.content === "string") return { ...obj, content: scanText(obj.content) };
    if (Array.isArray(obj.content)) return { ...obj, content: obj.content.map(maskPart) };
    return maskPart(obj);
  };

  // Bind `masked` BEFORE building the result: scanText mutates `total`/`counts`/
  // `blocked` closures, and object-literal properties evaluate in source order —
  // reading them in the same literal that computes `masked` would capture the
  // pre-scan values. (Same ordering hazard documented in detectors/pii.ts.)
  let masked: unknown = content;
  if (compiled.length > 0) {
    if (typeof content === "string") masked = scanText(content);
    else if (Array.isArray(content)) masked = content.map(maskItem);
  }

  const describe = () =>
    compiled
      .filter((r) => (counts[r.id] ?? 0) > 0)
      .map((r) => `${r.label} (${counts[r.id]})`)
      .join(", ") || "none";

  return { counts, total, blocked, didMask, masked, describe };
}
