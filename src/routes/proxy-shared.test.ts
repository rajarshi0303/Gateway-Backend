import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAttemptDeadline,
  DEFAULT_PER_ATTEMPT_TIMEOUT_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  extractStreamedAssistantText,
  MAX_TOTAL_TIMEOUT_MS,
  MIN_PER_ATTEMPT_TIMEOUT_MS,
  MIN_TOTAL_TIMEOUT_MS,
  PerAttemptTimeoutError,
  pickMetadata,
  resolvePerAttemptTimeoutMs,
  resolveTotalTimeoutMs,
  stripGatewayMetadata,
} from "./proxy-shared";
import type { OpenAIShapedRequest } from "../providers/types";

// ---- extractStreamedAssistantText (streaming output-guardrail assembly) ----

describe("extractStreamedAssistantText", () => {
  // Build an SSE stream the way the route assembles responseParts.join("").
  function sse(...payloads: unknown[]): string {
    return payloads.map((p) => `data: ${JSON.stringify(p)}\n\n`).join("");
  }

  it("concatenates delta.content across chunks", () => {
    const stream = sse(
      { choices: [{ delta: { content: "Hello" } }] },
      { choices: [{ delta: { content: ", " } }] },
      { choices: [{ delta: { content: "world" } }] },
    );
    expect(extractStreamedAssistantText(stream)).toBe("Hello, world");
  });

  it("skips the [DONE] sentinel and non-JSON gateway_metadata events", () => {
    const stream =
      `event: gateway_metadata\ndata: ${JSON.stringify({ cost_usd: 0.01 })}\n\n` +
      sse({ choices: [{ delta: { content: "hi" } }] }) +
      `data: [DONE]\n\n`;
    // gateway_metadata's data IS valid JSON but has no choices[] → ignored.
    expect(extractStreamedAssistantText(stream)).toBe("hi");
  });

  it("ignores chunks without string content (role-only, tool_calls, null content)", () => {
    const stream = sse(
      { choices: [{ delta: { role: "assistant" } }] },
      { choices: [{ delta: { content: null } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0 }] } }] },
      { choices: [{ delta: { content: "text" } }] },
    );
    expect(extractStreamedAssistantText(stream)).toBe("text");
  });

  it("tolerates CRLF line endings and a leading space after data:", () => {
    const stream =
      `data: ${JSON.stringify({ choices: [{ delta: { content: "a" } }] })}\r\n\r\n` +
      `data: ${JSON.stringify({ choices: [{ delta: { content: "b" } }] })}\r\n\r\n`;
    expect(extractStreamedAssistantText(stream)).toBe("ab");
  });

  it("returns an empty string for non-JSON data lines", () => {
    expect(extractStreamedAssistantText("data: not json\n\n")).toBe("");
  });
});

// ---- Timeout resolution -----------------------------------------------------

describe("resolveTotalTimeoutMs", () => {
  it("defaults when unset or non-finite", () => {
    expect(resolveTotalTimeoutMs(undefined)).toBe(DEFAULT_TOTAL_TIMEOUT_MS);
    expect(resolveTotalTimeoutMs(NaN)).toBe(DEFAULT_TOTAL_TIMEOUT_MS);
  });
  it("clamps into [MIN, MAX] and floors", () => {
    expect(resolveTotalTimeoutMs(100)).toBe(MIN_TOTAL_TIMEOUT_MS);
    expect(resolveTotalTimeoutMs(10_000_000)).toBe(MAX_TOTAL_TIMEOUT_MS);
    expect(resolveTotalTimeoutMs(5000.9)).toBe(5000);
  });
});

