import { describe, expect, it } from "vitest";
import { anthropicAdapter } from "./anthropic.adapter";
import { ProviderValidationError, type OpenAIShapedRequest } from "./types";

function buildBody(req: OpenAIShapedRequest): Record<string, unknown> {
  return JSON.parse(anthropicAdapter.buildUpstream(req, "ak-test").body);
}

describe("anthropicAdapter.resolveModel", () => {
  it("claims claude-* models only", () => {
    expect(anthropicAdapter.resolveModel("claude-3-5-sonnet")).toBe("claude-3-5-sonnet");
    expect(anthropicAdapter.resolveModel("gpt-4o")).toBeNull();
  });
});

describe("anthropicAdapter.buildUpstream — headers & defaults", () => {
  it("targets the messages endpoint with Anthropic auth headers", () => {
    const out = anthropicAdapter.buildUpstream(
      { model: "claude-3-5-sonnet", messages: [{ role: "user", content: "hi" }] },
      "ak-test",
    );
    expect(out.url).toBe("https://api.anthropic.com/v1/messages");
    expect(out.headers["x-api-key"]).toBe("ak-test");
    expect(out.headers["anthropic-version"]).toBe("2023-06-01");
  });

  it("applies the default max_tokens when none is provided", () => {
    const body = buildBody({ model: "claude-3-5-sonnet", messages: [{ role: "user", content: "hi" }] });
    expect(body.max_tokens).toBe(4096);
  });

  it("forwards an explicit max_tokens", () => {
    const body = buildBody({
      model: "claude-3-5-sonnet",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 256,
    });
    expect(body.max_tokens).toBe(256);
  });

  it("honors max_completion_tokens (OpenAI's current field) when max_tokens is absent", () => {
    const body = buildBody({
      model: "claude-3-5-sonnet",
      messages: [{ role: "user", content: "hi" }],
      max_completion_tokens: 512,
    });
    expect(body.max_tokens).toBe(512);
  });

  it("prefers max_tokens over max_completion_tokens when both are set", () => {
    const body = buildBody({
      model: "claude-3-5-sonnet",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 256,
      max_completion_tokens: 512,
    });
    expect(body.max_tokens).toBe(256);
  });

  it("falls back to the default for a non-positive max_completion_tokens", () => {
    const body = buildBody({
      model: "claude-3-5-sonnet",
      messages: [{ role: "user", content: "hi" }],
      max_completion_tokens: 0,
    });
    expect(body.max_tokens).toBe(4096);
  });
});

describe("anthropicAdapter.buildUpstream — message translation", () => {
  it("extracts system messages into the system field", () => {
    const body = buildBody({
      model: "claude-3-5-sonnet",
      messages: [
        { role: "system", content: "You are helpful." },
        { role: "system", content: "Be concise." },
        { role: "user", content: "hi" },
      ],
    });
    expect(body.system).toBe("You are helpful.\n\nBe concise.");
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("reconstructs assistant tool_calls as tool_use blocks", () => {
    const body = buildBody({
      model: "claude-3-5-sonnet",
      messages: [
        { role: "user", content: "weather?" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"NYC"}' } },
          ],
        },
      ],
    });
    const messages = body.messages as Array<Record<string, unknown>>;
    expect(messages[1]).toEqual({
      role: "assistant",
      content: [{ type: "tool_use", id: "call_1", name: "get_weather", input: { city: "NYC" } }],
    });
  });

  it("maps a tool-role message to a user message with a tool_result block", () => {
    const body = buildBody({
      model: "claude-3-5-sonnet",
      messages: [
        { role: "user", content: "weather?" },
        { role: "tool", tool_call_id: "call_1", content: "sunny" },
      ],
    });
    const messages = body.messages as Array<Record<string, unknown>>;
    expect(messages[1]).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "call_1", content: "sunny" }],
    });
  });

  it("translates ARRAY-form tool-result content into Anthropic blocks (text + image)", () => {
    // OpenAI permits a tool message with array content (a multimodal tool
    // result). The image_url part MUST be converted to an Anthropic image block;
    // forwarding the raw OpenAI image_url shape inside tool_result.content 400s.
    const body = buildBody({
      model: "claude-3-5-sonnet",
      messages: [
        { role: "user", content: "look" },
        {
          role: "tool",
          tool_call_id: "call_1",
          content: [
            { type: "text", text: "here it is" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
          ],
        } as never,
      ],
    });
    const messages = body.messages as Array<Record<string, unknown>>;
    expect(messages[1]).toEqual({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "call_1",
          content: [
            { type: "text", text: "here it is" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
          ],
        },
      ],
    });
  });

  it("clamps OpenAI temperature [0,2] into Anthropic's [0,1]", () => {
    const body = buildBody({
      model: "claude-3-5-sonnet",
      messages: [{ role: "user", content: "hi" }],
      temperature: 1.8,
    });
    expect(body.temperature).toBe(1);
  });

  it("throws ProviderValidationError for system-only requests", () => {
    expect(() =>
      anthropicAdapter.buildUpstream(
        { model: "claude-3-5-sonnet", messages: [{ role: "system", content: "only system" }] },
        "ak-test",
      ),
    ).toThrow(ProviderValidationError);
  });
});

