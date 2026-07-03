import { describe, expect, it } from "vitest";
import type { CustomRegexRule } from "../types";
import { scanCustomRegex } from "./custom-regex";

// Detector behavior: per-rule action (detect/mask/block), match counting, the
// [REDACTED_<LABEL>] placeholder, the content-walk over chat `messages` and
// Responses `input`, and the redacted describe() summary (labels + counts only,
// never the matched value).

const rule = (over: Partial<CustomRegexRule> & Pick<CustomRegexRule, "pattern">): CustomRegexRule => ({
  id: over.id ?? "r1",
  label: over.label ?? "Employee ID",
  pattern: over.pattern,
  flags: over.flags,
  action: over.action ?? "detect",
  enabled: over.enabled ?? true,
});

describe("scanCustomRegex", () => {
  it("returns nothing when there are no rules", () => {
    const content = "EMP-123456 is here";
    const scan = scanCustomRegex(content, []);
    expect(scan.total).toBe(0);
    expect(scan.blocked).toBe(false);
    expect(scan.didMask).toBe(false);
    expect(scan.masked).toBe(content);
    expect(scan.describe()).toBe("none");
  });

  it("counts matches for a detect rule without altering the text", () => {
    const content = "EMP-123456 and EMP-999999";
    const scan = scanCustomRegex(content, [
      rule({ pattern: "EMP-\\d{6}", action: "detect" }),
    ]);
    expect(scan.total).toBe(2);
    expect(scan.blocked).toBe(false);
    expect(scan.didMask).toBe(false);
    expect(scan.masked).toBe(content); // unchanged for a bare string
  });

  it("masks matches with the [REDACTED_<LABEL>] placeholder for a mask rule", () => {
    const scan = scanCustomRegex("my id is EMP-123456 ok", [
      rule({ pattern: "EMP-\\d{6}", action: "mask", label: "Employee ID" }),
    ]);
    expect(scan.total).toBe(1);
    expect(scan.didMask).toBe(true);
    expect(scan.blocked).toBe(false);
    expect(scan.masked).toBe("my id is [REDACTED_EMPLOYEE_ID] ok");
  });

  it("flags blocked when a block rule matches", () => {
    const scan = scanCustomRegex("key sk-abc123 leaked", [
      rule({ id: "api", pattern: "sk-[a-z0-9]+", action: "block", label: "API Key" }),
    ]);
    expect(scan.blocked).toBe(true);
    expect(scan.total).toBe(1);
  });

  it("applies multiple rules; block wins alongside mask", () => {
    const scan = scanCustomRegex("EMP-123456 uses sk-abc999", [
      rule({ id: "emp", pattern: "EMP-\\d{6}", action: "mask", label: "Employee ID" }),
      rule({ id: "api", pattern: "sk-[a-z0-9]+", action: "block", label: "API Key" }),
    ]);
    expect(scan.blocked).toBe(true);
    expect(scan.didMask).toBe(true);
    expect(scan.counts).toEqual({ emp: 1, api: 1 });
    expect(scan.total).toBe(2);
  });

  it("walks chat `messages` and masks only the text content", () => {
    const messages = [
      { role: "system", content: "be helpful" },
      { role: "user", content: "ticket EMP-123456 please" },
    ];
    const scan = scanCustomRegex(messages, [
      rule({ pattern: "EMP-\\d{6}", action: "mask", label: "Employee ID" }),
    ]);
    expect(scan.total).toBe(1);
    expect(scan.masked).toEqual([
      { role: "system", content: "be helpful" },
      { role: "user", content: "ticket [REDACTED_EMPLOYEE_ID] please" },
    ]);
  });

  it("walks Responses-API `input` parts (input_text) and leaves non-text parts untouched", () => {
    const input = [
      {
        role: "user",
        content: [
          { type: "input_text", text: "see EMP-123456" },
          { type: "input_image", image_url: "http://x/y.png" },
        ],
      },
    ];
    const scan = scanCustomRegex(input, [
      rule({ pattern: "EMP-\\d{6}", action: "mask", label: "Employee ID" }),
    ]);
    expect(scan.masked).toEqual([
      {
        role: "user",
        content: [
          { type: "input_text", text: "see [REDACTED_EMPLOYEE_ID]" },
          { type: "input_image", image_url: "http://x/y.png" },
        ],
      },
    ]);
  });

  it("honours per-rule flags (case-insensitive)", () => {
    const scan = scanCustomRegex("Project BLUEBIRD and project bluebird", [
      rule({ pattern: "bluebird", flags: "i", action: "detect", label: "Project" }),
    ]);
    expect(scan.total).toBe(2);
  });

  it("describe() is redacted — label + count only, never the matched value", () => {
    const secret = "EMP-123456";
    const scan = scanCustomRegex(`the id ${secret} appears`, [
      rule({ id: "emp", pattern: "EMP-\\d{6}", action: "detect", label: "Employee ID" }),
    ]);
    const desc = scan.describe();
    expect(desc).toBe("Employee ID (1)");
    expect(desc).not.toContain(secret);
  });
});
