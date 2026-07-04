import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// evaluateHallucinationInBackground judges a (prompt, completion) pair and
// writes the verdict onto the request_logs row (keyed on gateway_request_id).
// Contract:
//   - a valid verdict → UPDATE request_logs with confidence/risk/explanation
//   - judge fails open (null) → NO write
//   - never throws to the caller (best-effort background work)
// The judge and Supabase are the external seams — mocked here.

vi.mock("./judge", () => ({ judgeHallucination: vi.fn() }));
vi.mock("../config/supabase", () => ({ supabase: { from: vi.fn() } }));

import {
  evaluateHallucinationInBackground,
  extractMessagesText,
  extractChatCompletionText,
} from "./evaluate";
import { judgeHallucination } from "./judge";
import { supabase } from "../config/supabase";
import { drainBackgroundTasks } from "../lib/background-tasks";

const mockedJudge = vi.mocked(judgeHallucination);
const mockedSupabase = vi.mocked(supabase);

// Wire the request_logs UPDATE chain: update().eq().eq().select() resolves to
// { data, error }. Returns the update spy so we can assert the written columns.
function wireUpdate(result: { data: unknown; error: { message: string } | null }) {
  const selectSpy = vi.fn().mockResolvedValue(result);
  const eq2 = vi.fn().mockReturnValue({ select: selectSpy });
  const eq1 = vi.fn().mockReturnValue({ eq: eq2 });
  const updateSpy = vi.fn().mockReturnValue({ eq: eq1 });
  mockedSupabase.from.mockReturnValue({ update: updateSpy } as never);
  return updateSpy;
}

const INPUT = {
  requestId: "req_abc",
  orgId: "org_1",
  prompt: "What is the capital of France?",
  completion: "The capital of France is Paris.",
};

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(async () => {
  await drainBackgroundTasks(1000);
});

describe("evaluateHallucinationInBackground", () => {
  it("writes the verdict onto the request_logs row keyed by gateway_request_id", async () => {
    mockedJudge.mockResolvedValue({ confidence: 90, risk: "low", explanation: "Correct." });
    const updateSpy = wireUpdate({ data: [{ id: "log_1" }], error: null });

    evaluateHallucinationInBackground(INPUT);
    await drainBackgroundTasks(1000);

    expect(mockedJudge).toHaveBeenCalledWith(INPUT.prompt, INPUT.completion);
    expect(mockedSupabase.from).toHaveBeenCalledWith("request_logs");
    const written = updateSpy.mock.calls[0][0];
    expect(written).toMatchObject({
      hallucination_confidence: 90,
      hallucination_risk: "low",
      hallucination_explanation: "Correct.",
    });
    expect(written.hallucination_evaluated_at).toBeTypeOf("string");
  });

  it("writes nothing when the judge fails open (returns null)", async () => {
    mockedJudge.mockResolvedValue(null);
    const updateSpy = wireUpdate({ data: [], error: null });

    evaluateHallucinationInBackground(INPUT);
    await drainBackgroundTasks(1000);

    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("does not throw when the DB update errors", async () => {
    mockedJudge.mockResolvedValue({ confidence: 10, risk: "high", explanation: "Bad." });
    wireUpdate({ data: null, error: { message: "db down" } });

    expect(() => evaluateHallucinationInBackground(INPUT)).not.toThrow();
    await drainBackgroundTasks(1000);
  });

  it("does not throw when no row matched the verdict", async () => {
    mockedJudge.mockResolvedValue({ confidence: 10, risk: "high", explanation: "Bad." });
    wireUpdate({ data: [], error: null });

    expect(() => evaluateHallucinationInBackground(INPUT)).not.toThrow();
    await drainBackgroundTasks(1000);
  });

  it("re-writes the Response Score with trustworthiness folded in when scoreInput is supplied", async () => {
    mockedJudge.mockResolvedValue({ confidence: 90, risk: "low", explanation: "Correct." });
    const updateSpy = wireUpdate({ data: [{ id: "log_1" }], error: null });

    evaluateHallucinationInBackground({
      ...INPUT,
      scoreInput: { status: "ok", latencyMs: 500, retryCount: 0 },
    });
    await drainBackgroundTasks(1000);

    const written = updateSpy.mock.calls[0][0];
    // ok + fast + 0 retries + confidence 90 → (100·0.45 + 100·0.20 + 90·0.35) = 97
    expect(written.response_score).toBe(97);
    expect(written.response_score_breakdown.coverage).toContain("trustworthiness");
    expect(written.response_scored_at).toBeTypeOf("string");
    // still writes the verdict columns
    expect(written).toMatchObject({ hallucination_confidence: 90, hallucination_risk: "low" });
  });

  it("writes only the verdict columns (no score) when scoreInput is omitted", async () => {
    mockedJudge.mockResolvedValue({ confidence: 80, risk: "low", explanation: "Fine." });
    const updateSpy = wireUpdate({ data: [{ id: "log_1" }], error: null });

    evaluateHallucinationInBackground(INPUT);
    await drainBackgroundTasks(1000);

    const written = updateSpy.mock.calls[0][0];
    expect(written.hallucination_confidence).toBe(80);
    expect(written.response_score).toBeUndefined();
    expect(written.response_score_breakdown).toBeUndefined();
  });
});

describe("extractMessagesText", () => {
  it("labels each message by role and joins string content", () => {
    const text = extractMessagesText([
      { role: "system", content: "Be terse." },
      { role: "user", content: "Hi" },
    ]);
    expect(text).toBe("system: Be terse.\nuser: Hi");
  });

  it("extracts text parts from multimodal array content", () => {
    const text = extractMessagesText([
      {
        role: "user",
        content: [
          { type: "text", text: "Describe" },
          { type: "image_url", image_url: { url: "http://x" } },
          { type: "text", text: "this." },
        ],
      },
    ]);
    expect(text).toBe("user: Describe this.");
  });

  it("returns empty string for non-array / empty input", () => {
    expect(extractMessagesText(undefined)).toBe("");
    expect(extractMessagesText("nope")).toBe("");
    expect(extractMessagesText([])).toBe("");
  });
});

describe("extractChatCompletionText", () => {
  it("concatenates assistant content across choices", () => {
    const text = extractChatCompletionText({
      choices: [
        { message: { content: "Hello " } },
        { message: { content: "world" } },
      ],
    });
    expect(text).toBe("Hello world");
  });

  it("returns empty string when there is no text content (e.g. tool call)", () => {
    expect(extractChatCompletionText({ choices: [{ message: { tool_calls: [] } }] })).toBe("");
    expect(extractChatCompletionText({})).toBe("");
    expect(extractChatCompletionText(null)).toBe("");
  });
});
