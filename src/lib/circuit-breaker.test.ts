import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOpen, recordFailure, recordSuccess } from "./circuit-breaker";

const OPEN_DURATION_MS = 5 * 60 * 1_000;

// The breaker map is module-global. Use a distinct provider name per test and
// reset it in afterEach so state never leaks between tests.
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("circuit breaker", () => {
  it("is closed for an untracked provider", () => {
    expect(isOpen("cb-untracked")).toBe(false);
  });

  it("opens on recordFailure and stays open within the window", () => {
    recordSuccess("cb-open"); // ensure clean
    recordFailure("cb-open");
    expect(isOpen("cb-open")).toBe(true);

    // Just before expiry it is still open.
    vi.setSystemTime(OPEN_DURATION_MS - 1);
    expect(isOpen("cb-open")).toBe(true);
  });

  it("auto-resets (lazily) once the window has elapsed", () => {
    recordFailure("cb-expire");
    expect(isOpen("cb-expire")).toBe(true);

    // At/after openUntil the probe finds it closed and evicts the entry.
    vi.setSystemTime(OPEN_DURATION_MS);
    expect(isOpen("cb-expire")).toBe(false);
    // Still closed on a subsequent check (entry was deleted).
    expect(isOpen("cb-expire")).toBe(false);
  });

  it("recordSuccess closes an open breaker", () => {
    recordFailure("cb-recover");
    expect(isOpen("cb-recover")).toBe(true);
    recordSuccess("cb-recover");
    expect(isOpen("cb-recover")).toBe(false);
  });

  it("recordSuccess is a no-op on an already-closed breaker", () => {
    expect(() => recordSuccess("cb-noop")).not.toThrow();
    expect(isOpen("cb-noop")).toBe(false);
  });

  it("recordFailure refreshes the window from the latest failure time", () => {
    recordFailure("cb-extend");
    // Advance partway, then fail again — window should extend from the new time.
    vi.setSystemTime(OPEN_DURATION_MS - 1_000);
    recordFailure("cb-extend");
    // Past the original window but within the refreshed one.
    vi.setSystemTime(OPEN_DURATION_MS + 1_000);
    expect(isOpen("cb-extend")).toBe(true);
  });
});