describe("resolvePerAttemptTimeoutMs", () => {
  it("defaults to the per-attempt default when unset AND a fallback chain is active", () => {
    expect(resolvePerAttemptTimeoutMs(undefined, DEFAULT_TOTAL_TIMEOUT_MS, true)).toBe(
      DEFAULT_PER_ATTEMPT_TIMEOUT_MS,
    );
  });

  it("defaults to the full total budget for a lone attempt (no extra tightening)", () => {
    expect(resolvePerAttemptTimeoutMs(undefined, 200_000, false)).toBe(200_000);
  });

  it("clamps an explicit value into [MIN, totalMs] and floors", () => {
    expect(resolvePerAttemptTimeoutMs(100, 60_000, true)).toBe(MIN_PER_ATTEMPT_TIMEOUT_MS);
    expect(resolvePerAttemptTimeoutMs(120_000, 60_000, true)).toBe(60_000); // capped at total
    expect(resolvePerAttemptTimeoutMs(5000.9, 60_000, true)).toBe(5000);
  });
});

describe("PerAttemptTimeoutError", () => {
  it("carries provider/model/perAttemptMs and a descriptive message", () => {
    const err = new PerAttemptTimeoutError("openai", "gpt-4o", 1234);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("PerAttemptTimeoutError");
    expect(err.provider).toBe("openai");
    expect(err.model).toBe("gpt-4o");
    expect(err.perAttemptMs).toBe(1234);
    expect(err.message).toContain("1234");
  });
});

// ---- createAttemptDeadline (per-attempt timeout primitive) ------------------

describe("createAttemptDeadline", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("aborts and reports timedOut when the per-attempt timer fires", () => {
    const parent = new AbortController();
    const d = createAttemptDeadline(parent.signal, 1000);
    expect(d.signal.aborted).toBe(false);
    expect(d.timedOut()).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(d.signal.aborted).toBe(true);
    expect(d.timedOut()).toBe(true);
  });

  it("propagates a parent abort to the child without flagging timedOut", () => {
    const parent = new AbortController();
    const d = createAttemptDeadline(parent.signal, 60_000);
    parent.abort();
    expect(d.signal.aborted).toBe(true);
    expect(d.timedOut()).toBe(false); // parent abort, not a per-attempt timeout
  });

  it("aborts immediately when the parent is already aborted at creation", () => {
    const parent = new AbortController();
    parent.abort();
    const d = createAttemptDeadline(parent.signal, 60_000);
    expect(d.signal.aborted).toBe(true);
  });

  it("clearTimer stops the timer so a later tick does not abort", () => {
    const parent = new AbortController();
    const d = createAttemptDeadline(parent.signal, 1000);
    d.clearTimer();
    vi.advanceTimersByTime(5000);
    expect(d.signal.aborted).toBe(false);
    expect(d.timedOut()).toBe(false);
  });

  it("dispose unlinks from the parent so a later parent abort is ignored", () => {
    const parent = new AbortController();
    const d = createAttemptDeadline(parent.signal, 1000);
    d.dispose();
    parent.abort();
    vi.advanceTimersByTime(5000);
    expect(d.signal.aborted).toBe(false);
  });
});

// ---- pickMetadata (persisted metadata extraction) ---------------------------

