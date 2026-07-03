import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The hallucination judge wraps OpenAI's chat/completions endpoint as an
// LLM-as-a-Judge. Contract:
//   - returns a validated { confidence, risk, explanation } verdict
//   - FAILS OPEN (returns null) when the platform key is unset, the completion
//     is empty, or the call errors / times out / returns non-2xx / returns a
//     body that isn't a valid verdict
// The global `fetch` is the only external seam — mocked here (the network guard
// makes an un-stubbed fetch reject anyway).

const mockEnv = vi.hoisted(() => ({
  NODE_ENV: "test" as const,
  OPENAI_API_KEY: "sk-test-openai" as string | undefined,
  HALLUCINATION_MODEL: "gpt-4o-mini",
  HALLUCINATION_TIMEOUT_MS: 15000,
}));
vi.mock("../config/env", () => ({ env: mockEnv }));

import { judgeHallucination } from "./judge";

// Build an OpenAI chat-completion response whose assistant message content is
// `content` (the judge parses that string as JSON).
function judgeResponse(content: string): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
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

describe("judgeHallucination", () => {
  it("returns the parsed, validated verdict on a well-formed judge response", async () => {
    fetchMock.mockResolvedValue(
      judgeResponse(
        JSON.stringify({ confidence: 82, risk: "low", explanation: "Well grounded." }),
      ),
    );

    const verdict = await judgeHallucination("What is 2+2?", "2+2 is 4.");

    expect(verdict).toEqual({ confidence: 82, risk: "low", explanation: "Well grounded." });
  });

  it("rounds a fractional confidence to an integer", async () => {
    fetchMock.mockResolvedValue(
      judgeResponse(JSON.stringify({ confidence: 12.6, risk: "high", explanation: "x" })),
    );

    const verdict = await judgeHallucination("q", "a");

    expect(verdict?.confidence).toBe(13);
  });

  it("calls OpenAI with the platform key and the configured judge model", async () => {
    fetchMock.mockResolvedValue(
      judgeResponse(JSON.stringify({ confidence: 50, risk: "medium", explanation: "x" })),
    );

    await judgeHallucination("prompt text", "completion text");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("/chat/completions");
    expect((init.headers as Record<string, string>).authorization).toBe(
      "Bearer sk-test-openai",
    );
    const sentBody = JSON.parse(init.body as string);
    expect(sentBody.model).toBe("gpt-4o-mini");
    expect(sentBody.response_format).toEqual({ type: "json_object" });
  });

  it("fails open (null, no call) when the platform key is unset", async () => {
    mockEnv.OPENAI_API_KEY = undefined;

    const verdict = await judgeHallucination("q", "a");

    expect(verdict).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails open (null, no call) when the completion is empty", async () => {
    const verdict = await judgeHallucination("q", "   ");

    expect(verdict).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails open on a non-2xx response", async () => {
    fetchMock.mockResolvedValue(new Response("bad request", { status: 400 }));

    const verdict = await judgeHallucination("q", "a");

    expect(verdict).toBeNull();
  });

  it("fails open when the call throws (network error)", async () => {
    fetchMock.mockRejectedValue(new Error("boom"));

    const verdict = await judgeHallucination("q", "a");

    expect(verdict).toBeNull();
  });

  it("fails open when the judge content is not JSON", async () => {
    fetchMock.mockResolvedValue(judgeResponse("not json at all"));

    const verdict = await judgeHallucination("q", "a");

    expect(verdict).toBeNull();
  });

  it("fails open when the verdict fails validation (unknown risk level)", async () => {
    fetchMock.mockResolvedValue(
      judgeResponse(JSON.stringify({ confidence: 50, risk: "extreme", explanation: "x" })),
    );

    const verdict = await judgeHallucination("q", "a");

    expect(verdict).toBeNull();
  });

  it("fails open when confidence is out of range", async () => {
    fetchMock.mockResolvedValue(
      judgeResponse(JSON.stringify({ confidence: 150, risk: "low", explanation: "x" })),
    );

    const verdict = await judgeHallucination("q", "a");

    expect(verdict).toBeNull();
  });
});
