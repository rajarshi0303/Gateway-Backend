import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The content-moderation detector wraps OpenAI's moderations endpoint. Contract:
//   - returns the categories whose score >= threshold, restricted to the org's selection
//   - FAILS OPEN (returns nothing flagged) when the key is unset, or the call
//     errors / times out / returns non-2xx / returns a malformed body
// The global `fetch` is the only external seam — mocked here (the network guard
// makes an un-stubbed fetch reject anyway).

// Mutable env so individual tests can toggle the platform key. NODE_ENV is needed
// by the logger, which the detector imports transitively. vi.hoisted so the mutable
// object exists before the hoisted vi.mock factory runs.
const mockEnv = vi.hoisted(() => ({
  NODE_ENV: "test" as const,
  OPENAI_API_KEY: "sk-test-openai" as string | undefined,
  MODERATION_MODEL: "omni-moderation-latest",
  MODERATION_TIMEOUT_MS: 3000,
}));
vi.mock("../../config/env", () => ({ env: mockEnv }));

import { scanModeration, describeModerationFlags } from "./moderation";

function moderationResponse(scores: Record<string, number>): Response {
  return new Response(JSON.stringify({ results: [{ category_scores: scores }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const fetchMock = vi.fn();

beforeEach(() => {
  mockEnv.OPENAI_API_KEY = "sk-test-openai";
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("scanModeration", () => {
  it("flags categories at/above the threshold and reports their scores", async () => {
    fetchMock.mockResolvedValue(
      moderationResponse({ hate: 0.91, violence: 0.72, sexual: 0.02 }),
    );

    const scan = await scanModeration("some text", { threshold: 0.5 });

    expect(scan.flagged.sort()).toEqual(["hate", "violence"]);
    expect(scan.scores.hate).toBe(0.91);
    expect(scan.scores.violence).toBe(0.72);
    expect(scan.scores.sexual).toBeUndefined();
  });

  it("returns nothing flagged when all scores are below the threshold", async () => {
    fetchMock.mockResolvedValue(moderationResponse({ hate: 0.1, violence: 0.2 }));

    const scan = await scanModeration("benign", { threshold: 0.5 });

    expect(scan.flagged).toEqual([]);
    expect(scan.scores).toEqual({});
  });

  it("restricts flagged categories to the org's selection", async () => {
    fetchMock.mockResolvedValue(
      moderationResponse({ hate: 0.9, violence: 0.9 }),
    );

    const scan = await scanModeration("text", {
      categories: ["violence"],
      threshold: 0.5,
    });

    expect(scan.flagged).toEqual(["violence"]);
    expect(scan.scores.hate).toBeUndefined();
  });

  it("fails open (no call, nothing flagged) when the platform key is unset", async () => {
    mockEnv.OPENAI_API_KEY = undefined;

    const scan = await scanModeration("anything", { threshold: 0.5 });

    expect(scan.flagged).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails open when the request text is empty (no wasted call)", async () => {
    const scan = await scanModeration("   ", { threshold: 0.5 });

    expect(scan.flagged).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails open on a non-2xx response", async () => {
    // 400 is non-retryable, so this resolves in one attempt.
    fetchMock.mockResolvedValue(new Response("bad request", { status: 400 }));

    const scan = await scanModeration("text", { threshold: 0.5 });

    expect(scan.flagged).toEqual([]);
  });

  it("fails open when the call throws (network error)", async () => {
    fetchMock.mockRejectedValue(new Error("boom"));

    const scan = await scanModeration("text", { threshold: 0.5 });

    expect(scan.flagged).toEqual([]);
  });

  it("fails open on a malformed body missing category_scores", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ results: [{}] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const scan = await scanModeration("text", { threshold: 0.5 });

    expect(scan.flagged).toEqual([]);
  });
});

describe("describeModerationFlags", () => {
  it("renders category names + rounded scores, no raw content", () => {
    const reason = describeModerationFlags({
      flagged: ["hate", "violence"],
      scores: { hate: 0.912, violence: 0.7 },
    });
    expect(reason).toBe("hate(0.91), violence(0.70)");
  });
});
