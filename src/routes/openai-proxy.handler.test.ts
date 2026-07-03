import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getChatHandler, makeReq, makeRes, invokeChat } from "../test-helpers/proxy-handler";

// Handler-level harness: invoke the route's POST handler directly with synthetic
// req/res objects (NO supertest). Because we own `req`, we control the "close"
// event, so the route's AbortController only trips when WE decide. This unlocks
// the surfaces supertest can't reach — the streaming loop wiring and the
// abort-dependent error mappings (network→502, timeout→504, disconnect→499) —
// which the supertest harness spuriously aborts (see 19-testing.md).
//
// Same mock seams as openai-proxy.route.test.ts: the orchestrator is the upstream
// boundary; guardrails/budget are disabled; cost + background logging stubbed.

vi.mock("../services/org-settings.service", () => ({
  getOrgLogPayloads: vi.fn().mockResolvedValue(false),
}));
vi.mock("../services/guardrails.service", () => ({
  getActiveGuardrails: vi.fn().mockResolvedValue(null),
}));
vi.mock("../services/hallucination.service", () => ({
  getActiveHallucinationConfig: vi.fn().mockResolvedValue(null),
}));
vi.mock("../services/budget.service", () => ({
  getActiveBudget: vi.fn().mockResolvedValue(null),
  getCurrentPeriodSpend: vi.fn(),
  resolveBudgetFallback: vi.fn(),
  recordSpendInBackground: vi.fn(),
  recordBudgetActionInBackground: vi.fn(),
  currentPeriodStart: vi.fn(),
}));
vi.mock("../lib/pricing", () => ({ calculateCostUsd: vi.fn() }));
vi.mock("../logging/request-log", () => ({ logRequestInBackground: vi.fn() }));
vi.mock("../lib/fallback", async (importActual) => {
  const actual = await importActual<typeof import("../lib/fallback")>();
  return { ...actual, executeWithFallback: vi.fn() };
});

import { executeWithFallback } from "../lib/fallback";
import { calculateCostUsd } from "../lib/pricing";
import { logRequestInBackground } from "../logging/request-log";
import { anthropicAdapter } from "../providers/anthropic.adapter";
import { openaiAdapter } from "../providers/openai.adapter";
import { PerAttemptTimeoutError } from "./proxy-shared";

const mockedExec = vi.mocked(executeWithFallback);
const mockedCost = vi.mocked(calculateCostUsd);
const mockedLog = vi.mocked(logRequestInBackground);

// Alias the shared harness's invoke for this file's existing call sites.
const invoke = invokeChat;

function streamResponse(sse: string, status = 200): Response {
  // A real undici Response — .body is a web ReadableStream the route can read.
  return new Response(sse, { status, headers: { "content-type": "text/event-stream" } });
}

beforeEach(() => {
  mockedCost.mockResolvedValue(0.0042);
});
afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

// --- non-streaming success (harness sanity) -------------------------------

