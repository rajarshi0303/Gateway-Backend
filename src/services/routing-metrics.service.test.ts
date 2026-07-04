import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Tests for the routing-metrics service's cache behavior and sweep result handling.
// Seams: the Supabase client and env config. The catalog and engine are NOT imported
// here — those are exercised in engine.test.ts.

vi.mock("../config/supabase", () => ({
  supabase: {
    from: vi.fn(),
    rpc: vi.fn(),
  },
}));

vi.mock("../config/env", () => ({
  env: {
    ROUTING_METRICS_CACHE_TTL_MS: 30_000,
    ROUTING_METRICS_WINDOW_HOURS: 24,
  },
}));

import {
  getRoutingMetrics,
  runMetricsSweep,
  _resetCacheForTesting,
} from "./routing-metrics.service";
import { supabase } from "../config/supabase";

const mockedSupabase = vi.mocked(supabase);

// Simulate a successful Supabase .from().select() chain.
function mockSelect(rows: unknown[]) {
  mockedSupabase.from.mockReturnValue({
    select: vi.fn().mockResolvedValue({ data: rows, error: null }),
  } as never);
}

function mockSelectError(message: string) {
  mockedSupabase.from.mockReturnValue({
    select: vi.fn().mockResolvedValue({ data: null, error: { message } }),
  } as never);
}

// Two sample rows from the routing_metrics table.
const ROW_A = {
  provider: "openai",
  model: "gpt-5.4-nano",
  average_latency_ms: 1800,
  success_rate: "0.9900",
  error_rate: "0.0100",
  availability: "0.9500",
  request_count: 500,
  average_confidence: "88.50",
  evaluation_count: 42,
  live_quality_score: "88.50",
};

const ROW_B = {
  provider: "anthropic",
  model: "claude-haiku-4-5",
  average_latency_ms: null,
  success_rate: "0.0000",
  error_rate: "1.0000",
  availability: "0.0000",
  request_count: 120,
  // No quality data yet — nothing evaluated in the window.
  average_confidence: null,
  evaluation_count: 0,
  live_quality_score: null,
};

beforeEach(() => {
  _resetCacheForTesting();
  vi.clearAllMocks();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

// ---- getRoutingMetrics — cache behavior -------------------------------------

describe("getRoutingMetrics — cache", () => {
  it("returns a Map keyed by provider:model with correctly typed fields", async () => {
    mockSelect([ROW_A, ROW_B]);

    const map = await getRoutingMetrics();

    expect(map.size).toBe(2);

    const a = map.get("openai:gpt-5.4-nano");
    expect(a).toBeDefined();
    expect(a?.averageLatencyMs).toBe(1800);
    expect(a?.successRate).toBe(0.99);
    expect(a?.errorRate).toBe(0.01);
    expect(a?.availability).toBe(0.95);
    expect(a?.requestCount).toBe(500);
    expect(a?.averageConfidence).toBe(88.5);
    expect(a?.evaluationCount).toBe(42);
    expect(a?.liveQualityScore).toBe(88.5);

    // ROW_B has null average_latency_ms and no quality data.
    const b = map.get("anthropic:claude-haiku-4-5");
    expect(b?.averageLatencyMs).toBeNull();
    expect(b?.successRate).toBe(0);
    expect(b?.averageConfidence).toBeNull();
    expect(b?.evaluationCount).toBe(0);
    expect(b?.liveQualityScore).toBeNull();
  });

  it("returns the cached Map on the second call without hitting the DB", async () => {
    mockSelect([ROW_A]);

    await getRoutingMetrics(); // populates cache
    await getRoutingMetrics(); // should hit cache

    // The Supabase client should only have been called once.
    expect(mockedSupabase.from).toHaveBeenCalledTimes(1);
  });

  it("re-fetches from DB after the cache TTL expires", async () => {
    mockSelect([ROW_A]);

    await getRoutingMetrics(); // populates cache
    vi.advanceTimersByTime(30_001); // past the 30s TTL
    await getRoutingMetrics(); // cache expired → re-fetch

    expect(mockedSupabase.from).toHaveBeenCalledTimes(2);
  });

  it("returns an empty Map and does not cache when DB returns an error", async () => {
    mockSelectError("connection refused");

    const map = await getRoutingMetrics();
    expect(map.size).toBe(0);

    // Second call should also hit the DB (error result was not cached).
    mockSelect([ROW_A]);
    const map2 = await getRoutingMetrics();
    expect(map2.size).toBe(1);
    expect(mockedSupabase.from).toHaveBeenCalledTimes(2);
  });

  it("returns an empty Map and does not cache on an unexpected exception", async () => {
    mockedSupabase.from.mockImplementation(() => {
      throw new Error("unexpected boom");
    });

    const map = await getRoutingMetrics();
    expect(map.size).toBe(0);

    // Next call should retry the DB.
    mockSelect([ROW_A]);
    const map2 = await getRoutingMetrics();
    expect(map2.size).toBe(1);
  });
});

// ---- runMetricsSweep --------------------------------------------------------

describe("runMetricsSweep", () => {
  it("calls refresh_routing_metrics RPC with the configured window hours", async () => {
    mockedSupabase.rpc.mockResolvedValue({ data: 7, error: null } as never);

    const result = await runMetricsSweep();

    expect(mockedSupabase.rpc).toHaveBeenCalledWith("refresh_routing_metrics", {
      p_window_hours: 24,
    });
    expect(result.modelsUpserted).toBe(7);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("invalidates the in-memory cache on success so the next read re-fetches", async () => {
    // Populate the cache first.
    mockSelect([ROW_A]);
    await getRoutingMetrics();
    expect(mockedSupabase.from).toHaveBeenCalledTimes(1);

    // Sweep invalidates the cache.
    mockedSupabase.rpc.mockResolvedValue({ data: 1, error: null } as never);
    await runMetricsSweep();

    // Next getRoutingMetrics should hit the DB again.
    mockSelect([ROW_A, ROW_B]);
    await getRoutingMetrics();
    expect(mockedSupabase.from).toHaveBeenCalledTimes(2);
  });

  it("throws when the RPC returns a DB error", async () => {
    mockedSupabase.rpc.mockResolvedValue({
      data: null,
      error: { message: "function not found" },
    } as never);

    await expect(runMetricsSweep()).rejects.toThrow("routing_metrics sweep failed");
  });

  it("returns modelsUpserted: 0 when RPC returns non-numeric data", async () => {
    mockedSupabase.rpc.mockResolvedValue({ data: null, error: null } as never);

    const result = await runMetricsSweep();

    expect(result.modelsUpserted).toBe(0);
  });
});
