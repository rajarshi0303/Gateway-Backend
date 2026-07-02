import { describe, expect, it } from "vitest";
import { buildOpenAIUpstream, openaiAdapter } from "./openai.adapter";
import type { OpenAIShapedRequest } from "./types";

describe("openaiAdapter.resolveModel", () => {
  it("claims OpenAI-owned model families", () => {
    for (const m of ["gpt-4o", "o1", "o3-mini", "o4", "chatgpt-4o-latest", "davinci-002", "babbage-002", "ft:gpt-4o-mini-2024-07-18"]) {
      expect(openaiAdapter.resolveModel(m)).toBe(m);
    }
  });

  it("returns null for models it does not own", () => {
    expect(openaiAdapter.resolveModel("claude-3-5-sonnet")).toBeNull();
    expect(openaiAdapter.resolveModel("gemini-1.5-pro")).toBeNull();
  });
});

describe("buildOpenAIUpstream", () => {
  it("targets the chat/completions endpoint with Bearer auth", () => {
    const out = buildOpenAIUpstream({ model: "gpt-4o" }, "sk-test");
    expect(out.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(out.headers.Authorization).toBe("Bearer sk-test");
    expect(out.headers["Content-Type"]).toBe("application/json");
  });

  it("strips the gateway-only provider_options envelope", () => {
    const req: OpenAIShapedRequest = {
      model: "gpt-4o",
      messages: [{ role: "user", content: "hi" }],
      provider_options: { openai: { foo: "bar" } },
    };
    const body = JSON.parse(buildOpenAIUpstream(req, "sk-test").body);
    expect(body.provider_options).toBeUndefined();
    expect(body.model).toBe("gpt-4o");
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("injects stream_options.include_usage for streamed requests", () => {
    const body = JSON.parse(
      buildOpenAIUpstream({ model: "gpt-4o", stream: true }, "sk-test").body,
    );
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  it("does not override an explicit include_usage value", () => {
    const body = JSON.parse(
      buildOpenAIUpstream(
        { model: "gpt-4o", stream: true, stream_options: { include_usage: false } },
        "sk-test",
      ).body,
    );
    expect(body.stream_options).toEqual({ include_usage: false });
  });

  it("does not inject stream_options for non-streamed requests", () => {
    const body = JSON.parse(buildOpenAIUpstream({ model: "gpt-4o" }, "sk-test").body);
    expect(body.stream_options).toBeUndefined();
  });
});

describe("openaiAdapter.parseResponse", () => {
  it("flattens nested usage incl. cached and reasoning subsets", () => {
    const { openaiJson, usage } = openaiAdapter.parseResponse({
      id: "cmpl-1",
      usage: {
        prompt_tokens: 100,
        completion_tokens: 50,
        total_tokens: 150,
        prompt_tokens_details: { cached_tokens: 40 },
        completion_tokens_details: { reasoning_tokens: 20 },
      },
    });
    expect(usage).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      cachedInputTokens: 40,
      reasoningTokens: 20,
    });
    // OpenAI is identity reshape — the JSON is returned untouched.
    expect(openaiJson.id).toBe("cmpl-1");
  });

  it("defaults missing usage fields to zero", () => {
    const { usage } = openaiAdapter.parseResponse({ id: "cmpl-2" });
    expect(usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cachedInputTokens: 0,
      reasoningTokens: 0,
    });
  });
});

describe("openaiAdapter.streamHandling.observe (passthrough)", () => {
  const handling = openaiAdapter.streamHandling;
  if (handling.mode !== "passthrough") throw new Error("expected passthrough mode");
  const observe = handling.observe;

  it("returns null on the [DONE] sentinel", () => {
    expect(observe("[DONE]")).toBeNull();
  });

  it("returns null for chunks without usage", () => {
    expect(observe(JSON.stringify({ choices: [{ delta: { content: "hi" } }] }))).toBeNull();
  });

  it("returns null for malformed JSON", () => {
    expect(observe("not json")).toBeNull();
  });

  it("extracts usage from the final usage chunk", () => {
    const usage = observe(
      JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }),
    );
    expect(usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cachedInputTokens: 0,
      reasoningTokens: 0,
    });
  });
});