describe("anthropicAdapter.parseResponse", () => {
  it("reshapes an Anthropic message into OpenAI chat-completion form", () => {
    const { openaiJson } = anthropicAdapter.parseResponse({
      id: "msg_1",
      model: "claude-3-5-sonnet",
      content: [{ type: "text", text: "Hello there" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 3 },
    });
    expect(openaiJson.object).toBe("chat.completion");
    const choices = openaiJson.choices as Array<Record<string, any>>;
    expect(choices[0].message.content).toBe("Hello there");
    expect(choices[0].finish_reason).toBe("stop");
  });

  it("emits tool_calls from tool_use blocks", () => {
    const { openaiJson } = anthropicAdapter.parseResponse({
      id: "msg_2",
      model: "claude-3-5-sonnet",
      content: [{ type: "tool_use", id: "tu_1", name: "get_weather", input: { city: "NYC" } }],
      stop_reason: "tool_use",
    });
    const choices = openaiJson.choices as Array<Record<string, any>>;
    expect(choices[0].finish_reason).toBe("tool_calls");
    expect(choices[0].message.tool_calls).toEqual([
      { id: "tu_1", type: "function", function: { name: "get_weather", arguments: '{"city":"NYC"}' } },
    ]);
  });

  it("folds cache_read into inputTokens and exposes it as the cached subset", () => {
    const { usage } = anthropicAdapter.parseResponse({
      id: "msg_3",
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 40 },
    });
    expect(usage.inputTokens).toBe(140); // 100 fresh + 40 cache read
    expect(usage.cachedInputTokens).toBe(40);
    expect(usage.totalTokens).toBe(160);
  });

  it("splits cache_creation using the detailed per-TTL breakdown when present", () => {
    const { usage } = anthropicAdapter.parseResponse({
      id: "msg_4",
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 5 },
      },
    });
    expect(usage.cacheCreation5mInputTokens).toBe(10);
    expect(usage.cacheCreation1hInputTokens).toBe(5);
  });

  it("attributes aggregate cache_creation to the 5m bucket when no breakdown is given", () => {
    const { usage } = anthropicAdapter.parseResponse({
      id: "msg_5",
      usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 30 },
    });
    expect(usage.cacheCreation5mInputTokens).toBe(30);
    expect(usage.cacheCreation1hInputTokens).toBe(0);
  });

  it.each([
    ["max_tokens", "length"],
    ["tool_use", "tool_calls"],
    ["refusal", "content_filter"],
    ["end_turn", "stop"],
    ["stop_sequence", "stop"],
    ["pause_turn", "stop"],
    [null, "stop"],
  ])("maps stop_reason %s → finish_reason %s", (stopReason, expected) => {
    const { openaiJson } = anthropicAdapter.parseResponse({
      id: "msg_x",
      content: [{ type: "text", text: "x" }],
      stop_reason: stopReason as string | null,
    });
    const choices = openaiJson.choices as Array<Record<string, any>>;
    expect(choices[0].finish_reason).toBe(expected);
  });
});

