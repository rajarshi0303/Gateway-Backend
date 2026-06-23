import { describe, expect, it } from "vitest";
import { getAdapter, selectAdapter } from "./registry";

describe("selectAdapter — explicit provider/model namespace", () => {
  it("resolves a known prefix and strips it from the model", () => {
    const sel = selectAdapter("anthropic/claude-3-5-sonnet");
    expect(sel?.adapter.id).toBe("anthropic");
    expect(sel?.providerModel).toBe("claude-3-5-sonnet");
  });

  it("preserves further slashes in the stripped model name", () => {
    const sel = selectAdapter("openai/org/gpt-4o");
    expect(sel?.adapter.id).toBe("openai");
    expect(sel?.providerModel).toBe("org/gpt-4o");
  });

  it("returns null for an unknown provider prefix", () => {
    expect(selectAdapter("cohere/command-r")).toBeNull();
  });

  it("lets the namespace win over an agreeing override", () => {
    const sel = selectAdapter("anthropic/claude-3-haiku", "anthropic");
    expect(sel?.adapter.id).toBe("anthropic");
    expect(sel?.providerModel).toBe("claude-3-haiku");
  });

  it("returns null when the override conflicts with the namespace", () => {
    expect(selectAdapter("anthropic/claude-3-haiku", "openai")).toBeNull();
  });
});

describe("selectAdapter — override (provider_options)", () => {
  it("uses the override adapter and resolves the model through it", () => {
    const sel = selectAdapter("gpt-4o", "openai");
    expect(sel?.adapter.id).toBe("openai");
    expect(sel?.providerModel).toBe("gpt-4o");
  });

  it("falls back to the canonical name when the override adapter doesn't claim it", () => {
    // openai's resolveModel returns null for a non-OpenAI name, so providerModel
    // is the canonical string passed through unchanged.
    const sel = selectAdapter("some-custom-model", "openai");
    expect(sel?.adapter.id).toBe("openai");
    expect(sel?.providerModel).toBe("some-custom-model");
  });

  it("returns null for an unknown override id", () => {
    // @ts-expect-error — exercising the runtime guard with an invalid provider id
    expect(selectAdapter("gpt-4o", "mistral")).toBeNull();
  });
});

describe("selectAdapter — inference (no namespace, no override)", () => {
  it("routes gpt-* to the openai adapter", () => {
    expect(selectAdapter("gpt-4o-mini")?.adapter.id).toBe("openai");
  });

  it("routes o-series reasoning models to the openai adapter", () => {
    expect(selectAdapter("o3-mini")?.adapter.id).toBe("openai");
  });

  it("routes claude-* to the anthropic adapter", () => {
    expect(selectAdapter("claude-3-5-sonnet")?.adapter.id).toBe("anthropic");
  });

  it("returns null when no adapter claims the model", () => {
    expect(selectAdapter("gemini-1.5-pro")).toBeNull();
  });
});

describe("getAdapter", () => {
  it("returns the registered adapter by id", () => {
    expect(getAdapter("openai")?.id).toBe("openai");
    expect(getAdapter("anthropic")?.id).toBe("anthropic");
  });

  it("returns null for an unregistered provider id", () => {
    expect(getAdapter("google")).toBeNull();
  });
});
