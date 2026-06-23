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