describe("anthropicAdapter streaming translator (happy path)", () => {
  function dataPayloads(chunks: string[]): unknown[] {
    return chunks
      .filter((c) => c.startsWith("data: ") && !c.includes("[DONE]"))
      .map((c) => JSON.parse(c.slice("data: ".length).trim()));
  }

  it("translates message_start → text delta → stop → usage + [DONE]", () => {
    const handling = anthropicAdapter.streamHandling;
    if (handling.mode !== "translate") throw new Error("expected translate mode");
    const t = handling.createTranslator();

    const start = t.translate(
      JSON.stringify({
        type: "message_start",
        message: {
          id: "msg_1",
          model: "claude-3-5-sonnet",
          usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0 },
        },
      }),
    );
    expect(dataPayloads(start.chunks)[0]).toMatchObject({
      object: "chat.completion.chunk",
      choices: [{ delta: { role: "assistant" }, finish_reason: null }],
    });

    t.translate(JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text" } }));

    const delta = t.translate(
      JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } }),
    );
    expect(dataPayloads(delta.chunks)[0]).toMatchObject({
      choices: [{ delta: { content: "Hi" }, finish_reason: null }],
    });

    const msgDelta = t.translate(
      JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }),
    );
    expect(dataPayloads(msgDelta.chunks)[0]).toMatchObject({
      choices: [{ finish_reason: "stop" }],
    });

    const stop = t.translate(JSON.stringify({ type: "message_stop" }));
    expect(stop.chunks[stop.chunks.length - 1]).toBe("data: [DONE]\n\n");
    expect(stop.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      cacheCreation5mInputTokens: 0,
      cacheCreation1hInputTokens: 0,
    });
  });
});

