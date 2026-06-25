import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeChat } from "../test-helpers/proxy-handler";

// The ROUTE's cost-aware glue (openai-proxy.route.ts: the
// `costGuard?.cost_aware_routing` block). It only runs for `model: "auto"` and
// only when the org's max_cost_per_request guardrail opts in. resolveRoute and
// selectCostAwareModel are each unit-tested on their own; here they're MOCKED so
// the glue is isolated, while selectAdapter + buildAttemptList stay REAL so a
// swap genuinely reshapes the upstream attempt list. The guardrail engine is
// neutralized (pass-through) so the usage phase doesn't independently block.

vi.mock("../services/org-settings.service", () => ({
  getOrgLogPayloads: vi.fn().mockResolvedValue(false),
}));
vi.mock("../services/guardrails.service", () => ({ getActiveGuardrails: vi.fn() }));
vi.mock("../services/budget.service", () => ({
  getActiveBudget: vi.fn().mockResolvedValue(null),
  getCurrentPeriodSpend: vi.fn(),
  resolveBudgetFallback: vi.fn(),
  recordSpendInBackground: vi.fn(),
  recordBudgetActionInBackground: vi.fn(),
  currentPeriodStart: vi.fn(),
}));
vi.mock("../guardrails/engine", () => ({
  runSafetyGuardrails: vi.fn(),
  runUsageGuardrails: vi.fn(),
  runOutputGuardrails: vi.fn(),
}));
vi.mock("../logging/guardrail-violation-log", () => ({
  logGuardrailViolationsInBackground: vi.fn(),
}));
vi.mock("../routing/engine", () => ({ resolveRoute: vi.fn() }));
vi.mock("../routing/cost-aware", () => ({ selectCostAwareModel: vi.fn() }));
vi.mock("../lib/pricing", () => ({ calculateCostUsd: vi.fn() }));
vi.mock("../logging/request-log", () => ({ logRequestInBackground: vi.fn() }));
vi.mock("../lib/fallback", async (importActual) => {
  const actual = await importActual<typeof import("../lib/fallback")>();
  return { ...actual, executeWithFallback: vi.fn() };
});

import { getActiveGuardrails } from "../services/guardrails.service";
import { runOutputGuardrails, runSafetyGuardrails, runUsageGuardrails } from "../guardrails/engine";
import { resolveRoute } from "../routing/engine";
import { selectCostAwareModel } from "../routing/cost-aware";
import { calculateCostUsd } from "../lib/pricing";
import { logRequestInBackground } from "../logging/request-log";
import { executeWithFallback } from "../lib/fallback";
import { openaiAdapter } from "../providers/openai.adapter";

const mockedGuardrails = vi.mocked(getActiveGuardrails);
const mockedSafety = vi.mocked(runSafetyGuardrails);
const mockedUsage = vi.mocked(runUsageGuardrails);
const mockedOutput = vi.mocked(runOutputGuardrails);
const mockedResolveRoute = vi.mocked(resolveRoute);
const mockedCostAware = vi.mocked(selectCostAwareModel);
const mockedCost = vi.mocked(calculateCostUsd);
const mockedLog = vi.mocked(logRequestInBackground);
const mockedExec = vi.mocked(executeWithFallback);

