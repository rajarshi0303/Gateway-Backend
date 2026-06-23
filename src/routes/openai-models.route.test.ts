import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { getRouteHandler, makeReq, makeRes } from "../test-helpers/proxy-handler";

// GET /openai/v1/models — an OpenAI-only, body-less control-plane passthrough.
// It forwards the org's OpenAI key to OpenAI's /v1/models, returns the body
// verbatim, and writes NO request_logs row (a models list has no tokens/cost).
// Mock seams: the provider-key fetch and the upstream fetch. buildModelsUpstream
// + the observability-header forwarding stay real.

vi.mock("../services/provider-keys.service", () => ({
  getDecryptedProviderKey: vi.fn(),
}));
vi.mock("../lib/fetch-retry", () => ({ fetchWithRetry: vi.fn() }));

import { getDecryptedProviderKey } from "../services/provider-keys.service";
import { fetchWithRetry } from "../lib/fetch-retry";
import modelsRouter from "./openai-models.route";

const mockedKey = vi.mocked(getDecryptedProviderKey);
const mockedFetch = vi.mocked(fetchWithRetry);

const handler = getRouteHandler(modelsRouter, "GET", "/v1/models");

async function invoke(extras?: Partial<Request>) {
  const req = makeReq(undefined, undefined, extras);
  const res = makeRes();
  await handler(req as never, res as never, () => {});
  return { req, res };
}

beforeEach(() => {
  mockedKey.mockResolvedValue("sk-test");
});
afterEach(() => vi.clearAllMocks());

describe("GET /v1/models", () => {
  it("forwards the upstream list verbatim and sets the gateway request id header", async () => {
    mockedFetch.mockResolvedValue(
      new Response(JSON.stringify({ object: "list", data: [{ id: "gpt-4o" }] }), {
        status: 200,
        headers: { "content-type": "application/json", "x-request-id": "req_up_1" },
      }) as never,
    );

    const { res } = await invoke();

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('"gpt-4o"');
    expect(res.headers["content-type"]).toBe("application/json");
    // Gateway request id is always set; provider request id forwarded.
    expect(res.headers["x-gateway-request-id"]).toMatch(/^req_/);
    expect(res.headers["x-request-id"]).toBe("req_up_1");
    // The org's OpenAI key was the one fetched.
    expect(mockedKey).toHaveBeenCalledWith({ orgId: "org_1", provider: "openai" });
  });

  it("returns 400 when the org has no OpenAI key configured", async () => {
    mockedKey.mockResolvedValue(null);

    const { res } = await invoke();

    expect(res.statusCode).toBe(400);
    expect((res.jsonBody as any).error.code).toBe("missing_provider_key");
    // Never reached the upstream.
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it("forwards an upstream error (e.g. a bad key → 401) verbatim", async () => {
    mockedFetch.mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "Invalid API key" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }) as never,
    );

    const { res } = await invoke();

    expect(res.statusCode).toBe(401);
    expect(res.body).toContain("Invalid API key");
  });

  it("maps an upstream network failure to 502", async () => {
    mockedFetch.mockRejectedValue(new Error("ECONNRESET"));

    const { res } = await invoke();

    expect(res.statusCode).toBe(502);
    expect((res.jsonBody as any).error.type).toBe("gateway_error");
  });
});
