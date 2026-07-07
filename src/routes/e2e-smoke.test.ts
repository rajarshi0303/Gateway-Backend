import type { Express } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestApp } from "../test-helpers/express-app";

// ===========================================================================
// Increment 12 — Mock HTTP End-to-End Smoke Tests.
//
// These drive a REAL HTTP request through the whole gateway stack via supertest
// + makeTestApp, mounted exactly as production does in src/index.ts:
//
//     app.use("/openai", requireGatewayAuth);   // real auth middleware
//     app.use("/openai", openaiProxyRouter);    // real chat route
//
// The ONLY external-provider boundary is the global `fetch` (fetchWithRetry →
// fetch). We stub it with vi.stubGlobal, so NO socket ever opens to OpenAI or
// Anthropic — every upstream response is a hand-built `Response`. The remaining
// network deps (Supabase, Clerk) are reached only through service functions,
// which we mock. Net effect: $0 API spend, 0 credits, 0 real provider calls.
//
// What stays REAL (the point of an E2E test): requireGatewayAuth, selectAdapter
// / the registry, buildAttemptList + executeWithFallback + fetchWithRetry +
// circuit-breaker, both provider adapters (request build / response parse /
// streaming), calculateCostUsd math, classifyUpstreamError, and the route's own
// response shaping. What's MOCKED: only the DB/Clerk-backed service functions
// and the background log writers.
//
// See documentation/19-testing.md ("Increment 12 — E2E smoke tests").
// ===========================================================================

// ── Mocked seams: DB/Clerk-backed services + background loggers only ────────
vi.mock("../services/gateway-keys.service", () => ({
  lookupGatewayKey: vi.fn(),
}));
vi.mock("../services/provider-keys.service", () => ({
  getDecryptedProviderKey: vi.fn(),
}));
// Keep calculateCostUsd (../lib/pricing) REAL — only its DB lookup is mocked, so
// the real cost arithmetic runs against deterministic rates.
vi.mock("../services/pricing.service", () => ({
  getModelPricing: vi.fn(),
  getModelPricingSync: vi.fn().mockReturnValue(null),
}));
vi.mock("../services/org-settings.service", () => ({
  getOrgLogPayloads: vi.fn().mockResolvedValue(false),
  getConfiguredProviders: vi.fn().mockResolvedValue([]),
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
  currentPeriodStart: vi.fn().mockReturnValue("2026-06-01"),
}));
vi.mock("../logging/request-log", () => ({ logRequestInBackground: vi.fn() }));
vi.mock("../logging/guardrail-violation-log", () => ({
  logGuardrailViolationsInBackground: vi.fn(),
}));
// Clerk session auth fallback (used only when there is no ag_live_ bearer token).
vi.mock("@clerk/express", () => ({ getAuth: vi.fn() }));
// Feature routing policies are read by the routing engine on a `model: "auto"`
// request. Empty → the engine uses the hardcoded balanced default.
vi.mock("../services/feature-policies.service", () => ({
  getActivePolicies: vi.fn().mockResolvedValue([]),
}));
vi.mock("../services/routing-metrics.service", () => ({
  getRoutingMetrics: vi.fn().mockResolvedValue(new Map()),
}));

import { getAuth } from "@clerk/express";
import { lookupGatewayKey } from "../services/gateway-keys.service";
import { getDecryptedProviderKey } from "../services/provider-keys.service";
import { getModelPricing } from "../services/pricing.service";
import { getActiveGuardrails } from "../services/guardrails.service";
import {
  getActiveBudget,
  getCurrentPeriodSpend,
  resolveBudgetFallback,
  recordBudgetActionInBackground,
} from "../services/budget.service";
import { getOrgLogPayloads, getConfiguredProviders } from "../services/org-settings.service";
import { getActivePolicies } from "../services/feature-policies.service";
import { logRequestInBackground } from "../logging/request-log";
import { logGuardrailViolationsInBackground } from "../logging/guardrail-violation-log";
import { recordSuccess } from "../lib/circuit-breaker";
import { requireGatewayAuth } from "../middleware/gateway-auth";
import proxyRouter from "./openai-proxy.route";
import responsesRouter from "./openai-responses.route";
import modelsRouter from "./openai-models.route";
import { getChatHandler, makeReq, makeRes } from "../test-helpers/proxy-handler";

