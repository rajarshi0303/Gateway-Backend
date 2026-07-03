import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeChat } from "../test-helpers/proxy-handler";

// Guardrail + budget ENFORCEMENT, exercised through the handler-level harness.
// The guardrail engine is the mock seam (its pure phase logic is the engine's
// own concern); this asserts the ROUTE's enforcement wiring: block→HTTP mapping,
// PII mask adoption, the budget policy switch, and the terminal log/spend rows.
// The orchestrator + cost + logging are stubbed exactly as in the handler test.

vi.mock("../services/org-settings.service", () => ({
  getOrgLogPayloads: vi.fn().mockResolvedValue(false),
}));
vi.mock("../services/guardrails.service", () => ({ getActiveGuardrails: vi.fn() }));
vi.mock("../services/hallucination.service", () => ({
  getActiveHallucinationConfig: vi.fn().mockResolvedValue(null),
}));
vi.mock("../services/budget.service", () => ({
  getActiveBudget: vi.fn(),
  getCurrentPeriodSpend: vi.fn(),
  resolveBudgetFallback: vi.fn(),
  recordSpendInBackground: vi.fn(),
  recordBudgetActionInBackground: vi.fn(),
  currentPeriodStart: vi.fn(() => "2026-06-01T00:00:00.000Z"),
}));
vi.mock("../guardrails/engine", () => ({
  runSafetyGuardrails: vi.fn(),
  runOutputGuardrails: vi.fn(),
}));
vi.mock("../logging/guardrail-violation-log", () => ({
  logGuardrailViolationsInBackground: vi.fn(),
}));
vi.mock("../lib/pricing", () => ({ calculateCostUsd: vi.fn() }));
vi.mock("../logging/request-log", () => ({ logRequestInBackground: vi.fn() }));
vi.mock("../lib/fallback", async (importActual) => {
  const actual = await importActual<typeof import("../lib/fallback")>();
  return { ...actual, executeWithFallback: vi.fn() };
});

import { getActiveGuardrails } from "../services/guardrails.service";
import {
  getActiveBudget,
  getCurrentPeriodSpend,
  recordBudgetActionInBackground,
  recordSpendInBackground,
  resolveBudgetFallback,
} from "../services/budget.service";
import { runOutputGuardrails, runSafetyGuardrails } from "../guardrails/engine";
import { logGuardrailViolationsInBackground } from "../logging/guardrail-violation-log";
import { executeWithFallback } from "../lib/fallback";
import { calculateCostUsd } from "../lib/pricing";
import { logRequestInBackground } from "../logging/request-log";
import { openaiAdapter } from "../providers/openai.adapter";

const mockedGuardrails = vi.mocked(getActiveGuardrails);
const mockedBudget = vi.mocked(getActiveBudget);
const mockedSpend = vi.mocked(getCurrentPeriodSpend);
const mockedResolveFallback = vi.mocked(resolveBudgetFallback);
const mockedRecordSpend = vi.mocked(recordSpendInBackground);
const mockedRecordAction = vi.mocked(recordBudgetActionInBackground);
const mockedSafety = vi.mocked(runSafetyGuardrails);
const mockedOutput = vi.mocked(runOutputGuardrails);
const mockedViolationLog = vi.mocked(logGuardrailViolationsInBackground);
const mockedExec = vi.mocked(executeWithFallback);
const mockedCost = vi.mocked(calculateCostUsd);
const mockedLog = vi.mocked(logRequestInBackground);

