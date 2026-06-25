import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// selectCostAwareModel re-pins the routed model to the best in-budget candidate
// when the picked model's estimated cost exceeds the org's per-request limit.
// Seams: the per-model cost estimate (the single source shared with the
// guardrail) and the org's configured providers. Catalog + token estimator
// stay REAL so capability/context filtering and ranking run for real.

vi.mock("../lib/cost-estimate", () => ({ estimateRequestCostUsd: vi.fn() }));
vi.mock("../services/org-settings.service", () => ({
  getConfiguredProviders: vi.fn(),
}));

import { selectCostAwareModel } from "./cost-aware";
import { estimateRequestCostUsd } from "../lib/cost-estimate";
import { getConfiguredProviders } from "../services/org-settings.service";

const mockedEstimate = vi.mocked(estimateRequestCostUsd);
const mockedProviders = vi.mocked(getConfiguredProviders);

const silentLog = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child() {
    return this;
  },
} as never;

// Cost per model; any model not listed estimates ABOVE every test's limit, so
// only the models I explicitly price low can qualify. `null` = unpriced.
let costByModel: Record<string, number | null> = {};
const OVER_LIMIT = 999;

beforeEach(() => {
  mockedProviders.mockResolvedValue([]); // empty → all providers allowed
  costByModel = {};
  mockedEstimate.mockImplementation(async ({ model }) =>
    Object.prototype.hasOwnProperty.call(costByModel, model) ? costByModel[model] : OVER_LIMIT,
  );
});
afterEach(() => vi.clearAllMocks());

const call = (over: Partial<Parameters<typeof selectCostAwareModel>[0]> = {}) =>
  selectCostAwareModel({
    orgId: "org_1",
    selected: { provider: "openai", model: "gpt-5.5" },
    body: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    content: [{ role: "user", content: "hi" }],
    limitUsd: 0.01,
    log: silentLog,
    ...over,
  });

describe("selectCostAwareModel — no-op paths", () => {
  it("returns unchanged when the selected model already fits the limit", async () => {
    costByModel = { "gpt-5.5": 0.001 };
    const r = await call();
    expect(r.changed).toBe(false);
    expect(r.model).toBe("gpt-5.5");
    // Only the selected model is estimated — no candidate search.
    expect(mockedEstimate).toHaveBeenCalledTimes(1);
  });

  it("returns unchanged (defers to the guardrail) when the selected model is unpriced", async () => {
    costByModel = { "gpt-5.5": null };
    const r = await call();
    expect(r.changed).toBe(false);
    expect(mockedEstimate).toHaveBeenCalledTimes(1);
  });

  it("returns unchanged when no candidate fits the limit", async () => {
    costByModel = { "gpt-5.5": 5 }; // over; everything else defaults OVER_LIMIT
    const r = await call();
    expect(r.changed).toBe(false);
    expect(r.model).toBe("gpt-5.5");
  });
});

describe("selectCostAwareModel — re-pinning", () => {
  it("swaps to the best-value in-budget candidate (quality-leaning, not cheapest)", async () => {
    // Both fit; gpt-4o-mini is cheaper but claude-haiku-4-5 is higher quality
    // (76 vs 70). The quality-leaning blend should prefer haiku.
    costByModel = { "gpt-5.5": 5, "gpt-4o-mini": 0.001, "claude-haiku-4-5": 0.002 };
    const r = await call();
    expect(r.changed).toBe(true);
    expect(r.model).toBe("claude-haiku-4-5");
    expect(r.provider).toBe("anthropic");
    expect(r.reason).toContain("cost-aware");
  });

  it("excludes candidates that lack a required capability (vision)", async () => {
    // o4-mini is cheaper AND higher quality but has no vision; with an image in
    // the prompt it must be dropped, leaving gpt-4o-mini (vision-capable).
    costByModel = { "gpt-5.5": 5, "o4-mini": 0.0005, "gpt-4o-mini": 0.002 };
    const body = {
      model: "auto",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "what is this" },
            { type: "image_url", image_url: { url: "data:..." } },
          ],
        },
      ],
    };
    const r = await call({ body: body as never, content: body.messages });
    expect(r.changed).toBe(true);
    expect(r.model).toBe("gpt-4o-mini");
  });

  it("restricts to the configured candidate list, skipping unknown names", async () => {
    // gpt-4o-mini is cheaper, but it's not in the allow-list, so haiku wins.
    costByModel = { "gpt-5.5": 5, "gpt-4o-mini": 0.0005, "claude-haiku-4-5": 0.002 };
    const r = await call({ candidates: ["claude-haiku-4-5", "ghost-model"] });
    expect(r.changed).toBe(true);
    expect(r.model).toBe("claude-haiku-4-5");
  });

  it("drops candidates whose context window can't hold the prompt", async () => {
    // ~150k-token prompt: gpt-4o (128k window) is cheapest but can't fit, so it
    // must be excluded in favor of a large-context model.
    const huge = "x".repeat(600_000); // ≈150k tokens
    costByModel = { "gpt-5.5": 5, "gpt-4o": 0.0005, "gpt-5.4-nano": 0.002 };
    const content = [{ role: "user", content: huge }];
    const r = await call({
      body: { model: "auto", messages: content } as never,
      content,
    });
    expect(r.changed).toBe(true);
    expect(r.model).not.toBe("gpt-4o");
    expect(r.model).toBe("gpt-5.4-nano");
  });
});
