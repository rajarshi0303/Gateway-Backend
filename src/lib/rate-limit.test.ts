import { describe, expect, it } from "vitest";
import {
  classifyUpstreamError,
  extractRateLimitSnapshot,
  rateLimitLogFields,
} from "./rate-limit";

function responseWithHeaders(headers: Record<string, string>): globalThis.Response {
  return new Response(null, { headers });
}

describe("classifyUpstreamError", () => {
  it("classifies a bare 429 as rate_limit", () => {
    expect(classifyUpstreamError(429)).toBe("rate_limit");
  });

  it("classifies a 429 with insufficient_quota code as quota_exceeded", () => {
    const body = JSON.stringify({ error: { code: "insufficient_quota" } });
    expect(classifyUpstreamError(429, body)).toBe("quota_exceeded");
  });

  it("classifies a 429 with insufficient_quota type as quota_exceeded", () => {
    const body = JSON.stringify({ error: { type: "insufficient_quota" } });
    expect(classifyUpstreamError(429, body)).toBe("quota_exceeded");
  });

  it("falls back to rate_limit when the 429 body is non-JSON", () => {
    expect(classifyUpstreamError(429, "Too Many Requests")).toBe("rate_limit");
  });

  it("classifies 5xx (except 501) as upstream_error", () => {
    expect(classifyUpstreamError(500)).toBe("upstream_error");
    expect(classifyUpstreamError(503)).toBe("upstream_error");
  });

  it("classifies 501 and other 4xx as upstream_client_error", () => {
    expect(classifyUpstreamError(501)).toBe("upstream_client_error");
    expect(classifyUpstreamError(400)).toBe("upstream_client_error");
    expect(classifyUpstreamError(401)).toBe("upstream_client_error");
  });

  it("classifies an OpenAI context_length_exceeded 400 as token_limit", () => {
    const body = JSON.stringify({
      error: { code: "context_length_exceeded", type: "invalid_request_error" },
    });
    expect(classifyUpstreamError(400, body)).toBe("token_limit");
  });

  it("classifies a 400 whose message mentions maximum context length as token_limit", () => {
    const body = JSON.stringify({
      error: { message: "This model's maximum context length is 8192 tokens." },
    });
    expect(classifyUpstreamError(400, body)).toBe("token_limit");
  });

  it("classifies an Anthropic 'prompt is too long' 400 as token_limit", () => {
    const body = JSON.stringify({
      error: { type: "invalid_request_error", message: "prompt is too long: 250000 tokens" },
    });
    expect(classifyUpstreamError(400, body)).toBe("token_limit");
  });

  it("classifies a 413 context-length body as token_limit", () => {
    expect(classifyUpstreamError(413, "reduce the length of the messages")).toBe(
      "token_limit",
    );
  });

  it("keeps a generic 400 (no context-length signal) as upstream_client_error", () => {
    const body = JSON.stringify({ error: { message: "Invalid 'temperature': must be <= 2" } });
    expect(classifyUpstreamError(400, body)).toBe("upstream_client_error");
  });

  it("does not treat a 500 mentioning context as token_limit (status-gated)", () => {
    expect(classifyUpstreamError(500, "maximum context length")).toBe("upstream_error");
  });
});

describe("extractRateLimitSnapshot — OpenAI", () => {
  it("parses Go-style duration resets relative to nowMs", () => {
    const snap = extractRateLimitSnapshot(
      responseWithHeaders({
        "x-ratelimit-limit-requests": "60",
        "x-ratelimit-remaining-requests": "59",
        "x-ratelimit-reset-requests": "1s",
        "x-ratelimit-limit-tokens": "150000",
        "x-ratelimit-remaining-tokens": "149000",
        "x-ratelimit-reset-tokens": "6m0s",
      }),
      "openai",
      0, // fixed nowMs for deterministic resetAt
    );

    expect(snap?.requests).toEqual({
      limit: 60,
      remaining: 59,
      resetAt: "1970-01-01T00:00:01.000Z",
    });
    expect(snap?.tokens?.limit).toBe(150000);
    expect(snap?.tokens?.resetAt).toBe("1970-01-01T00:06:00.000Z");
  });

  it("returns null when no rate-limit headers are present", () => {
    expect(extractRateLimitSnapshot(responseWithHeaders({}), "openai", 0)).toBeNull();
  });

  it("omits fields whose headers are absent", () => {
    const snap = extractRateLimitSnapshot(
      responseWithHeaders({ "x-ratelimit-remaining-requests": "5" }),
      "openai",
      0,
    );
    expect(snap?.requests).toEqual({ remaining: 5 });
    expect(snap?.tokens).toBeUndefined();
  });

  it("captures retry-after seconds", () => {
    const snap = extractRateLimitSnapshot(
      responseWithHeaders({ "retry-after": "30" }),
      "openai",
      0,
    );
    expect(snap?.retryAfterSeconds).toBe(30);
  });
});

describe("extractRateLimitSnapshot — Anthropic", () => {
  it("passes RFC 3339 reset timestamps through as ISO strings", () => {
    const snap = extractRateLimitSnapshot(
      responseWithHeaders({
        "anthropic-ratelimit-requests-limit": "1000",
        "anthropic-ratelimit-requests-remaining": "999",
        "anthropic-ratelimit-requests-reset": "2025-01-01T00:00:00Z",
        "anthropic-ratelimit-input-tokens-limit": "20000",
        "anthropic-ratelimit-input-tokens-remaining": "19000",
      }),
      "anthropic",
      0,
    );
    expect(snap?.requests?.resetAt).toBe("2025-01-01T00:00:00.000Z");
    expect(snap?.inputTokens).toEqual({ limit: 20000, remaining: 19000 });
  });
});

describe("rateLimitLogFields", () => {
  it("returns an empty object for a null snapshot", () => {
    expect(rateLimitLogFields(null)).toEqual({});
  });

  it("flattens the operationally useful scalars only", () => {
    const fields = rateLimitLogFields({
      retryAfterSeconds: 12,
      requests: { limit: 60, remaining: 59, resetAt: "2025-01-01T00:00:00.000Z" },
      tokens: { limit: 150000, remaining: 149000 },
    });
    expect(fields).toEqual({
      retryAfterSeconds: 12,
      requestsRemaining: 59,
      requestsLimit: 60,
      tokensRemaining: 149000,
      tokensLimit: 150000,
    });
  });
});
