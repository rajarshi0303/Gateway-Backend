import type { Express } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestApp } from "../test-helpers/express-app";

// Strategy: mock the orchestrator seam (executeWithFallback — it owns provider
// key fetch + upstream HTTP) while keeping the route's OWN post-fetch logic real
// (response parsing via the real openai adapter, cost injection, error mapping,
// response send). Config getters are disabled (guardrails/budget off) and the
// background log + cost calc are stubbed. Auth is injected directly into
// req.gateway (auth is mounted separately in index.ts, not by this router).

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

// Keep buildAttemptList / extractReliabilityConfig / pickProviderOverride real;
// only executeWithFallback is replaced.
vi.mock("../lib/fallback", async (importActual) => {
  const actual = await importActual<typeof import("../lib/fallback")>();
  return { ...actual, executeWithFallback: vi.fn() };
});

import { executeWithFallback } from "../lib/fallback";
import { calculateCostUsd } from "../lib/pricing";
import { logRequestInBackground } from "../logging/request-log";
import { openaiAdapter } from "../providers/openai.adapter";
import { ProviderValidationError } from "../providers/types";
import proxyRouter from "./openai-proxy.route";

const mockedExec = vi.mocked(executeWithFallback);
const mockedCost = vi.mocked(calculateCostUsd);
const mockedLog = vi.mocked(logRequestInBackground);

function chatCompletionUpstream(): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion",
      model: "gpt-4o",
      choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

let app: Express;
beforeEach(() => {
  mockedCost.mockResolvedValue(0.0123);
  app = makeTestApp((a) => {
    // Inject the gateway auth context the way the real /openai mount would.
    a.use((req, _res, next) => {
      req.gateway = { userId: "user_1", orgId: "org_1", orgRole: null, authType: "api_key" };
      next();
    });
    a.use("/openai", proxyRouter);
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

function post(body: unknown) {
  return request(app).post("/openai/v1/chat/completions").send(body);
}

describe("POST /openai/v1/chat/completions — non-streaming success", () => {
  it("returns the upstream completion with gateway cost injected into usage", async () => {
    mockedExec.mockResolvedValue({
      kind: "response",
      adapter: openaiAdapter,
      providerModel: "gpt-4o",
      upstream: chatCompletionUpstream(),
    });

    const res = await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toBe("hi");
    expect(res.body.usage.cost_usd).toBe(0.0123);
    // No intelligent routing for a concrete model → no routing block.
    expect(res.body.routing).toBeUndefined();
    expect(mockedCost).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openai", model: "gpt-4o", inputTokens: 10, outputTokens: 5 }),
    );
  });

  it("logs a terminal 'ok' row with the computed cost", async () => {
    mockedExec.mockResolvedValue({
      kind: "response",
      adapter: openaiAdapter,
      providerModel: "gpt-4o",
      upstream: chatCompletionUpstream(),
    });

    await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ok", provider: "openai", model: "gpt-4o", costUsd: 0.0123 }),
    );
  });
});

describe("POST /openai/v1/chat/completions — preflight failures", () => {
  it("maps a missing provider key to 400 configuration_error", async () => {
    mockedExec.mockResolvedValue({
      kind: "preflight",
      status: 400,
      code: "missing_provider_key",
      message: "No OpenAI provider key configured.",
      provider: "openai",
      model: "gpt-4o",
    });

    const res = await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(res.status).toBe(400);
    expect(res.body.error.type).toBe("configuration_error");
    expect(res.body.error.code).toBe("missing_provider_key");
  });

  it("maps an unknown-model preflight to 400 invalid_request_error", async () => {
    mockedExec.mockResolvedValue({
      kind: "preflight",
      status: 400,
      code: "unknown_model",
      message: "Unknown model.",
      provider: "",
      model: "made-up-model",
    });

    const res = await post({ model: "made-up-model", messages: [{ role: "user", content: "hi" }] });

    expect(res.status).toBe(400);
    expect(res.body.error.type).toBe("invalid_request_error");
    expect(res.body.error.code).toBe("unknown_model");
  });
});

describe("POST /openai/v1/chat/completions — error mapping", () => {
  it("forwards an upstream error response verbatim with its status", async () => {
    // Upstream HTTP error: the orchestrator returns a (non-ok) Response, so this
    // goes through the success branch (kind:"response") which does NOT inspect
    // the abort signal — reliable under supertest.
    mockedExec.mockResolvedValue({
      kind: "response",
      adapter: openaiAdapter,
      providerModel: "gpt-4o",
      upstream: new Response("upstream boom", { status: 502, headers: { "content-type": "text/plain" } }),
    });

    const res = await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(res.status).toBe(502);
    expect(res.text).toBe("upstream boom");
  });

  it("maps a thrown ProviderValidationError to 400 invalid_request_error", async () => {
    mockedExec.mockRejectedValue(new ProviderValidationError("messages required"));

    const res = await post({ model: "gpt-4o", messages: [] });

    // validationErr is the first branch of the route's status ternary, so the
    // 400 + type + code are deterministic. (The error *message* text is not
    // asserted: supertest's request-stream auto-close trips the route's
    // client-disconnect abort, which rewrites the message to "client_disconnected".
    // Thrown-exception mappings that depend on the abort signal — network→502,
    // timeout→504, disconnect→499 — are deferred to a handler-level unit test.)
    expect(res.status).toBe(400);
    expect(res.body.error.type).toBe("invalid_request_error");
    expect(res.body.error.code).toBe("invalid_request_error");
  });
});
