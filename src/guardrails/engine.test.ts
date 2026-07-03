import { describe, expect, it } from "vitest";
import { hasAnyActiveGuardrail, runSafetyGuardrails } from "./engine";
import { guardrailConfigSchema, type GuardrailConfig } from "./types";

// Engine orchestration for list-based (rules) guardrails. Focus: the isActive
// extension that keeps the zero-overhead skip correct for custom_regex, and that
// a real custom_regex config flows through the registry to mask/block.

const parse = (c: unknown): GuardrailConfig => guardrailConfigSchema.parse(c);

const empRule = (over: Record<string, unknown> = {}) => ({
  id: "emp",
  label: "Employee ID",
  pattern: "EMP-\\d{6}",
  action: "mask",
  ...over,
});

describe("hasAnyActiveGuardrail — custom_regex (list-based)", () => {
  it("is inactive with an empty rules list", () => {
    expect(hasAnyActiveGuardrail(parse({ custom_regex: { rules: [] } }))).toBe(false);
  });

  it("is inactive when every rule is disabled", () => {
    const cfg = parse({ custom_regex: { rules: [empRule({ enabled: false })] } });
    expect(hasAnyActiveGuardrail(cfg)).toBe(false);
  });

  it("is active when at least one rule is enabled", () => {
    const cfg = parse({ custom_regex: { rules: [empRule({ enabled: true })] } });
    expect(hasAnyActiveGuardrail(cfg)).toBe(true);
  });
});

describe("runSafetyGuardrails — custom_regex end-to-end", () => {
  it("masks the request content and forwards it", async () => {
    const cfg = parse({ custom_regex: { rules: [empRule({ action: "mask" })] } });
    const res = await runSafetyGuardrails(cfg, {
      body: {} as never,
      content: [{ role: "user", content: "ticket EMP-123456" }],
    });
    expect(res.blocked).toBe(false);
    expect(res.content).toEqual([{ role: "user", content: "ticket [REDACTED_EMPLOYEE_ID]" }]);
    expect(res.violations[0]).toMatchObject({ guardrailType: "custom_regex", action: "mask" });
  });

  it("blocks when a block rule matches", async () => {
    const cfg = parse({
      custom_regex: { rules: [empRule({ id: "api", label: "API Key", pattern: "sk-[a-z0-9]+", action: "block" })] },
    });
    const res = await runSafetyGuardrails(cfg, {
      body: {} as never,
      content: [{ role: "user", content: "key sk-abc123" }],
    });
    expect(res.blocked).toBe(true);
    expect(res.violations.at(-1)).toMatchObject({ guardrailType: "custom_regex", action: "block" });
  });
});