function successUpstream(content = "hello"): Response {
  return new Response(
    JSON.stringify({
      id: "c1",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}
function execSuccess() {
  return { kind: "response" as const, adapter: openaiAdapter, providerModel: "gpt-4o", upstream: successUpstream() };
}

beforeEach(() => {
  mockedCost.mockResolvedValue(0.0042);
  // Engine defaults: nothing blocks, content/text passes through unchanged.
  mockedSafety.mockImplementation((_c, ctx: any) => Promise.resolve({ blocked: false, violations: [], content: ctx.content }));
  mockedOutput.mockImplementation((_c, ctx: any) => Promise.resolve({ blocked: false, violations: [], text: ctx.text }));
  // Both governance layers OFF by default; each test opts in.
  mockedGuardrails.mockResolvedValue(null);
  mockedBudget.mockResolvedValue(null);
  mockedExec.mockResolvedValue(execSuccess());
});
afterEach(() => vi.clearAllMocks());

const chat = (extra: Record<string, unknown> = {}) => ({
  model: "gpt-4o",
  messages: [{ role: "user", content: "hi" }],
  ...extra,
});

// ---- Guardrail enforcement ------------------------------------------------

describe("guardrails — safety phase (pre-routing)", () => {
  it("blocks a safety violation with 403 guardrail_blocked and never calls the provider", async () => {
    mockedGuardrails.mockResolvedValue({ prompt_injection: { action: "block" } } as never);
    mockedSafety.mockResolvedValue({
      blocked: true,
      violations: [{ guardrailType: "prompt_injection", phase: "safety", action: "block", reason: "injection detected" }],
      content: [{ role: "user", content: "hi" }],
    });

    const { res } = await invokeChat(chat());

    expect(res.statusCode).toBe(403);
    expect((res.jsonBody as any).error.type).toBe("guardrail_blocked");
    expect((res.jsonBody as any).error.code).toBe("prompt_injection");
    expect(mockedExec).not.toHaveBeenCalled();
    expect(mockedViolationLog).toHaveBeenCalledWith(expect.objectContaining({ provider: null }));
  });

  it("adopts PII-masked messages for the upstream call when safety masks (not blocks)", async () => {
    const masked = [{ role: "user", content: "my card is [REDACTED]" }];
    mockedGuardrails.mockResolvedValue({ pii: { action: "mask" } } as never);
    mockedSafety.mockResolvedValue({
      blocked: false,
      violations: [{ guardrailType: "pii", phase: "safety", action: "mask", reason: "1 email masked" }],
      content: masked,
    });

    const { res } = await invokeChat(chat());

    expect(res.statusCode).toBe(200);
    // The forwarded body carries the masked messages, not the original.
    expect(mockedExec.mock.calls[0][0].cleanBody.messages).toEqual(masked);
  });

  it("blocks a content-moderation violation with 403 and code content_moderation", async () => {
    mockedGuardrails.mockResolvedValue({ content_moderation: { action: "block", threshold: 0.5 } } as never);
    mockedSafety.mockResolvedValue({
      blocked: true,
      violations: [{ guardrailType: "content_moderation", phase: "safety", action: "block", reason: "content flagged: hate(0.91)" }],
      content: [{ role: "user", content: "hi" }],
    });

    const { res } = await invokeChat(chat());

    expect(res.statusCode).toBe(403);
    expect((res.jsonBody as any).error.type).toBe("guardrail_blocked");
    expect((res.jsonBody as any).error.code).toBe("content_moderation");
    expect(mockedExec).not.toHaveBeenCalled();
  });

  it("blocks a custom-regex violation with 403 and code custom_regex", async () => {
    mockedGuardrails.mockResolvedValue({
      custom_regex: { rules: [{ id: "api", label: "API Key", pattern: "sk-[a-z0-9]+", action: "block", enabled: true }] },
    } as never);
    mockedSafety.mockResolvedValue({
      blocked: true,
      violations: [{ guardrailType: "custom_regex", phase: "safety", action: "block", reason: "custom rule(s) matched: API Key (1)" }],
      content: [{ role: "user", content: "hi" }],
    });

    const { res } = await invokeChat(chat());

    expect(res.statusCode).toBe(403);
    expect((res.jsonBody as any).error.type).toBe("guardrail_blocked");
    expect((res.jsonBody as any).error.code).toBe("custom_regex");
    expect(mockedExec).not.toHaveBeenCalled();
  });

  it("blocks an over-limit request with 400 guardrail_limit_exceeded (max_input_tokens)", async () => {
    mockedGuardrails.mockResolvedValue({ max_input_tokens: { limit: 100 } } as never);
    mockedSafety.mockResolvedValue({
      blocked: true,
      violations: [{ guardrailType: "max_input_tokens", phase: "safety", action: "block", reason: "estimated 500 > 100" }],
      content: [{ role: "user", content: "hi" }],
    });

    const { res } = await invokeChat(chat());

    expect(res.statusCode).toBe(400);
    expect((res.jsonBody as any).error.type).toBe("guardrail_limit_exceeded");
    expect((res.jsonBody as any).error.code).toBe("max_input_tokens");
    expect(mockedExec).not.toHaveBeenCalled();
  });
});

describe("guardrails — output phase (post-response, non-streaming)", () => {
  it("blocks the assembled response with 403 but still logs a billed 'ok' row", async () => {
    mockedGuardrails.mockResolvedValue({ pii: { action: "block" } } as never);
    mockedOutput.mockResolvedValue({
      blocked: true,
      violations: [{ guardrailType: "pii", phase: "output", action: "block", reason: "ssn in response" }],
      text: "hello",
    });

    const { res } = await invokeChat(chat());

    expect(res.statusCode).toBe(403);
    expect((res.jsonBody as any).error.type).toBe("guardrail_blocked");
    // Provider was called and billed, so the row is status "ok" with cost.
    expect(mockedLog).toHaveBeenCalledWith(expect.objectContaining({ status: "ok", costUsd: 0.0042 }));
  });

  it("masks the response content in place when output guardrail masks (200)", async () => {
    mockedGuardrails.mockResolvedValue({ pii: { action: "mask" } } as never);
    mockedOutput.mockResolvedValue({ blocked: false, violations: [], text: "[REDACTED]" });

    const { res } = await invokeChat(chat());

    expect(res.statusCode).toBe(200);
    expect((res.jsonBody as any).choices[0].message.content).toBe("[REDACTED]");
  });
});

// ---- Budget enforcement ---------------------------------------------------

const budget = (over: Partial<any> = {}) => ({
  monthlyLimitUsd: 10,
  enforcementPolicy: "hard_stop" as const,
  alertThresholds: [80],
  fallbackProvider: null,
  fallbackModel: null,
  ...over,
});

describe("budget — hard_stop", () => {
  it("blocks an over-budget request with 403 budget_exceeded and logs the blocked row", async () => {
    mockedBudget.mockResolvedValue(budget());
    mockedSpend.mockResolvedValue({ spendUsd: 15 } as never); // >= limit 10

    const { res } = await invokeChat(chat());

    expect(res.statusCode).toBe(403);
    expect((res.jsonBody as any).error.code).toBe("budget_exceeded");
    expect(mockedExec).not.toHaveBeenCalled();
    expect(mockedRecordAction).toHaveBeenCalledWith(expect.objectContaining({ action: "request_blocked" }));
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "error", budgetAction: "request_blocked" }),
    );
  });

  it("allows an under-budget request and records spend on success", async () => {
    mockedBudget.mockResolvedValue(budget({ monthlyLimitUsd: 100 }));
    mockedSpend.mockResolvedValue({ spendUsd: 5 } as never); // under limit

    const { res } = await invokeChat(chat());

    expect(res.statusCode).toBe(200);
    expect(mockedExec).toHaveBeenCalled();
    expect(mockedRecordSpend).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: "org_1", costUsd: 0.0042 }),
    );
  });
});

