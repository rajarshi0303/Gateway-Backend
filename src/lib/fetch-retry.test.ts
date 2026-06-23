import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchWithRetry } from "./fetch-retry";
import type { RetryEvent } from "./fetch-retry";

// fetchWithRetry uses the global fetch, setTimeout (backoff), Math.random
// (jitter) and Date (Retry-After date parsing). We stub all four so the retry
// loop is fully deterministic:
//   - fetch is a queue of canned responses/errors,
//   - fake timers let us drive the backoff sleeps to completion,
//   - Math.random → 0 removes jitter so delays equal the base schedule,
//   - a fixed system time makes HTTP-date Retry-After parsing deterministic.

const FIXED_NOW = 1_700_000_000_000; // 2023-11-14T22:13:20Z

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(FIXED_NOW);
  vi.spyOn(Math, "random").mockReturnValue(0); // jitter = 0
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Drive the (timer-gated) retry loop to completion. runAllTimersAsync flushes
// pending timers AND the microtasks between them, so the whole loop resolves.
// We attach a no-op catch synchronously so a promise that rejects *during*
// runAllTimersAsync (before the caller awaits it) isn't flagged as an unhandled
// rejection; the returned promise still rejects for the caller's assertion.
async function settle<T>(p: Promise<T>): Promise<T> {
  p.catch(() => {});
  await vi.runAllTimersAsync();
  return p;
}

function ok(body = "ok"): Response {
  return new Response(body, { status: 200 });
}
function status(code: number, headers?: Record<string, string>): Response {
  return new Response("err", { status: code, headers });
}
function networkError(code: string, viaCause = true): Error {
  // undici surfaces socket failures as `TypeError: fetch failed` with the
  // socket error on `.cause`; some carry `.code` directly.
  return viaCause
    ? Object.assign(new TypeError("fetch failed"), { cause: { code } })
    : Object.assign(new Error("boom"), { code });
}

describe("fetchWithRetry — success / non-retryable (no retry)", () => {
  it("returns the first response on success without retrying", async () => {
    fetchMock.mockResolvedValueOnce(ok());
    const res = await settle(fetchWithRetry("https://up", { method: "POST" }));
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry a non-retryable 4xx", async () => {
    fetchMock.mockResolvedValueOnce(status(400));
    const res = await settle(fetchWithRetry("https://up", {}));
    expect(res.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry 501 Not Implemented (permanent)", async () => {
    fetchMock.mockResolvedValueOnce(status(501));
    const res = await settle(fetchWithRetry("https://up", {}));
    expect(res.status).toBe(501);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("fetchWithRetry — retryable statuses", () => {
  it("retries 429 then 500 and returns the final response, exhausting maxAttempts", async () => {
    fetchMock
      .mockResolvedValueOnce(status(429))
      .mockResolvedValueOnce(status(500))
      .mockResolvedValueOnce(status(503));
    const events: RetryEvent[] = [];
    const res = await settle(
      fetchWithRetry("https://up", {}, { onRetry: (e) => events.push(e) }),
    );
    expect(res.status).toBe(503); // last response returned after attempts exhausted
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // Two retries fired (before attempts 2 and 3) with the documented schedule.
    expect(events).toEqual([
      { attempt: 1, status: 429, delayMs: 500 },
      { attempt: 2, status: 500, delayMs: 1500 },
    ]);
  });

  it("succeeds on a later attempt and returns 200", async () => {
    fetchMock.mockResolvedValueOnce(status(503)).mockResolvedValueOnce(ok("recovered"));
    const res = await settle(fetchWithRetry("https://up", {}));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("recovered");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("honors a numeric Retry-After header over the default backoff", async () => {
    fetchMock
      .mockResolvedValueOnce(status(429, { "retry-after": "2" }))
      .mockResolvedValueOnce(ok());
    const events: RetryEvent[] = [];
    await settle(fetchWithRetry("https://up", {}, { onRetry: (e) => events.push(e) }));
    expect(events[0].delayMs).toBe(2000); // 2s, not the 500ms default
  });

  it("honors an HTTP-date Retry-After header", async () => {
    const future = new Date(FIXED_NOW + 5000).toUTCString();
    fetchMock
      .mockResolvedValueOnce(status(503, { "retry-after": future }))
      .mockResolvedValueOnce(ok());
    const events: RetryEvent[] = [];
    await settle(fetchWithRetry("https://up", {}, { onRetry: (e) => events.push(e) }));
    expect(events[0].delayMs).toBe(5000);
  });

  it("cancels the discarded response body before backing off", async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const retryable = { status: 503, headers: new Headers(), body: { cancel }, ok: false } as unknown as Response;
    fetchMock.mockResolvedValueOnce(retryable).mockResolvedValueOnce(ok());
    await settle(fetchWithRetry("https://up", {}));
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe("fetchWithRetry — network errors", () => {
  it("retries a transient socket error carried on .cause (ECONNRESET)", async () => {
    fetchMock.mockRejectedValueOnce(networkError("ECONNRESET")).mockResolvedValueOnce(ok());
    const events: RetryEvent[] = [];
    const res = await settle(
      fetchWithRetry("https://up", {}, { onRetry: (e) => events.push(e) }),
    );
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Network-error retry events carry no status.
    expect(events[0]).toEqual({ attempt: 1, delayMs: 500 });
    expect(events[0].status).toBeUndefined();
  });

  it("retries a transient socket error carried on .code directly (ETIMEDOUT)", async () => {
    fetchMock.mockRejectedValueOnce(networkError("ETIMEDOUT", false)).mockResolvedValueOnce(ok());
    const res = await settle(fetchWithRetry("https://up", {}));
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rethrows a non-retryable network error without retrying (ECONNREFUSED)", async () => {
    fetchMock.mockRejectedValueOnce(networkError("ECONNREFUSED"));
    await expect(settle(fetchWithRetry("https://up", {}))).rejects.toThrow(/fetch failed/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rethrows a retryable network error once maxAttempts is exhausted", async () => {
    fetchMock
      .mockRejectedValueOnce(networkError("ECONNRESET"))
      .mockRejectedValueOnce(networkError("ECONNRESET"))
      .mockRejectedValueOnce(networkError("ECONNRESET"));
    await expect(settle(fetchWithRetry("https://up", {}))).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(3); // default maxAttempts
  });
});

describe("fetchWithRetry — abort handling", () => {
  it("does not retry when the caller's signal is already aborted (terminal)", async () => {
    const controller = new AbortController();
    controller.abort();
    // fetch resolves to a retryable status, but the aborted signal makes the
    // backoff sleep reject immediately — the abort is terminal, never retried.
    fetchMock.mockResolvedValueOnce(status(503));
    await expect(
      settle(fetchWithRetry("https://up", { signal: controller.signal })),
    ).rejects.toThrow(/abort/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("propagates a fetch rejection unretried when the signal is aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    fetchMock.mockRejectedValueOnce(new DOMException("Aborted", "AbortError"));
    await expect(
      settle(fetchWithRetry("https://up", { signal: controller.signal })),
    ).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("respects maxAttempts override", async () => {
    fetchMock.mockResolvedValue(status(503));
    const res = await settle(fetchWithRetry("https://up", {}, { maxAttempts: 2 }));
    expect(res.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
