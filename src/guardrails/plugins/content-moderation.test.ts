import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContentModerationConfig, SafetyContext } from "../types";

// The content-moderation plugin's decision logic: detect vs block, empty scan →
// no violation, and a REDACTED reason (category names + scores only, never the
// scanned user text). The detector (the OpenAI call) is the mocked seam; its own
// fail-open/threshold behavior is covered in detectors/moderation.test.ts.
// describeModerationFlags stays real so the redaction format is asserted honestly.

vi.mock("../detectors/moderation", async (importActual) => {
  const actual = await importActual<typeof import("../detectors/moderation")>();
  return { ...actual, scanModeration: vi.fn() };
});

import { contentModerationGuardrail } from "./content-moderation";
import { scanModeration } from "../detectors/moderation";

const mockedScan = vi.mocked(scanModeration);

afterEach(() => vi.clearAllMocks());

const ctx = (content: unknown): SafetyContext => ({ body: {} as never, content });
const cfg = (over: Partial<ContentModerationConfig> = {}): ContentModerationConfig => ({
  action: "block",
  threshold: 0.5,
  ...over,
});

describe("contentModerationGuardrail", () => {
  it("returns no violation when nothing is flagged", async () => {
    mockedScan.mockResolvedValue({ flagged: [], scores: {} });

    const result = await contentModerationGuardrail.checkInput!(
      ctx([{ role: "user", content: "hello" }]),
      cfg(),
    );

    expect(result.violations).toEqual([]);
    expect(result.blocked).toBe(false);
  });

  it("blocks when a category is flagged and action is block", async () => {
    mockedScan.mockResolvedValue({ flagged: ["hate"], scores: { hate: 0.9 } });

    const result = await contentModerationGuardrail.checkInput!(
      ctx([{ role: "user", content: "..." }]),
      cfg({ action: "block" }),
    );

    expect(result.blocked).toBe(true);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toMatchObject({
      guardrailType: "content_moderation",
      phase: "safety",
      action: "block",
    });
  });

  it("detects (does not block) when action is detect", async () => {
    mockedScan.mockResolvedValue({ flagged: ["violence"], scores: { violence: 0.8 } });

    const result = await contentModerationGuardrail.checkInput!(
      ctx("some input"),
      cfg({ action: "detect" }),
    );

    expect(result.blocked).toBe(false);
    expect(result.violations[0].action).toBe("detect");
  });

  it("redacts the reason to category names + scores only (never the user text)", async () => {
    const secret = "i will hurt someone at 123 Main St";
    mockedScan.mockResolvedValue({
      flagged: ["violence", "hate"],
      scores: { violence: 0.72, hate: 0.91 },
    });

    const result = await contentModerationGuardrail.checkInput!(
      ctx([{ role: "user", content: secret }]),
      cfg(),
    );

    const reason = result.violations[0].reason;
    expect(reason).toContain("violence(0.72)");
    expect(reason).toContain("hate(0.91)");
    expect(reason).not.toContain(secret);
    expect(reason).not.toContain("Main St");
  });
});