describe("pickMetadata", () => {
  // Build a request whose only relevant field is `metadata`.
  function req(metadata: unknown): OpenAIShapedRequest {
    return { model: "gpt-4o", metadata } as OpenAIShapedRequest;
  }

  it("keeps only the supported keys and ignores arbitrary extras", () => {
    expect(
      pickMetadata(
        req({
          env: "production",
          feature: "chatbot",
          customer_user_id: "usr_8a92c4f1",
          prompt_name: "Customer Support Bot",
          prompt_version: "v2",
          tenant: "acme",
          experiment: "v2",
          anything: "else",
        }),
      ),
    ).toEqual({
      env: "production",
      feature: "chatbot",
      customer_user_id: "usr_8a92c4f1",
      prompt_name: "Customer Support Bot",
      prompt_version: "v2",
    });
  });

  it("persists the prompt-analytics tags (prompt_name, prompt_version) on their own", () => {
    expect(
      pickMetadata(req({ prompt_name: "Customer Support Bot", prompt_version: "v2" })),
    ).toEqual({ prompt_name: "Customer Support Bot", prompt_version: "v2" });
  });

  it("returns only the supported keys that are present", () => {
    expect(pickMetadata(req({ env: "staging", tenant: "acme" }))).toEqual({
      env: "staging",
    });
  });

  it("coerces number and boolean values to strings", () => {
    expect(
      pickMetadata(req({ env: 1, feature: true, customer_user_id: false })),
    ).toEqual({ env: "1", feature: "true", customer_user_id: "false" });
  });

  it("ignores object, array, null, and undefined values for supported keys", () => {
    expect(
      pickMetadata(
        req({ env: { a: 1 }, feature: ["x"], customer_user_id: null }),
      ),
    ).toBeUndefined();
  });

  it("truncates a supported value longer than 512 characters to 512", () => {
    const result = pickMetadata(req({ feature: "x".repeat(600) }));
    expect(result?.feature).toHaveLength(512);
  });

  it("returns undefined when no supported key is present", () => {
    expect(pickMetadata(req({ tenant: "acme", experiment: "v2" }))).toBeUndefined();
  });

  it("returns undefined when metadata is missing, not an object, or an array", () => {
    expect(pickMetadata(req(undefined))).toBeUndefined();
    expect(pickMetadata(req("nope"))).toBeUndefined();
    expect(pickMetadata(req([{ env: "production" }]))).toBeUndefined();
  });
});

// ---- stripGatewayMetadata (gateway-only metadata removed before forwarding) --

describe("stripGatewayMetadata", () => {
  // Build a request whose only relevant field is `metadata`.
  function req(metadata: unknown): OpenAIShapedRequest {
    return { model: "gpt-4o", metadata } as OpenAIShapedRequest;
  }

  it("drops the metadata field entirely when only gateway-only keys are present", () => {
    const out = stripGatewayMetadata(
      req({
        env: "production",
        feature: "chatbot",
        customer_user_id: "usr_1",
        prompt_name: "Customer Support Bot",
        prompt_version: "v2",
      }),
    );
    expect("metadata" in out).toBe(false);
  });

  it("strips prompt-analytics tags so they are never forwarded upstream", () => {
    const out = stripGatewayMetadata(
      req({ prompt_name: "Customer Support Bot", prompt_version: "v2", tenant: "acme" }),
    );
    // Platform-only tags are removed; genuinely user-defined keys still forward.
    expect(out.metadata).toEqual({ tenant: "acme" });
  });

  it("removes gateway-only keys but forwards remaining user-defined keys", () => {
    const out = stripGatewayMetadata(
      req({
        env: "production",
        feature: "chatbot",
        customer_user_id: "usr_1",
        tenant: "acme",
        experiment: "v2",
      }),
    );
    expect(out.metadata).toEqual({ tenant: "acme", experiment: "v2" });
  });

  it("forwards metadata unchanged when it contains only user-defined keys", () => {
    const out = stripGatewayMetadata(req({ tenant: "acme", experiment: "v2" }));
    expect(out.metadata).toEqual({ tenant: "acme", experiment: "v2" });
  });

  it("never sets store implicitly", () => {
    const out = stripGatewayMetadata(req({ tenant: "acme" }));
    expect("store" in out).toBe(false);
  });

  it("does not mutate the caller's original body or metadata object", () => {
    const original = req({ env: "production", tenant: "acme" });
    const out = stripGatewayMetadata(original);
    // Original is preserved verbatim for the audit log; the returned body is new.
    expect(original.metadata).toEqual({ env: "production", tenant: "acme" });
    expect(out).not.toBe(original);
    expect(out.metadata).not.toBe(original.metadata);
    expect(out.metadata).toEqual({ tenant: "acme" });
  });

  it("leaves the body untouched when metadata is missing, not an object, or an array", () => {
    const missing = req(undefined);
    expect(stripGatewayMetadata(missing)).toBe(missing);
    const str = req("nope");
    expect(stripGatewayMetadata(str)).toBe(str);
    const arr = req([{ env: "production" }]);
    expect(stripGatewayMetadata(arr)).toBe(arr);
  });
});