const mockedAuth = vi.mocked(getAuth);
const mockedLookup = vi.mocked(lookupGatewayKey);
const mockedKey = vi.mocked(getDecryptedProviderKey);
const mockedPricing = vi.mocked(getModelPricing);
const mockedGuardrails = vi.mocked(getActiveGuardrails);
const mockedBudget = vi.mocked(getActiveBudget);
const mockedSpend = vi.mocked(getCurrentPeriodSpend);
const mockedFallback = vi.mocked(resolveBudgetFallback);
const mockedBudgetAction = vi.mocked(recordBudgetActionInBackground);
const mockedLogPayloads = vi.mocked(getOrgLogPayloads);
const mockedConfigured = vi.mocked(getConfiguredProviders);
const mockedPolicies = vi.mocked(getActivePolicies);
const mockedLog = vi.mocked(logRequestInBackground);
const mockedViolationLog = vi.mocked(logGuardrailViolationsInBackground);

const ANTHROPIC_MODEL = "claude-3-5-sonnet-20241022";
const GATEWAY_TOKEN = "ag_live_smoketest_token";

// Deterministic pricing row → real calculateCostUsd math. With these rates:
//   inputPer1K  = 0.0000025 * 1000 = 0.0025
//   outputPer1K = 0.00001   * 1000 = 0.01
// e.g. 1000 input + 500 output (no cache) → 0.0025 + 0.005 = 0.0075.
function pricingRow() {
  return {
    model_name: "x",
    provider: "x",
    mode: "chat",
    input_cost_per_token: 0.0000025,
    output_cost_per_token: 0.00001,
    cache_creation_input_token_cost: null,
    cache_read_input_token_cost: null,
    output_cost_per_reasoning_token: null,
    max_input_tokens: null,
    max_output_tokens: null,
    supports_prompt_caching: false,
    supports_reasoning: false,
  };
}

