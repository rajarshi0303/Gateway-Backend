import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Request } from "express";
import { getRouteHandler, makeReq, makeRes } from "../test-helpers/proxy-handler";

// POST /openai/v1/responses (+ the sub-resource retrieve/cancel/delete proxies).
// OpenAI-only passthrough to OpenAI's Responses API: no translation, no fallback
// chain — fetchWithRetry is the upstream seam. selectAdapter, the Responses
// builders, and normalizeResponsesUsage stay real (model resolution + usage
// shaping run for real). Guardrails/budget config getters and the guardrail
// engine are mocked; cost + background logging are stubbed.

vi.mock("../services/provider-keys.service", () => ({
  getDecryptedProviderKey: vi.fn(),
}));
vi.mock("../services/org-settings.service", () => ({
  getOrgLogPayloads: vi.fn().mockResolvedValue(false),
}));
vi.mock("../services/guardrails.service", () => ({ getActiveGuardrails: vi.fn() }));
vi.mock("../guardrails/engine", () => ({
  runSafetyGuardrails: vi.fn(),
  runUsageGuardrails: vi.fn(),
  runOutputGuardrails: vi.fn(),
}));
vi.mock("../logging/guardrail-violation-log", () => ({
  logGuardrailViolationsInBackground: vi.fn(),
}));
vi.mock("../lib/fetch-retry", () => ({ fetchWithRetry: vi.fn() }));
vi.mock("../lib/pricing", () => ({ calculateCostUsd: vi.fn() }));
vi.mock("../logging/request-log", () => ({ logRequestInBackground: vi.fn() }));

import { getDecryptedProviderKey } from "../services/provider-keys.service";
import { getActiveGuardrails } from "../services/guardrails.service";
import { runSafetyGuardrails, runUsageGuardrails, runOutputGuardrails } from "../guardrails/engine";
import { logGuardrailViolationsInBackground } from "../logging/guardrail-violation-log";
import { fetchWithRetry } from "../lib/fetch-retry";
import { calculateCostUsd } from "../lib/pricing";
import { logRequestInBackground } from "../logging/request-log";
import responsesRouter from "./openai-responses.route";

const mockedKey = vi.mocked(getDecryptedProviderKey);
const mockedGuardrails = vi.mocked(getActiveGuardrails);
const mockedSafety = vi.mocked(runSafetyGuardrails);
const mockedUsage = vi.mocked(runUsageGuardrails);
const mockedOutput = vi.mocked(runOutputGuardrails);
const mockedViolationLog = vi.mocked(logGuardrailViolationsInBackground);
const mockedFetch = vi.mocked(fetchWithRetry);
const mockedCost = vi.mocked(calculateCostUsd);
const mockedLog = vi.mocked(logRequestInBackground);

const postHandler = getRouteHandler(responsesRouter, "POST", "/v1/responses");
const getSubHandler = getRouteHandler(responsesRouter, "GET", "/v1/responses/:id");
const cancelHandler = getRouteHandler(responsesRouter, "POST", "/v1/responses/:id/cancel");
const deleteHandler = getRouteHandler(responsesRouter, "DELETE", "/v1/responses/:id");

function jsonResponse(obj: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", ...headers },
  }) as never;
}
function sseResponse(sse: string, status = 200): Response {
  return new Response(sse, {
    status,
    headers: { "content-type": "text/event-stream" },
  }) as never;
}

// A well-formed Responses API result with usage.
const RESULT = {
  id: "resp_1",
  object: "response",
  model: "gpt-4o",
  output: [{ type: "message", content: [{ type: "output_text", text: "hello" }] }],
  usage: {
    input_tokens: 10,
    output_tokens: 5,
    total_tokens: 15,
    input_tokens_details: { cached_tokens: 2 },
    output_tokens_details: { reasoning_tokens: 0 },
  },
};
// A streaming Responses SSE: a text delta then a terminal completed event whose
// response.usage carries the token counts.
const RESULT_SSE =
  `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hello" })}\n\n` +
  `data: ${JSON.stringify({
    type: "response.completed",
    response: { usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
  })}\n\n` +
  `data: [DONE]\n\n`;

async function post(body: unknown) {
  const req = makeReq(body);
  const res = makeRes();
  await postHandler(req as never, res as never, () => {});
  return { req, res };
}
async function postStream(body: unknown, resOpts?: { failWriteAfter?: number }) {
  const req = makeReq(body);
  const res = makeRes(resOpts);
  await postHandler(req as never, res as never, () => {});
  return { req, res };
}

