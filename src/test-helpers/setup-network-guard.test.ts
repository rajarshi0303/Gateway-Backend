import { afterEach, describe, expect, it, vi } from "vitest";

// Verifies the network guard installed by setup-network-guard.ts: the default
// (un-stubbed) global fetch throws, while a stubbed fetch works normally.

describe("test network guard", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("throws when an un-stubbed global fetch is called", async () => {
    // No vi.stubGlobal here → fetch is the guard installed by the setup file.
    await expect(fetch("https://api.openai.com/v1/chat/completions")).rejects.toThrow(
      /Blocked real network call/,
    );
  });

  it("lets a test-stubbed fetch through (the normal pattern)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("ok", { status: 200 })));
    const res = await fetch("https://example.test");
    expect(res.status).toBe(200);
  });

  it("restores the guard after unstubbing", async () => {
    vi.stubGlobal("fetch", vi.fn());
    vi.unstubAllGlobals();
    await expect(fetch("https://example.test")).rejects.toThrow(/Blocked real network call/);
  });
});