function openAICompletion(usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion",
      model: "gpt-4o",
      choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      usage,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function anthropicMessage(): Response {
  return new Response(
    JSON.stringify({
      id: "msg_1",
      model: ANTHROPIC_MODEL,
      content: [{ type: "text", text: "hi from claude" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

let app: Express;
let mockedFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockedFetch = vi.fn();
  vi.stubGlobal("fetch", mockedFetch);
  // Sensible defaults; individual tests override.
  mockedLookup.mockResolvedValue({ orgId: "org_smoke", keyId: "key_1" } as never);
  mockedKey.mockResolvedValue("sk-test");
  mockedPricing.mockResolvedValue(pricingRow() as never);
  // clearAllMocks() wipes call history but NOT implementations, so re-assert the
  // "feature off" defaults here — otherwise a per-test guardrail/budget override
  // leaks into later tests.
  mockedGuardrails.mockResolvedValue(null);
  mockedBudget.mockResolvedValue(null);
  mockedSpend.mockResolvedValue({ periodStart: "2026-06-01", spendUsd: 0, overBudget: false });
  mockedLogPayloads.mockResolvedValue(false);
  mockedConfigured.mockResolvedValue([]);
  mockedPolicies.mockResolvedValue([]);
  // Reset the per-provider circuit breaker so test order can't leak open state.
  recordSuccess("openai");
  recordSuccess("anthropic");

  // Mount the whole /openai surface as index.ts does: one auth middleware, then
  // the chat + responses + models routers.
  app = makeTestApp((a) => {
    a.use("/openai", requireGatewayAuth);
    a.use("/openai", proxyRouter);
    a.use("/openai", responsesRouter);
    a.use("/openai", modelsRouter);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function post(body: unknown, token: string | null = GATEWAY_TOKEN) {
  const req = request(app).post("/openai/v1/chat/completions");
  if (token) req.set("Authorization", `Bearer ${token}`);
  return req.send(body as object);
}

// ── 1. OpenAI non-streaming success ─────────────────────────────────────────
describe("E2E smoke — OpenAI non-streaming success", () => {
  it("runs the full stack and forwards to the real OpenAI URL with the org key", async () => {
    mockedFetch.mockResolvedValue(openAICompletion());

    const res = await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toBe("hi");
    // Gateway-computed cost injected into usage (real calculateCostUsd math).
    expect(typeof res.body.usage.cost_usd).toBe("number");
    expect(res.headers["x-gateway-request-id"]).toMatch(/^req_/);

    // The single upstream call targeted the hardcoded OpenAI host with Bearer key.
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockedFetch.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer sk-test" });

    // Terminal "ok" row logged with the same provider/model.
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ok", provider: "openai", model: "gpt-4o" }),
    );
  });
});

// ── 1b. Prompt-analytics metadata (persisted, never forwarded upstream) ──────
describe("E2E smoke — prompt-analytics metadata", () => {
  it("persists prompt_name/prompt_version to the log but strips them from the upstream body", async () => {
    mockedFetch.mockResolvedValue(openAICompletion());

    const res = await post({
      model: "gpt-4o",
      messages: [{ role: "user", content: "hi" }],
      metadata: { prompt_name: "Customer Support Bot", prompt_version: "v2" },
    });

    expect(res.status).toBe(200);

    // The upstream provider must never see the platform-only tags. Since these
    // were the only metadata keys, the field is dropped from the body entirely.
    const [, init] = mockedFetch.mock.calls[0];
    const upstreamBody = JSON.parse((init as RequestInit).body as string);
    expect(upstreamBody.metadata).toBeUndefined();

    // …but they ARE persisted to request_logs via the metadata jsonb column.
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "ok",
        metadata: expect.objectContaining({
          prompt_name: "Customer Support Bot",
          prompt_version: "v2",
        }),
      }),
    );
  });
});

// ── 2. Anthropic non-streaming success (cross-provider translation) ──────────
describe("E2E smoke — Anthropic non-streaming success", () => {
  it("translates an Anthropic response into OpenAI chat-completion shape", async () => {
    mockedFetch.mockResolvedValue(anthropicMessage());

    const res = await post({ model: ANTHROPIC_MODEL, messages: [{ role: "user", content: "hi" }] });

    expect(res.status).toBe(200);
    // Reshaped by the real anthropic adapter into OpenAI form.
    expect(res.body.object).toBe("chat.completion");
    expect(res.body.choices[0].message.content).toBe("hi from claude");
    expect(typeof res.body.usage.cost_usd).toBe("number");

    // Routed to the real Anthropic host via x-api-key (not Bearer).
    const [url, init] = mockedFetch.mock.calls[0];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect((init as RequestInit).headers).toMatchObject({ "x-api-key": "sk-test" });
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ok", provider: "anthropic" }),
    );
  });
});

// ── 3. OpenAI streaming success (handler harness — see note) ─────────────────
// Streaming goes through the handler-level harness, NOT supertest: supertest's
// request-stream auto-close trips the route's client-disconnect abort
// mid-stream (documented in openai-proxy.route.test.ts), which would suppress
// the gateway_metadata injection. The harness owns the AbortController, so the
// happy-path stream completes deterministically. fetch (and thus the real
// executeWithFallback → fetchWithRetry → passthrough streaming) stays real.
describe("E2E smoke — OpenAI streaming success", () => {
  it("forwards SSE chunks and injects gateway_metadata + cost after [DONE]", async () => {
    const sse =
      `data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":null}]}\n\n` +
      `data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n` +
      `data: [DONE]\n\n`;
    mockedFetch.mockResolvedValue(
      new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );

    const handler = getChatHandler();
    const req = makeReq({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }], stream: true });
    const res = makeRes();
    await handler(req as never, res as never, () => {});

    expect(res.headers["content-type"]).toBe("text/event-stream");
    expect(res.body).toContain("Hello");
    expect(res.body).toContain("[DONE]");
    // gateway_metadata is appended after [DONE] for passthrough streams.
    expect(res.body).toContain("event: gateway_metadata");
    expect(res.body).toContain("cost_usd");
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ok", provider: "openai" }),
    );
  });
});

// ── 4. Auth — invalid / revoked gateway key → 401 ───────────────────────────
describe("E2E smoke — auth", () => {
  it("rejects an unknown gateway key with 401 and never reaches a provider", async () => {
    mockedLookup.mockResolvedValue(null);

    const res = await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("Invalid or revoked API key.");
    expect(mockedFetch).not.toHaveBeenCalled();
  });
});

// ── 5. Missing provider key → 400 configuration_error (preflight) ────────────
describe("E2E smoke — preflight failures", () => {
  it("returns 400 configuration_error when the org has no provider key", async () => {
    mockedKey.mockResolvedValue(null);

    const res = await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(res.status).toBe(400);
    expect(res.body.error.type).toBe("configuration_error");
    expect(res.body.error.code).toBe("missing_provider_key");
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  // ── 6. Unknown model → 400 invalid_request_error (preflight) ──────────────
  it("returns 400 invalid_request_error for an unroutable model", async () => {
    const res = await post({ model: "made-up-model", messages: [{ role: "user", content: "hi" }] });

    expect(res.status).toBe(400);
    expect(res.body.error.type).toBe("invalid_request_error");
    expect(res.body.error.code).toBe("unknown_model");
    expect(mockedFetch).not.toHaveBeenCalled();
  });
});

// ── 7. Upstream error forwarded verbatim ────────────────────────────────────
describe("E2E smoke — upstream error", () => {
  it("forwards an OpenAI 401 (bad key) verbatim and logs an error row", async () => {
    mockedFetch.mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "Invalid API key" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(res.status).toBe(401);
    expect(res.text).toContain("Invalid API key");
    expect(mockedLog).toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
  });
});

// ── 8. Provider fallback: primary 429 → fallback target 200 ─────────────────
describe("E2E smoke — provider fallback", () => {
  it("fails over from a 429 primary to a healthy fallback target", async () => {
    // maxAttempts:1 → no fetch-retry backoff timers; executeWithFallback fails
    // over immediately on the 429 (a fallback-eligible status).
    mockedFetch
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(anthropicMessage());

    const res = await post({
      model: "gpt-4o",
      messages: [{ role: "user", content: "hi" }],
      fallback: { enabled: true, targets: [{ provider: "anthropic", model: ANTHROPIC_MODEL }] },
      retry: { maxAttempts: 1 },
    });

    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toBe("hi from claude");
    // Two upstream calls: the failed primary + the successful fallback.
    expect(mockedFetch).toHaveBeenCalledTimes(2);
    expect(mockedFetch.mock.calls[0][0]).toBe("https://api.openai.com/v1/chat/completions");
    expect(mockedFetch.mock.calls[1][0]).toBe("https://api.anthropic.com/v1/messages");
    // One intermediate error row (the 429 failover) + one terminal ok row.
    expect(mockedLog).toHaveBeenCalledWith(expect.objectContaining({ status: "error", provider: "openai" }));
    expect(mockedLog).toHaveBeenCalledWith(expect.objectContaining({ status: "ok", provider: "anthropic" }));
  });
});

// ── 9. Safety guardrail block → 403 (real engine) ───────────────────────────
describe("E2E smoke — guardrails", () => {
  it("blocks on a keyword guardrail with 403 and never reaches a provider", async () => {
    mockedGuardrails.mockResolvedValue({
      keyword_blocking: { action: "block", keywords: ["forbidden"] },
    } as never);

    const res = await post({
      model: "gpt-4o",
      messages: [{ role: "user", content: "this contains a forbidden word" }],
    });

    expect(res.status).toBe(403);
    expect(res.body.error.type).toBe("guardrail_blocked");
    expect(res.body.error.code).toBe("keyword_blocking");
    expect(mockedFetch).not.toHaveBeenCalled();
    // Violation logged; no request_logs row on the safety-block path.
    expect(mockedViolationLog).toHaveBeenCalled();
    expect(mockedLog).not.toHaveBeenCalled();
  });
});

// ── 10. Budget hard-stop → 403 budget_exceeded ──────────────────────────────
describe("E2E smoke — budget enforcement", () => {
  it("hard-stops an over-budget org with 403 before any provider call", async () => {
    mockedBudget.mockResolvedValue({
      monthlyLimitUsd: 10,
      enforcementPolicy: "hard_stop",
      alertThresholds: [100],
      fallbackProvider: null,
      fallbackModel: null,
    } as never);
    mockedSpend.mockResolvedValue({ periodStart: "2026-06-01", spendUsd: 20, overBudget: true });

    const res = await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(res.status).toBe(403);
    expect(res.body.error.type).toBe("budget_exceeded");
    expect(mockedFetch).not.toHaveBeenCalled();
  });
});

// ── 11. Cost correctness end-to-end ─────────────────────────────────────────
describe("E2E smoke — cost calculation", () => {
  it("computes usage.cost_usd from real pricing math and logs the same value", async () => {
    // 1000 input + 500 output, no cache → 0.0025 + 0.005 = 0.0075.
    mockedFetch.mockResolvedValue(
      openAICompletion({ prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 }),
    );

    const res = await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(res.status).toBe(200);
    expect(res.body.usage.cost_usd).toBe(0.0075);
    expect(mockedLog).toHaveBeenCalledWith(expect.objectContaining({ status: "ok", costUsd: 0.0075 }));
  });
});

// ===========================================================================
// Extended coverage — additional features exercised through the full app.
// ===========================================================================

// ── 12. Clerk session auth (no gateway key) ─────────────────────────────────
describe("E2E smoke — Clerk session auth", () => {
  it("authenticates a Clerk session (no bearer token) and proxies the request", async () => {
    mockedAuth.mockReturnValue({ userId: "user_x", orgId: "org_smoke", orgRole: "admin" } as never);
    mockedFetch.mockResolvedValue(openAICompletion());

    // No Authorization header → requireGatewayAuth falls back to the Clerk session.
    const res = await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }, null);

    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toBe("hi");
    expect(mockedLog).toHaveBeenCalledWith(expect.objectContaining({ status: "ok" }));
  });

  it("rejects an unauthenticated request (no key, no session) with 401", async () => {
    mockedAuth.mockReturnValue({ userId: null } as never);

    const res = await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }, null);

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("Unauthorized");
    expect(mockedFetch).not.toHaveBeenCalled();
  });
});

