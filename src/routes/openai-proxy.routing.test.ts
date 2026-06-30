import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeChat } from "../test-helpers/proxy-handler";

// Intelligent routing (V2), exercised through the handler-level harness. The
// routing ENGINE runs for real (resolveRoute + the catalog ranking); only its DB
// seams are mocked. selectAdapter stays REAL so the attempt list is built from
// the actually-resolved model. This asserts the ROUTE's routing wiring:
//   - `model: "auto"` + metadata.feature → the org's Feature Routing Policy
//     resolves a concrete provider/model on the attempt list,
//   - the routing block surfaced to the caller (top-level for non-streaming,
//     inside gateway_metadata for streaming),
//   - routingGoal/routingReason threaded into the terminal log row,
//   - a concrete model leaving the response byte-for-byte unchanged.

vi.mock("../services/org-settings.service", () => ({
  getOrgLogPayloads: vi.fn().mockResolvedValue(false),
  getConfiguredProviders: vi.fn().mockResolvedValue(["openai", "anthropic"]),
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
vi.mock("../services/feature-policies.service", () => ({
  getActivePolicies: vi.fn().mockResolvedValue([]),
}));
vi.mock("../services/routing-metrics.service", () => ({
  getRoutingMetrics: vi.fn().mockResolvedValue(new Map()),
}));
vi.mock("../services/pricing.service", () => ({ getModelPricingSync: vi.fn() }));
vi.mock("../lib/pricing", () => ({ calculateCostUsd: vi.fn() }));
vi.mock("../logging/request-log", () => ({ logRequestInBackground: vi.fn() }));
vi.mock("../lib/fallback", async (importActual) => {
  const actual = await importActual<typeof import("../lib/fallback")>();
  return { ...actual, executeWithFallback: vi.fn() };
});

import { getActivePolicies } from "../services/feature-policies.service";
import { getModelPricingSync } from "../services/pricing.service";
import { calculateCostUsd } from "../lib/pricing";
import { logRequestInBackground } from "../logging/request-log";
import { executeWithFallback } from "../lib/fallback";
import { anthropicAdapter } from "../providers/anthropic.adapter";
import { openaiAdapter } from "../providers/openai.adapter";

const mockedPolicies = vi.mocked(getActivePolicies);
const mockedPricing = vi.mocked(getModelPricingSync);
const mockedCost = vi.mocked(calculateCostUsd);
const mockedLog = vi.mocked(logRequestInBackground);
const mockedExec = vi.mocked(executeWithFallback);

// Price map for the catalog cost score. gpt-5.4-nano is the global cheapest.
const COST: Record<string, [number, number]> = {
  "gpt-5.5": [5e-6, 15e-6],
  "gpt-5.4": [3e-6, 9e-6],
  "gpt-5.4-mini": [0.6e-6, 1.8e-6],
  "gpt-5.4-nano": [0.15e-6, 0.45e-6],
  "gpt-4o": [2.5e-6, 10e-6],
  "gpt-4o-mini": [0.15e-6, 0.6e-6],
  o3: [10e-6, 40e-6],
  "o4-mini": [1.1e-6, 4.4e-6],
  "claude-opus-4-8": [15e-6, 75e-6],
  "claude-sonnet-4-6": [3e-6, 15e-6],
  "claude-haiku-4-5": [0.8e-6, 4e-6],
  "claude-fable-5": [5e-6, 25e-6],
};

const policy = (over: Record<string, unknown> = {}) => ({
  id: "p1",
  feature: "chat",
  is_default: false,
  goal: "balanced",
  required_capabilities: [],
  preferred_providers: [],
  preferred_models: [],
  input_token: null,
  enabled: true,
  created_at: "",
  updated_at: "",
  ...over,
});

function jsonUpstream(model: string): Response {
  return new Response(
    JSON.stringify({
      id: "c1",
      choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

beforeEach(() => {
  mockedCost.mockResolvedValue(0.0042);
  mockedPolicies.mockResolvedValue([]);
  mockedPricing.mockImplementation((model: string) => {
    const c = COST[model];
    if (!c) return null;
    return { model_name: model, input_cost_per_token: c[0], output_cost_per_token: c[1] } as never;
  });
});
afterEach(() => vi.clearAllMocks());

const auto = (extra: Record<string, unknown> = {}) => ({
  model: "auto",
  messages: [{ role: "user", content: "hi" }],
  ...extra,
});

describe("intelligent routing — non-streaming", () => {
  it("resolves model:auto via the feature policy and surfaces the routing block", async () => {
    mockedPolicies.mockResolvedValue([policy({ feature: "chat", goal: "cheapest" }) as never]);
    mockedExec.mockResolvedValue({
      kind: "response",
      adapter: openaiAdapter,
      providerModel: "gpt-5.4-nano",
      upstream: jsonUpstream("gpt-5.4-nano"),
    });

    const { res } = await invokeChat(auto({ metadata: { feature: "chat" } }));

    expect(res.statusCode).toBe(200);
    // The attempt list was built from the resolved concrete model, not "auto".
    const attempts = mockedExec.mock.calls[0][0].attempts;
    expect(attempts[0]).toMatchObject({ provider: "openai", model: "gpt-5.4-nano" });
    // Routing decision surfaced to the caller.
    const routing = (res.jsonBody as any).routing;
    expect(routing).toMatchObject({
      requested_model: "auto",
      resolved_provider: "openai",
      resolved_model: "gpt-5.4-nano",
      goal: "cheapest",
    });
    // ...and threaded into the terminal log row.
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ requestedModel: "auto", routingGoal: "cheapest" }),
    );
  });

  it("uses the default policy when no feature is provided", async () => {
    mockedPolicies.mockResolvedValue([
      policy({ id: "pd", feature: null, is_default: true, goal: "best_quality" }) as never,
    ]);
    mockedExec.mockResolvedValue({
      kind: "response",
      adapter: openaiAdapter,
      providerModel: "gpt-5.5",
      upstream: jsonUpstream("gpt-5.5"),
    });

    const { res } = await invokeChat(auto());

    const attempts = mockedExec.mock.calls[0][0].attempts;
    expect(attempts[0]).toMatchObject({ provider: "openai", model: "gpt-5.5" });
    expect((res.jsonBody as any).routing.goal).toBe("best_quality");
  });

  it("pins a model via the policy's input-token rule (overrides goal)", async () => {
    mockedPolicies.mockResolvedValue([
      policy({
        feature: "code",
        goal: "cheapest",
        input_token: {
          operator: "gt",
          value: 5,
          action: { model: "claude-sonnet-4-6", provider: "anthropic" },
        },
      }) as never,
    ]);
    mockedExec.mockResolvedValue({
      kind: "response",
      adapter: anthropicAdapter,
      providerModel: "claude-sonnet-4-6",
      upstream: jsonUpstream("claude-sonnet-4-6"),
    });

    const { res } = await invokeChat(auto({ metadata: { feature: "code" } }));

    const attempts = mockedExec.mock.calls[0][0].attempts;
    expect(attempts[0]).toMatchObject({ provider: "anthropic", model: "claude-sonnet-4-6" });
    expect((res.jsonBody as any).routing.resolved_model).toBe("claude-sonnet-4-6");
    expect((res.jsonBody as any).routing.goal).toBe("input_token");
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ routingGoal: "input_token" }),
    );
  });

  it("leaves a concrete model untouched (no routing block, no routing log fields)", async () => {
    mockedExec.mockResolvedValue({
      kind: "response",
      adapter: openaiAdapter,
      providerModel: "gpt-4o",
      upstream: jsonUpstream("gpt-4o"),
    });

    const { res } = await invokeChat({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect((res.jsonBody as any).routing).toBeUndefined();
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ requestedModel: "gpt-4o", routingGoal: undefined }),
    );
  });
});

describe("intelligent routing — streaming", () => {
  it("injects the routing block into the gateway_metadata SSE event", async () => {
    mockedPolicies.mockResolvedValue([policy({ feature: "chat", goal: "cheapest" }) as never]);
    const sse =
      `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n` +
      `data: [DONE]\n\n`;
    mockedExec.mockResolvedValue({
      kind: "response",
      adapter: openaiAdapter,
      providerModel: "gpt-5.4-nano",
      upstream: new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
    });

    const { res } = await invokeChat(auto({ stream: true, metadata: { feature: "chat" } }));

    expect(res.body).toContain("event: gateway_metadata");
    expect(res.body).toContain('"resolved_model":"gpt-5.4-nano"');
    expect(res.body).toContain('"requested_model":"auto"');
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ requestedModel: "auto", routingGoal: "cheapest" }),
    );
  });
});
