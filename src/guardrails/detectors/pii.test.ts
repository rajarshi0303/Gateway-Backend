import { describe, it, expect } from "vitest";
import { scanPii, scanPiiInContent } from "./pii";
import { PII_TYPES } from "../types";

// The single-string scanner (used by the OUTPUT guardrail) and the content
// scanner (used by the INPUT/safety guardrail). The content scanner walks chat
// `messages` and Responses `input` shapes. Its `total`/`counts` are what the
// guardrail gates on (`total === 0 → no violation`), so they must reflect the
// redactions actually made — a regression here silently disables PII masking.

const ALL = PII_TYPES;

describe("scanPii (single string)", () => {
  it("detects + redacts an email and reports the count", () => {
    const r = scanPii("ping alice@example.com now", ALL);
    expect(r.total).toBe(1);
    expect(r.counts.email).toBe(1);
    expect(r.masked).toBe("ping [REDACTED_EMAIL] now");
  });

  it("returns total 0 and the text unchanged when there is no PII", () => {
    const r = scanPii("nothing to see here", ALL);
    expect(r.total).toBe(0);
    expect(r.masked).toBe("nothing to see here");
  });
});

describe("scanPiiInContent (chat messages / Responses input)", () => {
  it("masks PII in chat messages AND reports a non-zero total (regression: total was read before masking ran)", () => {
    const messages = [{ role: "user", content: "email me at alice@example.com please" }];
    const scan = scanPiiInContent(messages, ALL);

    expect(scan.total).toBe(1);
    expect(scan.counts.email).toBe(1);
    expect(JSON.stringify(scan.masked)).toContain("[REDACTED_EMAIL]");
    expect(JSON.stringify(scan.masked)).not.toContain("alice@example.com");
  });

  it("masks PII in a bare Responses `input` string with a correct total", () => {
    const scan = scanPiiInContent("my ssn is 123-45-6789", ALL);
    expect(scan.total).toBe(1);
    expect(scan.counts.ssn).toBe(1);
    expect(scan.masked).toBe("my ssn is [REDACTED_SSN]");
  });

  it("masks text parts inside a content array, leaving non-text parts untouched", () => {
    const input = [
      { type: "input_text", text: "reach me at bob@example.com" },
      { type: "input_image", image_url: "https://example.com/cat.png" },
    ];
    const scan = scanPiiInContent(input, ALL);
    expect(scan.total).toBe(1);
    const masked = scan.masked as Array<Record<string, unknown>>;
    expect(masked[0].text).toBe("reach me at [REDACTED_EMAIL]");
    expect(masked[1]).toEqual(input[1]);
  });

  it("returns total 0 and unchanged content when there is no PII", () => {
    const messages = [{ role: "user", content: "just a normal question" }];
    const scan = scanPiiInContent(messages, ALL);
    expect(scan.total).toBe(0);
    expect(JSON.stringify(scan.masked)).toContain("just a normal question");
  });
});