// ── 13. Intelligent routing (model: "auto") ─────────────────────────────────
describe("E2E smoke — intelligent routing", () => {
  it("resolves model:\"auto\" to a concrete provider and surfaces the routing block", async () => {
    // Constrain candidates to OpenAI so the routed provider is deterministic; the
    // real routing engine still picks the concrete model from the live catalog.
    mockedConfigured.mockResolvedValue(["openai"] as never);
    mockedFetch.mockResolvedValue(openAICompletion());

    const res = await post({ model: "auto", messages: [{ role: "user", content: "hi" }] });

    expect(res.status).toBe(200);
    expect(res.body.routing).toBeDefined();
    expect(res.body.routing.requested_model).toBe("auto");
    expect(res.body.routing.resolved_provider).toBe("openai");
    // The resolved (concrete) model is what reached the provider.
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedFetch.mock.calls[0][0]).toBe("https://api.openai.com/v1/chat/completions");
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ok", requestedModel: "auto" }),
    );
  });
});

// ── 14. Budget fallback_model rerouting ─────────────────────────────────────
describe("E2E smoke — budget fallback_model", () => {
  it("reroutes an over-budget org to the configured cheaper model and succeeds", async () => {
    mockedBudget.mockResolvedValue({
      monthlyLimitUsd: 10,
      enforcementPolicy: "fallback_model",
      alertThresholds: [100],
      fallbackProvider: "anthropic",
      fallbackModel: ANTHROPIC_MODEL,
    } as never);
    mockedSpend.mockResolvedValue({ periodStart: "2026-06-01", spendUsd: 50, overBudget: true });
    mockedFallback.mockResolvedValue({ provider: "anthropic", model: ANTHROPIC_MODEL });
    mockedFetch.mockResolvedValue(anthropicMessage());

    const res = await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(res.status).toBe(200);
    // The request was served by the budget-pinned fallback model, not gpt-4o.
    expect(res.body.choices[0].message.content).toBe("hi from claude");
    expect(mockedFetch.mock.calls[0][0]).toBe("https://api.anthropic.com/v1/messages");
    // The fallback action was audited.
    expect(mockedBudgetAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: "fallback_applied" }),
    );
  });
});

