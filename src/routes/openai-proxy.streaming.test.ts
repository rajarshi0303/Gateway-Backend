import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getChatHandler, makeReq, makeRes, invokeChat } from "../test-helpers/proxy-handler";

// Streaming edge paths, through the handler-level harness:
//   1. Mid-stream client disconnect (clientGone) — surfaced by res.write()
//      returning false (a dead socket). The route aborts, cancels the reader,
//      suppresses gateway_metadata, logs status "error"/client_disconnect, and
//      does NOT record spend.
//   2. The streaming OUTPUT guardrail "detect" pass — bytes are already on the
//      wire, so the route can only reconstruct the assistant text from the
//      assembled SSE and run output guardrails in observe-only mode.
//
// Mock seams mirror the enforcement test (orchestrator + config getters + the
// guardrail engine + logging). selectAdapter stays real so passthrough vs
// translate streaming is driven by the genuine adapters.

vi.mock("../services/org-settings.service", () => ({
  getOrgLogPayloads: vi.fn().mockResolvedValue(false),
}));
vi.mock("../services/guardrails.service", () => ({ getActiveGuardrails: vi.fn() }));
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
  runUsageGuardrails: vi.fn(),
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
import { getActiveBudget, getCurrentPeriodSpend, recordSpendInBackground } from "../services/budget.service";
import { runOutputGuardrails, runSafetyGuardrails, runUsageGuardrails } from "../guardrails/engine";
import { logGuardrailViolationsInBackground } from "../logging/guardrail-violation-log";
import { calculateCostUsd } from "../lib/pricing";
import { logRequestInBackground } from "../logging/request-log";
import { executeWithFallback } from "../lib/fallback";
import { anthropicAdapter } from "../providers/anthropic.adapter";
import { openaiAdapter } from "../providers/openai.adapter";

const mockedGuardrails = vi.mocked(getActiveGuardrails);
const mockedBudget = vi.mocked(getActiveBudget);
const mockedSpend = vi.mocked(getCurrentPeriodSpend);
const mockedRecordSpend = vi.mocked(recordSpendInBackground);
const mockedSafety = vi.mocked(runSafetyGuardrails);
const mockedUsage = vi.mocked(runUsageGuardrails);
const mockedOutput = vi.mocked(runOutputGuardrails);
const mockedViolationLog = vi.mocked(logGuardrailViolationsInBackground);
const mockedCost = vi.mocked(calculateCostUsd);
const mockedLog = vi.mocked(logRequestInBackground);
const mockedExec = vi.mocked(executeWithFallback);

function streamResponse(sse: string): Response {
  return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
}
const OPENAI_SSE =
  `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n` +
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n` +
  `data: [DONE]\n\n`;
const ANTHROPIC_SSE =
  `data: ${JSON.stringify({ type: "message_start", message: { id: "m", model: "claude-3-5-sonnet", usage: { input_tokens: 8, output_tokens: 1 } } })}\n\n` +
  `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text" } })}\n\n` +
  `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } })}\n\n` +
  `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } })}\n\n` +
  `data: ${JSON.stringify({ type: "message_stop" })}\n\n`;

beforeEach(() => {
  mockedCost.mockResolvedValue(0.0042);
  // Engine defaults: pass-through (these only matter when guardrails are on).
  mockedSafety.mockImplementation((_c, ctx: any) => Promise.resolve({ blocked: false, violations: [], content: ctx.content }));
  mockedUsage.mockImplementation((_c, ctx: any) => Promise.resolve({ blocked: false, violations: [], content: ctx.content }));
  mockedOutput.mockImplementation((_c, ctx: any) => Promise.resolve({ blocked: false, violations: [], text: ctx.text }));
  mockedGuardrails.mockResolvedValue(null);
  mockedBudget.mockResolvedValue(null);
});
afterEach(() => vi.clearAllMocks());

const stream = (model: string) => ({ model, stream: true, messages: [{ role: "user", content: "hi" }] });

// ---- Mid-stream client disconnect -----------------------------------------

