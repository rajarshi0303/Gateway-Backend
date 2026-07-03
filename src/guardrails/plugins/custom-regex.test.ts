import { describe, expect, it } from "vitest";
import type { CustomRegexConfig, CustomRegexRule, SafetyContext } from "../types";
import { guardrailConfigSchema } from "../types";
import { customRegexGuardrail } from "./custom-regex";

// The plugin's decision logic (detect vs mask vs block, block wins, disabled
// rules skipped, redacted reason) and the write-time config-schema validation
// (compile check, ReDoS guard, caps). The detector is fully local, so it stays
// real — this asserts observable behavior, not internals.

const ctx = (content: unknown): SafetyContext => ({ body: {} as never, content });

const rule = (over: Partial<CustomRegexRule> & Pick<CustomRegexRule, "pattern">): CustomRegexRule => ({
  id: over.id ?? "r1",
  label: over.label ?? "Employee ID",
  pattern: over.pattern,
  flags: over.flags,
  action: over.action ?? "detect",
  enabled: over.enabled ?? true,
});
const cfg = (rules: CustomRegexRule[]): CustomRegexConfig => ({ rules });

describe("customRegexGuardrail", () => {
  it("returns no violation when no rules are enabled", () => {
    const result = customRegexGuardrail.checkInput!(
      ctx([{ role: "user", content: "EMP-123456" }]),
      cfg([rule({ pattern: "EMP-\\d{6}", enabled: false })]),
    );
    expect(result.violations).toEqual([]);
    expect(result.blocked).toBe(false);
  });

  it("returns no violation when nothing matches", () => {
    const result = customRegexGuardrail.checkInput!(
      ctx([{ role: "user", content: "nothing here" }]),
      cfg([rule({ pattern: "EMP-\\d{6}", action: "block" })]),
    );
    expect(result.violations).toEqual([]);
    expect(result.blocked).toBe(false);
  });

  it("detects without blocking or masking", () => {
    const result = customRegexGuardrail.checkInput!(
      ctx([{ role: "user", content: "id EMP-123456" }]),
      cfg([rule({ pattern: "EMP-\\d{6}", action: "detect" })]),
    );
    expect(result.blocked).toBe(false);
    expect(result.maskedContent).toBeUndefined();
    expect(result.violations[0]).toMatchObject({
      guardrailType: "custom_regex",
      phase: "safety",
      action: "detect",
    });
  });

  it("masks and returns maskedContent", () => {
    const result = customRegexGuardrail.checkInput!(
      ctx([{ role: "user", content: "id EMP-123456" }]),
      cfg([rule({ pattern: "EMP-\\d{6}", action: "mask", label: "Employee ID" })]),
    );
    expect(result.blocked).toBe(false);
    expect(result.violations[0].action).toBe("mask");
    expect(result.maskedContent).toEqual([
      { role: "user", content: "id [REDACTED_EMPLOYEE_ID]" },
    ]);
  });

  it("blocks when a block rule matches, and block wins over a masking rule", () => {
    const result = customRegexGuardrail.checkInput!(
      ctx([{ role: "user", content: "EMP-123456 sk-secret1" }]),
      cfg([
        rule({ id: "emp", pattern: "EMP-\\d{6}", action: "mask", label: "Employee ID" }),
        rule({ id: "api", pattern: "sk-[a-z0-9]+", action: "block", label: "API Key" }),
      ]),
    );
    expect(result.blocked).toBe(true);
    expect(result.violations[0].action).toBe("block");
  });

  it("redacts the reason to labels + counts (never the matched value)", () => {
    const secret = "EMP-123456";
    const result = customRegexGuardrail.checkInput!(
      ctx([{ role: "user", content: `id ${secret}` }]),
      cfg([rule({ id: "emp", pattern: "EMP-\\d{6}", action: "detect", label: "Employee ID" })]),
    );
    const reason = result.violations[0].reason;
    expect(reason).toContain("Employee ID (1)");
    expect(reason).not.toContain(secret);
  });
});

// ---- Write-time config-schema validation ----------------------------------

describe("custom_regex config schema", () => {
  const parse = (rules: unknown) =>
    guardrailConfigSchema.safeParse({ custom_regex: { rules } });

  it("accepts a valid rule and defaults enabled to true", () => {
    const res = parse([
      { id: "emp", label: "Employee ID", pattern: "EMP-\\d{6}", action: "mask" },
    ]);
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.custom_regex!.rules[0].enabled).toBe(true);
    }
  });

  it("rejects an invalid regular expression", () => {
    const res = parse([{ id: "x", label: "Bad", pattern: "(", action: "detect" }]);
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.issues.some((i) => i.path.includes("pattern"))).toBe(true);
    }
  });

  it("rejects an unsafe (catastrophic-backtracking) pattern", () => {
    const res = parse([{ id: "x", label: "Redos", pattern: "(a+)+$", action: "detect" }]);
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.issues.some((i) => i.path.includes("pattern"))).toBe(true);
    }
  });

  it("rejects disallowed flags", () => {
    const res = parse([
      { id: "x", label: "Sticky", pattern: "abc", flags: "y", action: "detect" },
    ]);
    expect(res.success).toBe(false);
  });

  it("rejects more than the max number of rules", () => {
    const rules = Array.from({ length: 51 }, (_, i) => ({
      id: `r${i}`,
      label: `L${i}`,
      pattern: "abc",
      action: "detect" as const,
    }));
    expect(parse(rules).success).toBe(false);
  });

  it("rejects a pattern longer than the cap", () => {
    const res = parse([
      { id: "x", label: "Long", pattern: "a".repeat(301), action: "detect" },
    ]);
    expect(res.success).toBe(false);
  });
});