// ── 15. PII safety mask (real engine) ───────────────────────────────────────
describe("E2E smoke — PII safety mask", () => {
  it("masks PII in the request before forwarding it upstream", async () => {
    mockedGuardrails.mockResolvedValue({ pii: { action: "mask" } } as never);
    mockedFetch.mockResolvedValue(openAICompletion());

    const res = await post({
      model: "gpt-4o",
      messages: [{ role: "user", content: "email me at alice@example.com please" }],
    });

    expect(res.status).toBe(200);
    // The raw email never reached the provider — the forwarded body was masked.
    const forwardedBody = (mockedFetch.mock.calls[0][1] as RequestInit).body as string;
    expect(forwardedBody).not.toContain("alice@example.com");
    expect(mockedViolationLog).toHaveBeenCalled();
  });
});

// ── 16. Output guardrail block (non-streaming) ──────────────────────────────
describe("E2E smoke — output guardrail block", () => {
  it("blocks a PII-containing response with 403 but still logs a billed ok row", async () => {
    mockedGuardrails.mockResolvedValue({ pii: { action: "block" } } as never);
    // The upstream succeeded (and is billed) but its content leaks an email.
    mockedFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion",
          model: "gpt-4o",
          choices: [{ index: 0, message: { role: "assistant", content: "reach me at bob@example.com" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const res = await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(res.status).toBe(403);
    expect(res.body.error.type).toBe("guardrail_blocked");
    // Provider call happened and is billed → the row is "ok" with cost, even
    // though the body was withheld from the caller.
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedLog).toHaveBeenCalledWith(expect.objectContaining({ status: "ok" }));
  });
});

// ── 17. Rate-limit header forwarding ────────────────────────────────────────
describe("E2E smoke — rate-limit headers", () => {
  it("forwards upstream rate-limit + request-id headers to the client", async () => {
    mockedFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion",
          model: "gpt-4o",
          choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-request-id": "req_upstream_9",
            "x-ratelimit-remaining-requests": "42",
          },
        },
      ),
    );

    const res = await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(res.status).toBe(200);
    expect(res.headers["x-request-id"]).toBe("req_upstream_9");
    expect(res.headers["x-ratelimit-remaining-requests"]).toBe("42");
  });
});