describe("anthropicAdapter streaming translator (deep cases)", () => {
  function makeTranslator() {
    const handling = anthropicAdapter.streamHandling;
    if (handling.mode !== "translate") throw new Error("expected translate mode");
    return handling.createTranslator();
  }
  // Parse the JSON payload of `data:` chunks, skipping [DONE] and `event:` lines.
  function dataPayloads(chunks: string[]): any[] {
    return chunks
      .filter((c) => c.startsWith("data: ") && !c.includes("[DONE]"))
      .map((c) => JSON.parse(c.slice("data: ".length).trim()));
  }

  it("streams a tool_use block: start emits the tool_call shell, input_json_delta appends arguments", () => {
    const t = makeTranslator();
    t.translate(JSON.stringify({ type: "message_start", message: { id: "msg_1", model: "claude-3-5-sonnet" } }));

    const start = t.translate(
      JSON.stringify({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "tu_1", name: "get_weather" },
      }),
    );
    expect(dataPayloads(start.chunks)[0].choices[0].delta.tool_calls).toEqual([
      { index: 0, id: "tu_1", type: "function", function: { name: "get_weather", arguments: "" } },
    ]);

    const argDelta = t.translate(
      JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"city":' },
      }),
    );
    expect(dataPayloads(argDelta.chunks)[0].choices[0].delta.tool_calls).toEqual([
      { index: 0, function: { arguments: '{"city":' } },
    ]);
  });

  it("assigns incrementing OpenAI tool indexes across multiple tool_use blocks", () => {
    const t = makeTranslator();
    t.translate(JSON.stringify({ type: "message_start", message: { id: "m", model: "claude-3-5-sonnet" } }));
    const first = t.translate(
      JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "a", name: "f" } }),
    );
    const second = t.translate(
      JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "b", name: "g" } }),
    );
    expect(dataPayloads(first.chunks)[0].choices[0].delta.tool_calls[0].index).toBe(0);
    expect(dataPayloads(second.chunks)[0].choices[0].delta.tool_calls[0].index).toBe(1);
  });

  it("drops a malformed tool_use block (missing id/name) and ignores its input_json_delta", () => {
    const t = makeTranslator();
    t.translate(JSON.stringify({ type: "message_start", message: { id: "m", model: "claude-3-5-sonnet" } }));
    const start = t.translate(
      JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", name: "no_id" } }),
    );
    expect(start.chunks).toEqual([]); // no tool_call shell emitted

    const argDelta = t.translate(
      JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: "{}" },
      }),
    );
    expect(argDelta.chunks).toEqual([]); // delta for an untracked tool index is dropped
  });

  it("drops thinking blocks and thinking deltas (not surfaced to OpenAI clients)", () => {
    const t = makeTranslator();
    t.translate(JSON.stringify({ type: "message_start", message: { id: "m", model: "claude-3-5-sonnet" } }));
    const start = t.translate(
      JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking" } }),
    );
    const delta = t.translate(
      JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } }),
    );
    expect(start.chunks).toEqual([]);
    expect(delta.chunks).toEqual([]);
  });

  it("folds cache_read into prompt_tokens and carries the cache_creation split through message_stop", () => {
    const t = makeTranslator();
    t.translate(
      JSON.stringify({
        type: "message_start",
        message: {
          id: "m",
          model: "claude-3-5-sonnet",
          usage: {
            input_tokens: 100,
            output_tokens: 1,
            cache_read_input_tokens: 40,
            cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 5 },
          },
        },
      }),
    );
    t.translate(JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } }));
    const stop = t.translate(JSON.stringify({ type: "message_stop" }));

    // The usage-only chunk reports prompt_tokens INCLUDING the cached subset.
    const usageChunk = dataPayloads(stop.chunks).find((c) => c.usage);
    expect(usageChunk.usage).toMatchObject({
      prompt_tokens: 140, // 100 fresh + 40 cache read
      completion_tokens: 7,
      total_tokens: 147,
      prompt_tokens_details: { cached_tokens: 40 },
    });
    expect(stop.usage).toMatchObject({
      inputTokens: 140,
      cachedInputTokens: 40,
      cacheCreation5mInputTokens: 10,
      cacheCreation1hInputTokens: 5,
    });
  });

  it("emits a finish_reason only on the message_delta that carries a non-null stop_reason", () => {
    const t = makeTranslator();
    t.translate(JSON.stringify({ type: "message_start", message: { id: "m", model: "claude-3-5-sonnet" } }));
    // Usage-only message_delta (no stop_reason) → no finish chunk.
    const usageOnly = t.translate(JSON.stringify({ type: "message_delta", delta: {}, usage: { output_tokens: 3 } }));
    expect(usageOnly.chunks).toEqual([]);
    // The terminating message_delta → exactly one finish_reason chunk.
    const terminating = t.translate(
      JSON.stringify({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 9 } }),
    );
    expect(dataPayloads(terminating.chunks)).toHaveLength(1);
    expect(dataPayloads(terminating.chunks)[0].choices[0].finish_reason).toBe("length");
  });

  it("surfaces an upstream error event as a synthetic SSE error + [DONE] and returns the error", () => {
    const t = makeTranslator();
    const res = t.translate(
      JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }),
    );
    expect(res.error).toEqual({ message: "Overloaded", type: "overloaded_error" });
    expect(res.chunks[0]).toBe(
      `event: error\ndata: ${JSON.stringify({ error: { message: "Overloaded", type: "overloaded_error" } })}\n\n`,
    );
    expect(res.chunks[res.chunks.length - 1]).toBe("data: [DONE]\n\n");
  });

  it("emits the role delta only once even if message_start repeats", () => {
    const t = makeTranslator();
    const first = t.translate(JSON.stringify({ type: "message_start", message: { id: "m", model: "x" } }));
    const second = t.translate(JSON.stringify({ type: "message_start", message: { id: "m", model: "x" } }));
    expect(dataPayloads(first.chunks)).toHaveLength(1);
    expect(second.chunks).toEqual([]);
  });

  it.each([
    ["[DONE]", "[DONE]"],
    ["not json {", "invalid JSON"],
    [JSON.stringify({ type: "ping" }), "ping"],
    [JSON.stringify({ type: "content_block_stop", index: 0 }), "content_block_stop"],
    [JSON.stringify({ type: "future_event_type" }), "unknown type"],
  ])("returns no chunks for control/ignored event (%s)", (input) => {
    const t = makeTranslator();
    expect(t.translate(input).chunks).toEqual([]);
  });
});