beforeEach(() => {
  mockedKey.mockResolvedValue("sk-test");
  mockedGuardrails.mockResolvedValue(null);
  mockedCost.mockResolvedValue(0.0042);
  mockedSafety.mockImplementation((_c, ctx: any) => Promise.resolve({ blocked: false, violations: [], content: ctx.content }));
  mockedUsage.mockImplementation((_c, ctx: any) => Promise.resolve({ blocked: false, violations: [], content: ctx.content }));
  mockedOutput.mockImplementation((_c, ctx: any) => Promise.resolve({ blocked: false, violations: [], text: ctx.text }));
});
afterEach(() => vi.clearAllMocks());

const input = (extra: Record<string, unknown> = {}) => ({
  model: "gpt-4o",
  input: "hi",
  ...extra,
});

// ---- Non-streaming -----------------------------------------------------------

describe("POST /v1/responses — non-streaming", () => {
  it("forwards the result and injects gateway-computed cost into usage", async () => {
    mockedFetch.mockResolvedValue(jsonResponse(RESULT));

    const { res } = await post(input());

    expect(res.statusCode).toBe(200);
    // The body is the upstream JSON, augmented with cost_usd on usage.
    expect((res.jsonBody as any).usage.cost_usd).toBe(0.0042);
    expect((res.jsonBody as any).id).toBe("resp_1");
    expect(res.headers["x-gateway-request-id"]).toMatch(/^req_/);
    // ok log row carries the normalized usage + cost.
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "ok",
        provider: "openai",
        model: "gpt-4o",
        inputTokens: 10,
        outputTokens: 5,
        cachedInputTokens: 2,
        costUsd: 0.0042,
      }),
    );
  });

  it("rejects an unknown model with 400 before any upstream call", async () => {
    const { res } = await post(input({ model: "totally-made-up" }));

    expect(res.statusCode).toBe(400);
    expect((res.jsonBody as any).error.code).toBe("unknown_model");
    expect(mockedFetch).not.toHaveBeenCalled();
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "error", errorMessage: expect.stringContaining("unknown_model") }),
    );
  });

  it("rejects a non-OpenAI model with 400 unsupported_provider, logged against the routed provider", async () => {
    const { res } = await post(input({ model: "anthropic/claude-sonnet-4-6" }));

    expect(res.statusCode).toBe(400);
    expect((res.jsonBody as any).error.code).toBe("unsupported_provider");
    expect(mockedFetch).not.toHaveBeenCalled();
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "error", provider: "anthropic" }),
    );
  });

  it("returns 400 when the org has no OpenAI key", async () => {
    mockedKey.mockResolvedValue(null);

    const { res } = await post(input());

    expect(res.statusCode).toBe(400);
    expect((res.jsonBody as any).error.code).toBe("missing_provider_key");
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it("forwards an upstream error verbatim and logs a classified error row", async () => {
    mockedFetch.mockResolvedValue(
      jsonResponse({ error: { message: "rate limited" } }, 429, { "retry-after": "30" }),
    );

    const { res } = await post(input());

    expect(res.statusCode).toBe(429);
    expect(res.body).toContain("rate limited");
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "error", errorType: "rate_limit", providerStatusCode: 429 }),
    );
  });
});

// ---- Streaming ---------------------------------------------------------------

describe("POST /v1/responses — streaming", () => {
  it("forwards raw SSE bytes and appends gateway_metadata after [DONE]", async () => {
    mockedFetch.mockResolvedValue(sseResponse(RESULT_SSE));

    const { res } = await postStream(input({ stream: true }));

    expect(res.body).toContain('"type":"response.output_text.delta"');
    expect(res.body).toContain("event: gateway_metadata");
    expect(res.body).toContain('"cost_usd":0.0042');
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ok", inputTokens: 10, outputTokens: 5, costUsd: 0.0042 }),
    );
  });

  it("trips client_disconnect when a write fails mid-stream and records no cost", async () => {
    mockedFetch.mockResolvedValue(sseResponse(RESULT_SSE));

    const { res } = await postStream(input({ stream: true }), { failWriteAfter: 0 });

    expect(res.body).not.toContain("event: gateway_metadata");
    expect(res.writableEnded).toBe(true);
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        errorType: "client_disconnect",
        errorMessage: "client_disconnected",
        costUsd: undefined,
      }),
    );
  });

  it("wraps an upstream error as a synthetic SSE event for streaming clients", async () => {
    mockedFetch.mockResolvedValue(jsonResponse({ error: { message: "boom" } }, 500));

    const { res } = await postStream(input({ stream: true }));

    expect(res.body).toContain("event: error");
    expect(res.body).toContain("data: [DONE]");
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "error", errorType: "upstream_error" }),
    );
  });
});