// ── 18. Payload logging (opt-in) ────────────────────────────────────────────
describe("E2E smoke — payload logging", () => {
  it("captures request + response bodies on the log row when log_payloads is on", async () => {
    mockedLogPayloads.mockResolvedValue(true);
    mockedFetch.mockResolvedValue(openAICompletion());

    await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "ok",
        requestBody: expect.objectContaining({ model: "gpt-4o" }),
        responseBody: expect.objectContaining({ object: "chat.completion" }),
      }),
    );
  });
});

// ── 19-20. /v1/responses passthrough ────────────────────────────────────────
describe("E2E smoke — /v1/responses route", () => {
  function responsesUpstream(): Response {
    return new Response(
      JSON.stringify({
        id: "resp_1",
        object: "response",
        model: "gpt-4o",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] }],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  it("forwards a non-streaming Responses request and injects cost into usage", async () => {
    mockedFetch.mockResolvedValue(responsesUpstream());

    const res = await request(app)
      .post("/openai/v1/responses")
      .set("Authorization", `Bearer ${GATEWAY_TOKEN}`)
      .send({ model: "gpt-4o", input: "hello" });

    expect(res.status).toBe(200);
    expect(typeof res.body.usage.cost_usd).toBe("number");
    expect(mockedFetch.mock.calls[0][0]).toBe("https://api.openai.com/v1/responses");
    expect(mockedLog).toHaveBeenCalledWith(expect.objectContaining({ status: "ok", provider: "openai" }));
  });

  it("returns 400 missing_provider_key when the org has no OpenAI key", async () => {
    mockedKey.mockResolvedValue(null);

    const res = await request(app)
      .post("/openai/v1/responses")
      .set("Authorization", `Bearer ${GATEWAY_TOKEN}`)
      .send({ model: "gpt-4o", input: "hello" });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("missing_provider_key");
    expect(mockedFetch).not.toHaveBeenCalled();
  });
});

// ── 23. Response Score wiring ───────────────────────────────────────────────
// The scoring math lives in src/scoring/response-score.ts (unit-tested there);
// here we verify the route flags the terminal row so logRequest scores it — only
// on a delivered response, never on an errored one.
describe("E2E smoke — Response Score", () => {
  it("flags a delivered non-streaming response for scoring (scoreResponse: true)", async () => {
    mockedFetch.mockResolvedValue(openAICompletion());

    await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ok", scoreResponse: true }),
    );
  });

  it("does not flag an errored response for scoring", async () => {
    mockedFetch.mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "Invalid API key" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );

    await post({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    const errorEntry = mockedLog.mock.calls
      .map((c) => c[0])
      .find((e) => e.status === "error");
    expect(errorEntry).toBeDefined();
    expect(errorEntry?.scoreResponse).not.toBe(true);
  });
});

// ── 21-22. GET /v1/models passthrough ───────────────────────────────────────
describe("E2E smoke — /v1/models route", () => {
  it("forwards the upstream model list verbatim with a gateway request id", async () => {
    mockedFetch.mockResolvedValue(
      new Response(JSON.stringify({ object: "list", data: [{ id: "gpt-4o" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await request(app)
      .get("/openai/v1/models")
      .set("Authorization", `Bearer ${GATEWAY_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.text).toContain("gpt-4o");
    expect(res.headers["x-gateway-request-id"]).toMatch(/^req_/);
    expect(mockedFetch.mock.calls[0][0]).toBe("https://api.openai.com/v1/models");
  });

  it("returns 400 missing_provider_key when the org has no OpenAI key", async () => {
    mockedKey.mockResolvedValue(null);

    const res = await request(app)
      .get("/openai/v1/models")
      .set("Authorization", `Bearer ${GATEWAY_TOKEN}`);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("missing_provider_key");
    expect(mockedFetch).not.toHaveBeenCalled();
  });
});