function jsonUpstream(): Response {
  return new Response(
    JSON.stringify({
      id: "c1",
      choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

// Cost-aware opt-in guardrail config.
const costAwareGuard = (over: Record<string, unknown> = {}) =>
  ({
    max_cost_per_request: { cost_aware_routing: true, limit_usd: 0.01, candidates: ["claude-haiku-4-5"], ...over },
  }) as never;

beforeEach(() => {
  mockedCost.mockResolvedValue(0.0042);
  // Engine pass-through so the safety/usage/output phases never block.
  mockedSafety.mockImplementation((_c, ctx: any) => Promise.resolve({ blocked: false, violations: [], content: ctx.content }));
  mockedUsage.mockImplementation((_c, ctx: any) => Promise.resolve({ blocked: false, violations: [], content: ctx.content }));
  mockedOutput.mockImplementation((_c, ctx: any) => Promise.resolve({ blocked: false, violations: [], text: ctx.text }));
  // Routing picks an expensive OpenAI model by default.
  mockedResolveRoute.mockResolvedValue({
    provider: "openai",
    model: "gpt-5.5",
    goal: "best_quality",
    reason: "highest quality score (97)",
  });
  // Cost-aware leaves it unchanged by default; each test overrides as needed.
  mockedCostAware.mockResolvedValue({ provider: "openai", model: "gpt-5.5", changed: false, reason: "" });
  mockedExec.mockResolvedValue({
    kind: "response",
    adapter: openaiAdapter,
    providerModel: "gpt-5.5",
    upstream: jsonUpstream(),
  });
});
afterEach(() => vi.clearAllMocks());

const auto = (extra: Record<string, unknown> = {}) => ({
  model: "auto",
  messages: [{ role: "user", content: "hi" }],
  ...extra,
});

describe("cost-aware routing glue", () => {
  it("re-pins the model when cost-aware routing returns a cheaper swap", async () => {
    mockedGuardrails.mockResolvedValue(costAwareGuard());
    mockedCostAware.mockResolvedValue({
      provider: "anthropic",
      model: "claude-haiku-4-5",
      changed: true,
      reason: "cost-aware: switched gpt-5.5 → claude-haiku-4-5",
    });

    const { res } = await invokeChat(auto({ routing: { goal: "best_quality" } }));

    // Called with the routed selection + the guardrail's limit/candidates.
    expect(mockedCostAware).toHaveBeenCalledWith(
      expect.objectContaining({
        selected: { provider: "openai", model: "gpt-5.5" },
        limitUsd: 0.01,
        candidates: ["claude-haiku-4-5"],
      }),
    );
    // The swap reshaped the (real) attempt list to the cheaper provider/model.
    const attempts = mockedExec.mock.calls[0][0].attempts;
    expect(attempts[0]).toMatchObject({ provider: "anthropic", model: "claude-haiku-4-5" });
    // Surfaced to the caller and appended to the routing reason.
    const routing = (res.jsonBody as any).routing;
    expect(routing.resolved_provider).toBe("anthropic");
    expect(routing.resolved_model).toBe("claude-haiku-4-5");
    expect(routing.reason).toContain("cost-aware");
    expect(mockedLog).toHaveBeenCalledWith(
      expect.objectContaining({ routingReason: expect.stringContaining("cost-aware") }),
    );
  });

  it("keeps the routed model when cost-aware routing returns no change", async () => {
    mockedGuardrails.mockResolvedValue(costAwareGuard());
    // default mockedCostAware → changed:false

    const { res } = await invokeChat(auto({ routing: { goal: "best_quality" } }));

    expect(mockedCostAware).toHaveBeenCalledTimes(1);
    const attempts = mockedExec.mock.calls[0][0].attempts;
    expect(attempts[0]).toMatchObject({ provider: "openai", model: "gpt-5.5" });
    expect((res.jsonBody as any).routing.resolved_model).toBe("gpt-5.5");
  });

  it("does not run cost-aware routing when the guardrail opt-in is off", async () => {
    mockedGuardrails.mockResolvedValue(costAwareGuard({ cost_aware_routing: false }));

    await invokeChat(auto({ routing: { goal: "best_quality" } }));

    expect(mockedCostAware).not.toHaveBeenCalled();
  });

  it("does not run cost-aware routing when no max_cost_per_request guardrail is set", async () => {
    mockedGuardrails.mockResolvedValue({ pii: { action: "mask" } } as never);

    await invokeChat(auto({ routing: { goal: "best_quality" } }));

    expect(mockedCostAware).not.toHaveBeenCalled();
  });

  it("does not run cost-aware routing (or intelligent routing) for a concrete model", async () => {
    mockedGuardrails.mockResolvedValue(costAwareGuard());

    await invokeChat({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });

    expect(mockedResolveRoute).not.toHaveBeenCalled();
    expect(mockedCostAware).not.toHaveBeenCalled();
  });
});