describe("budget — fallback_model", () => {
  it("reroutes an over-budget request to the configured cheaper model", async () => {
    mockedBudget.mockResolvedValue(
      budget({
        enforcementPolicy: "fallback_model",
        fallbackProvider: "anthropic",
        fallbackModel: "claude-3-5-haiku",
      }),
    );
    mockedSpend.mockResolvedValue({ spendUsd: 15 } as never);
    mockedResolveFallback.mockResolvedValue({ provider: "anthropic", model: "claude-3-5-haiku" } as never);

    const { res } = await invokeChat(chat());

    expect(res.statusCode).toBe(200);
    // The attempt list was built from the budget-pinned model + provider.
    const attempts = mockedExec.mock.calls[0][0].attempts;
    expect(attempts[0]).toMatchObject({ provider: "anthropic", model: "claude-3-5-haiku" });
    expect(mockedRecordAction).toHaveBeenCalledWith(expect.objectContaining({ action: "fallback_applied" }));
    expect(mockedLog).toHaveBeenCalledWith(expect.objectContaining({ budgetAction: "fallback_applied" }));
  });
});

describe("budget — notify_only", () => {
  it("allows an over-budget request through unchanged", async () => {
    mockedBudget.mockResolvedValue(budget({ enforcementPolicy: "notify_only" }));
    mockedSpend.mockResolvedValue({ spendUsd: 15 } as never);

    const { res } = await invokeChat(chat());

    expect(res.statusCode).toBe(200);
    expect(mockedExec).toHaveBeenCalled();
    expect(mockedRecordAction).not.toHaveBeenCalled();
    expect(mockedLog).toHaveBeenCalledWith(expect.objectContaining({ status: "ok", budgetPolicy: "notify_only" }));
  });
});
