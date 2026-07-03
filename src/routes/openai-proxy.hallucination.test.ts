import type { Express } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestApp } from "../test-helpers/express-app";

// Hallucination Detection wiring in the chat proxy. Asserts the ROUTE's own
// decision + hand-off (sampling gate → background eval with prompt+completion),
// NOT the judge/DB internals (covered by hallucination/*.test.ts). Same mock
// seams as openai-proxy.route.test.ts: executeWithFallback is the upstream
// boundary; guardrails/budget off; cost + background log stubbed. The config
// getter and the background eval are the two hallucination seams.

vi.mock("../services/org-settings.service", () => ({
  getOrgLogPayloads: vi.fn().mockResolvedValue(false),
}));
vi.mock("../services/guardrails.service", () => ({
  getActiveGuardrails: vi.fn().mockResolvedValue(null),
}));
vi.mock("../services/budget.service", () => ({
  getActiveBudget: vi.fn().mockResolvedValue(null),
  getCurrentPeriodSpend: vi.fn(),
  resolveBudgetFallback: vi.fn(),
  recordSpendInBackground: vi.fn(),
  recordBudgetActionInBackground: vi.fn(),
  currentPeriodStart: vi.fn(),
}));
vi.mock("../services/hallucination.service", () => ({
  getActiveHallucinationConfig: vi.fn(),
}));
// Keep the real extract helpers; only stub the background hand-off.
vi.mock("../hallucination/evaluate", async (importActual) => {
  const actual = await importActual<typeof import("../hallucination/evaluate")>();
  return { ...actual, evaluateHallucinationInBackground: vi.fn() };
});
vi.mock("../lib/pricing", () => ({ calculateCostUsd: vi.fn() }));
vi.mock("../logging/request-log", () => ({ logRequestInBackground: vi.fn() }));
vi.mock("../lib/fallback", async (importActual) => {
  const actual = await importActual<typeof import("../lib/fallback")>();
  return { ...actual, executeWithFallback: vi.fn() };
});

import { executeWithFallback } from "../lib/fallback";
import { calculateCostUsd } from "../lib/pricing";
import { getActiveHallucinationConfig } from "../services/hallucination.service";
import { evaluateHallucinationInBackground } from "../hallucination/evaluate";
import { openaiAdapter } from "../providers/openai.adapter";
import proxyRouter from "./openai-proxy.route";

const mockedExec = vi.mocked(executeWithFallback);
const mockedCost = vi.mocked(calculateCostUsd);
const mockedConfig = vi.mocked(getActiveHallucinationConfig);
const mockedEval = vi.mocked(evaluateHallucinationInBackground);

function chatCompletionUpstream(content: string): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion",
      model: "gpt-4o",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

let app: Express;
beforeEach(() => {
  mockedCost.mockResolvedValue(0.0123);
  mockedExec.mockResolvedValue({
    kind: "response",
    adapter: openaiAdapter,
    providerModel: "gpt-4o",
    upstream: chatCompletionUpstream("Paris is the capital of France."),
  });
  app = makeTestApp((a) => {
    a.use((req, _res, next) => {
      req.gateway = { userId: "user_1", orgId: "org_1", orgRole: null, authType: "api_key" };
      next();
    });
    a.use("/openai", proxyRouter);
  });
});
afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

function post(body: unknown) {
  return request(app).post("/openai/v1/chat/completions").send(body);
}

const CHAT = {
  model: "gpt-4o",
  messages: [{ role: "user", content: "What is the capital of France?" }],
};

describe("hallucination detection — chat proxy wiring", () => {
  it("enqueues the background eval with prompt + completion when sampled", async () => {
    mockedConfig.mockResolvedValue({ enabled: true, sampleRate: 100 }); // 100% → always sampled

    const res = await post(CHAT);

    expect(res.status).toBe(200);
    // Response is unchanged by detection.
    expect(res.body.choices[0].message.content).toBe("Paris is the capital of France.");
    expect(mockedEval).toHaveBeenCalledTimes(1);
    const arg = mockedEval.mock.calls[0][0];
    expect(arg.orgId).toBe("org_1");
    expect(arg.prompt).toContain("What is the capital of France?");
    expect(arg.completion).toBe("Paris is the capital of France.");
    expect(arg.requestId).toMatch(/^req_/);
  });

  it("skips detection entirely when the feature is disabled (config null)", async () => {
    mockedConfig.mockResolvedValue(null);

    const res = await post(CHAT);

    expect(res.status).toBe(200);
    expect(mockedEval).not.toHaveBeenCalled();
  });

  it("skips detection when the request is not selected by sampling", async () => {
    mockedConfig.mockResolvedValue({ enabled: true, sampleRate: 1 }); // 1%
    // random*100 = 99 → not < 1 → not sampled.
    vi.spyOn(Math, "random").mockReturnValue(0.99);

    const res = await post(CHAT);

    expect(res.status).toBe(200);
    expect(mockedEval).not.toHaveBeenCalled();
  });

  it("samples at the low boundary when the dice roll falls under the rate", async () => {
    mockedConfig.mockResolvedValue({ enabled: true, sampleRate: 5 }); // 5%
    // random*100 = 4 → < 5 → sampled.
    vi.spyOn(Math, "random").mockReturnValue(0.04);

    const res = await post(CHAT);

    expect(res.status).toBe(200);
    expect(mockedEval).toHaveBeenCalledTimes(1);
  });
});
