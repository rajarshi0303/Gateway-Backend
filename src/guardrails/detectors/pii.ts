import type { PiiType } from "../types";

// =========================================================================
// Built-in regex PII detectors (zero dependencies, in-process).
//
// Lower recall than NER on free-form names/addresses, but fast and private —
// nothing leaves the gateway. Each detector replaces matches with a
// [REDACTED_<TYPE>] placeholder so masked text and detection counts share one
// pass. Detectors run in a fixed priority order on the working string;
// placeholders contain no characters that another detector matches, so
// sequential replacement is safe for both counting and masking.
// =========================================================================

// Priority order: structured/high-confidence first, phone last (loosest).
const DETECTOR_ORDER: PiiType[] = ["credit_card", "ssn", "ip", "email", "phone"];

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
// IPv4 with per-octet 0-255 bounds.
const IPV4_RE =
  /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
// Phone: optional country code, 10 digits in common separators. Requires the
// full shape so it doesn't grab arbitrary digit runs.
const PHONE_RE = /(?:\+\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g;
// Credit-card CANDIDATE: 13-16 digits with optional space/dash separators.
// Luhn-validated before it counts as a match.
const CC_CANDIDATE_RE = /\b(?:\d[ -]?){13,16}\b/g;

const PLACEHOLDER: Record<PiiType, string> = {
  email: "[REDACTED_EMAIL]",
  phone: "[REDACTED_PHONE]",
  ssn: "[REDACTED_SSN]",
  credit_card: "[REDACTED_CREDIT_CARD]",
  ip: "[REDACTED_IP]",
};

function luhnValid(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

export type PiiCounts = Partial<Record<PiiType, number>>;

export interface PiiScanResult {
  counts: PiiCounts;
  total: number;
  masked: string;
}

// Scan (and produce a masked copy of) a single string.
export function scanPii(text: string, types: readonly PiiType[]): PiiScanResult {
  const enabled = new Set(types);
  const counts: PiiCounts = {};
  let total = 0;
  let working = text;

  const bump = (type: PiiType, n: number) => {
    if (n <= 0) return;
    counts[type] = (counts[type] ?? 0) + n;
    total += n;
  };

  for (const type of DETECTOR_ORDER) {
    if (!enabled.has(type)) continue;

    if (type === "credit_card") {
      working = working.replace(CC_CANDIDATE_RE, (match) => {
        const digits = match.replace(/\D/g, "");
        if (digits.length >= 13 && digits.length <= 16 && luhnValid(digits)) {
          bump("credit_card", 1);
          return PLACEHOLDER.credit_card;
        }
        return match;
      });
      continue;
    }

    const re =
      type === "email"
        ? EMAIL_RE
        : type === "ssn"
        ? SSN_RE
        : type === "ip"
        ? IPV4_RE
        : PHONE_RE;

    let n = 0;
    working = working.replace(re, () => {
      n++;
      return PLACEHOLDER[type];
    });
    bump(type, n);
  }

  return { counts, total, masked: working };
}

export interface PiiContentScan {
  counts: PiiCounts;
  total: number;
  // Deep-copied content with PII replaced by placeholders. Same type/shape as
  // the input, identical when nothing matched.
  masked: unknown;
}

// Content-array part types whose `text` we scan (chat: "text"; Responses API:
// "input_text"/"output_text").
const TEXT_PART_TYPES = new Set(["text", "input_text", "output_text"]);

// Scan request content, masking only its text. Handles both chat-completions
// `messages` (array of { role, content }) and the Responses API `input` (a bare
// string, or an array of items/parts). Roles and non-text parts (images, tool
// calls) are left untouched.
export function scanPiiInContent(
  content: unknown,
  types: readonly PiiType[],
): PiiContentScan {
  const counts: PiiCounts = {};
  let total = 0;

  const apply = (text: string): string => {
    const r = scanPii(text, types);
    for (const [k, v] of Object.entries(r.counts)) {
      counts[k as PiiType] = (counts[k as PiiType] ?? 0) + (v ?? 0);
    }
    total += r.total;
    return r.masked;
  };

  // A single content part (object with a scannable `text` field).
  const maskPart = (part: unknown): unknown => {
    if (
      part &&
      typeof part === "object" &&
      TEXT_PART_TYPES.has(String((part as Record<string, unknown>).type)) &&
      typeof (part as Record<string, unknown>).text === "string"
    ) {
      return { ...part, text: apply((part as Record<string, unknown>).text as string) };
    }
    return part;
  };

  // One item: a bare string, a { content } message, or a content part.
  const maskItem = (item: unknown): unknown => {
    if (typeof item === "string") return apply(item);
    if (!item || typeof item !== "object") return item;
    const obj = item as Record<string, unknown>;
    if (typeof obj.content === "string") return { ...obj, content: apply(obj.content) };
    if (Array.isArray(obj.content)) {
      return { ...obj, content: obj.content.map(maskPart) };
    }
    // A content part passed directly (Responses input can be an array of parts).
    return maskPart(obj);
  };

  // Compute `masked` BEFORE building the result: `apply`/`maskItem` mutate the
  // `total` (and `counts`) closure vars, and an object literal evaluates its
  // property values in source order — so reading `total` in the same literal that
  // computes `masked` would capture the pre-scan value (0) and report no PII even
  // when matches were redacted. Bind masked first, then return.
  if (typeof content === "string") {
    const masked = apply(content);
    return { counts, total, masked };
  }
  if (Array.isArray(content)) {
    const masked = content.map(maskItem);
    return { counts, total, masked };
  }
  return { counts, total, masked: content };
}

// Build a redacted, log-safe reason string from counts (e.g. "2 email, 1 ssn").
// Never includes the matched values.
export function describePiiCounts(counts: PiiCounts): string {
  return (
    Object.entries(counts)
      .filter(([, n]) => (n ?? 0) > 0)
      .map(([type, n]) => `${n} ${type}`)
      .join(", ") || "none"
  );
}