describe("streaming — client disconnect mid-stream", () => {
  it("passthrough: a failed write trips clientGone, suppresses gateway_metadata, logs client_disconnect", async () => {
    mockedExec.mockResolvedValue({
      kind: "response",
      adapter: openaiAdapter,
      providerModel: "gpt-4o",
      upstream: streamResponse(OPENAI_SSE),
    });

    // First write (the first raw SSE chunk) returns false → client gone.
    const req = makeReq(stream("gpt-4o"));
    const res = makeRes({ failWriteAfter: 0 });
    await getChatHandler()(req as never, res as never, () => {});

    // The disconnect happened before [DONE], so no gateway_metadata was emitted.
    expect(res.body).not.toContain("event: gateway_metadata");
    expect(res.writableEnded).toBe(true);
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        errorType: "client_disconnect",
        errorMessage: "client_disconnected",
      }),
    );
  });

  it("translate: a failed write trips clientGone and logs client_disconnect", async () => {
    mockedExec.mockResolvedValue({
      kind: "response",
      adapter: anthropicAdapter,
      providerModel: "claude-3-5-sonnet",
      upstream: streamResponse(ANTHROPIC_SSE),
    });

    const req = makeReq(stream("claude-3-5-sonnet"));
    const res = makeRes({ failWriteAfter: 0 });
    await getChatHandler()(req as never, res as never, () => {});

    expect(res.writableEnded).toBe(true);
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "error", errorType: "client_disconnect" }),
    );
  });

  it("does NOT record budget spend when the client disconnects mid-stream", async () => {
    mockedBudget.mockResolvedValue({
      monthlyLimitUsd: 100,
      enforcementPolicy: "notify_only",
      alertThresholds: [80],
      fallbackProvider: null,
      fallbackModel: null,
    });
    mockedSpend.mockResolvedValue({ spendUsd: 5 } as never);
    mockedExec.mockResolvedValue({
      kind: "response",
      adapter: openaiAdapter,
      providerModel: "gpt-4o",
      upstream: streamResponse(OPENAI_SSE),
    });

    const req = makeReq(stream("gpt-4o"));
    const res = makeRes({ failWriteAfter: 0 });
    await getChatHandler()(req as never, res as never, () => {});

    expect(mockedRecordSpend).not.toHaveBeenCalled();
  });
});

// ---- Streaming output guardrail (detect-only) ------------------------------

describe("streaming — output guardrail detect pass", () => {
  it("reconstructs the assistant text and runs output guardrails in streaming mode", async () => {
    mockedGuardrails.mockResolvedValue({ pii: { action: "block" } } as never);
    mockedExec.mockResolvedValue({
      kind: "response",
      adapter: openaiAdapter,
      providerModel: "gpt-4o",
      upstream: streamResponse(OPENAI_SSE),
    });

    const { res } = await invokeChat(stream("gpt-4o"));

    // Bytes streamed normally; the stream completed (gateway_metadata appended).
    expect(res.body).toContain('"content":"hi"');
    expect(res.body).toContain("event: gateway_metadata");
    // Output guardrail ran in observe-only mode on the reconstructed text.
    expect(mockedOutput).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ text: "hi", streaming: true }),
    );
    // Detect-only: the response is still a normal success row.
    expect(mockedLog).toHaveBeenCalledWith(expect.objectContaining({ status: "ok" }));
  });

  it("logs violations surfaced by the streaming output guardrail", async () => {
    mockedGuardrails.mockResolvedValue({ pii: { action: "block" } } as never);
    mockedOutput.mockResolvedValue({
      blocked: false, // streams can only detect, never block
      violations: [{ guardrailType: "pii", phase: "output", action: "detect", reason: "ssn in response" }],
      text: "hi",
    });
    mockedExec.mockResolvedValue({
      kind: "response",
      adapter: openaiAdapter,
      providerModel: "gpt-4o",
      upstream: streamResponse(OPENAI_SSE),
    });

    const { res } = await invokeChat(stream("gpt-4o"));

    expect(res.body).toContain('"content":"hi"'); // bytes already delivered
    expect(mockedViolationLog).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai",
        model: "gpt-4o",
        violations: expect.arrayContaining([
          expect.objectContaining({ guardrailType: "pii", phase: "output" }),
        ]),
      }),
    );
  });

  it("does not accumulate or inspect the stream when no output guardrail is active", async () => {
    // guardrails === null (default) → outputGuardrailsActive false.
    mockedExec.mockResolvedValue({
      kind: "response",
      adapter: openaiAdapter,
      providerModel: "gpt-4o",
      upstream: streamResponse(OPENAI_SSE),
    });

    await invokeChat(stream("gpt-4o"));

    expect(mockedOutput).not.toHaveBeenCalled();
    expect(mockedViolationLog).not.toHaveBeenCalled();
  });
});