// ---- Guardrails --------------------------------------------------------------

describe("POST /v1/responses — guardrails", () => {
  it("blocks on a safety violation with 403 before any upstream call", async () => {
    mockedGuardrails.mockResolvedValue({ pii: { action: "block" } } as never);
    mockedSafety.mockResolvedValue({
      blocked: true,
      violations: [{ guardrailType: "pii", phase: "input", action: "block", reason: "ssn in input" }],
      content: "hi",
    } as never);

    const { res } = await post(input());

    expect(res.statusCode).toBe(403);
    expect((res.jsonBody as any).error.type).toBe("guardrail_blocked");
    expect(mockedFetch).not.toHaveBeenCalled();
    expect(mockedViolationLog).toHaveBeenCalled();
    // A safety block returns before reaching the request_logs write — the
    // structured logger records the failure, but no DB row is written.
    expect(mockedLog).not.toHaveBeenCalled();
  });

  it("blocks the response with 403 on a non-streaming output violation", async () => {
    mockedGuardrails.mockResolvedValue({ pii: { action: "block" } } as never);
    mockedOutput.mockResolvedValue({
      blocked: true,
      violations: [{ guardrailType: "pii", phase: "output", action: "block", reason: "ssn in response" }],
      text: "hello",
    } as never);
    mockedFetch.mockResolvedValue(jsonResponse(RESULT));

    const { res } = await post(input());

    expect(res.statusCode).toBe(403);
    expect((res.jsonBody as any).error.code).toBe("pii");
    // Output guardrails run AFTER the upstream call, so a row is still written
    // — billed (the tokens were spent) but http 403 / status ok.
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ok", costUsd: 0.0042 }),
    );
  });
});

// ---- Sub-resources (retrieve / cancel / delete) ------------------------------

describe("/v1/responses/:id sub-resources", () => {
  async function invokeSub(
    handler: (req: Request, res: any, next: () => void) => Promise<void>,
    extras: Partial<Request>,
  ) {
    const req = makeReq(undefined, undefined, { params: { id: "resp_1" }, originalUrl: "/openai/v1/responses/resp_1", ...extras } as Partial<Request>);
    const res = makeRes();
    await handler(req as never, res as never, () => {});
    return { req, res };
  }

  it("GET retrieve forwards JSON verbatim and logs an observability-only row (no tokens)", async () => {
    mockedFetch.mockResolvedValue(jsonResponse({ id: "resp_1", model: "gpt-4o", status: "completed" }));

    const { res } = await invokeSub(getSubHandler, {});

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('"completed"');
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ok", model: "gpt-4o", inputTokens: 0, outputTokens: 0 }),
    );
  });

  it("DELETE forwards the deletion result verbatim", async () => {
    mockedFetch.mockResolvedValue(jsonResponse({ id: "resp_1", deleted: true }));

    const { res } = await invokeSub(deleteHandler, {});

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('"deleted":true');
    // The DELETE method was forwarded upstream.
    expect(mockedFetch.mock.calls[0][1]).toMatchObject({ method: "DELETE" });
  });

  it("cancel forwards the POST upstream and logs ok", async () => {
    mockedFetch.mockResolvedValue(jsonResponse({ id: "resp_1", status: "cancelled" }));

    const { res } = await invokeSub(cancelHandler, {});

    expect(res.statusCode).toBe(200);
    expect(mockedFetch.mock.calls[0][1]).toMatchObject({ method: "POST" });
    expect(mockedLog).toHaveBeenCalledWith(expect.objectContaining({ status: "ok" }));
  });

  it("returns 400 when the org has no OpenAI key", async () => {
    mockedKey.mockResolvedValue(null);

    const { res } = await invokeSub(getSubHandler, {});

    expect(res.statusCode).toBe(400);
    expect((res.jsonBody as any).error.code).toBe("missing_provider_key");
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it("forwards a sub-resource upstream error verbatim", async () => {
    mockedFetch.mockResolvedValue(jsonResponse({ error: { message: "not found" } }, 404));

    const { res } = await invokeSub(getSubHandler, {});

    expect(res.statusCode).toBe(404);
    expect(res.body).toContain("not found");
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "error", errorType: "upstream_client_error", providerStatusCode: 404 }),
    );
  });
});