describe("handler — non-streaming success", () => {
  it("sends the completion with cost injected and sets the gateway request id header", async () => {
    mockedExec.mockResolvedValue({
      kind: "response",
      adapter: openaiAdapter,
      providerModel: "gpt-4o",
      upstream: new Response(
        JSON.stringify({
          id: "c1",
          choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    });

    const { res } = await invoke({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(res.statusCode).toBe(200);
    expect((res.jsonBody as any).usage.cost_usd).toBe(0.0042);
    expect(res.headers["x-gateway-request-id"]).toMatch(/^req_/);
    expect(mockedLog).toHaveBeenCalledWith(expect.objectContaining({ status: "ok" }));
  });
});

// --- streaming: passthrough (OpenAI) --------------------------------------

describe("handler — streaming passthrough (OpenAI)", () => {
  it("forwards raw bytes, observes usage, and appends a gateway_metadata event", async () => {
    const sse =
      `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n` +
      `data: [DONE]\n\n`;
    mockedExec.mockResolvedValue({
      kind: "response",
      adapter: openaiAdapter,
      providerModel: "gpt-4o",
      upstream: streamResponse(sse),
    });

    const { res } = await invoke({ model: "gpt-4o", stream: true, messages: [{ role: "user", content: "hi" }] });

    // Raw upstream content + [DONE] passed through verbatim.
    expect(res.body).toContain('"content":"hi"');
    expect(res.body).toContain("data: [DONE]");
    // gateway_metadata appended after [DONE] with the gateway-computed cost.
    expect(res.body).toContain("event: gateway_metadata");
    expect(res.body).toContain('"cost_usd":0.0042');
    expect(res.writableEnded).toBe(true);
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ok", provider: "openai", model: "gpt-4o", costUsd: 0.0042 }),
    );
  });
});

// --- streaming: translate (Anthropic) -------------------------------------

describe("handler — streaming translate (Anthropic)", () => {
  it("emits OpenAI-shaped SSE, injects gateway_metadata before [DONE], forces event-stream content-type", async () => {
    const sse =
      `data: ${JSON.stringify({ type: "message_start", message: { id: "m", model: "claude-3-5-sonnet", usage: { input_tokens: 8, output_tokens: 1 } } })}\n\n` +
      `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text" } })}\n\n` +
      `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } })}\n\n` +
      `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } })}\n\n` +
      `data: ${JSON.stringify({ type: "message_stop" })}\n\n`;
    mockedExec.mockResolvedValue({
      kind: "response",
      adapter: anthropicAdapter,
      providerModel: "claude-3-5-sonnet",
      upstream: streamResponse(sse),
    });

    const { res } = await invoke({
      model: "claude-3-5-sonnet",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });

    expect(res.headers["content-type"]).toBe("text/event-stream");
    // Translated assistant text chunk.
    expect(res.body).toContain('"content":"Hello"');
    // gateway_metadata is injected immediately BEFORE the terminal [DONE].
    const metaIdx = res.body.indexOf("event: gateway_metadata");
    const doneIdx = res.body.lastIndexOf("data: [DONE]");
    expect(metaIdx).toBeGreaterThan(-1);
    expect(metaIdx).toBeLessThan(doneIdx);
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ok", provider: "anthropic", model: "claude-3-5-sonnet" }),
    );
  });
});

// --- abort-dependent error mappings (the supertest-blind paths) -----------

describe("handler — error mappings", () => {
  it("maps a thrown network error to 502 gateway_error (no abort)", async () => {
    mockedExec.mockRejectedValue(new Error("ECONNREFUSED upstream"));

    const { res } = await invoke({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(res.statusCode).toBe(502);
    expect((res.jsonBody as any).error.type).toBe("gateway_error");
    expect((res.jsonBody as any).error.message).toContain("Upstream request failed");
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "error", errorType: "network_error" }),
    );
  });

  it("maps a PerAttemptTimeoutError to 504 (per-attempt timeout, chain exhausted)", async () => {
    mockedExec.mockRejectedValue(new PerAttemptTimeoutError("openai", "gpt-4o", 150_000));

    const { res } = await invoke({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(res.statusCode).toBe(504);
    expect((res.jsonBody as any).error.message).toContain("Per-attempt upstream timeout");
    expect(mockedLog).toHaveBeenCalledWith(expect.objectContaining({ status: "error", errorType: "timeout" }));
  });

  it("maps a client disconnect to 499 when the request closes before the failure", async () => {
    // Simulate the client dropping mid-flight: fire the request's "close" event
    // (the route's onClientClose aborts the controller), then the orchestrator
    // rejects. The route sees controller.signal.aborted && !timedOut → 499.
    mockedExec.mockImplementation((async (args: any) => {
      args.req.emit("close");
      throw new Error("aborted mid-flight");
    }) as never);

    const { res } = await invoke({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(res.statusCode).toBe(499);
    expect((res.jsonBody as any).error.message).toBe("Client closed request.");
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "error", errorType: "client_disconnect" }),
    );
  });

  it("maps a global timeout to 504 when the shared deadline fires", async () => {
    vi.useFakeTimers();
    // The orchestrator hangs until the global timeout aborts the controller.
    mockedExec.mockImplementation(
      ((args: any) =>
        new Promise((_resolve, reject) => {
          args.controller.signal.addEventListener("abort", () => reject(new Error("aborted by deadline")));
        })) as never,
    );

    const req = makeReq({ model: "gpt-4o", stream: false, messages: [{ role: "user", content: "hi" }], timeout: { totalMs: 1000 } });
    const res = makeRes();
    const done = getChatHandler()(req as never, res as never, () => {});
    await vi.advanceTimersByTimeAsync(1000); // trip the global deadline
    await done;

    expect(res.statusCode).toBe(504);
    expect((res.jsonBody as any).error.message).toContain("Upstream timeout after 1000ms");
    expect(mockedLog).toHaveBeenCalledWith(expect.objectContaining({ status: "error", errorType: "timeout" }));
  });
});
