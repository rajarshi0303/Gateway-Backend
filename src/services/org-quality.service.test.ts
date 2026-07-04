import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Tests for the org-quality service's read shaping and sweep behavior. Seams: the
// Supabase client and env config — mirrors routing-metrics.service.test.ts.

vi.mock("../config/supabase", () => ({
  supabase: {
    from: vi.fn(),
    rpc: vi.fn(),
  },
}));

vi.mock("../config/env", () => ({
  env: {
    ORG_QUALITY_MIN_SCORED_COUNT: 20,
  },
}));

import { getOrgQualityScores, runQualitySweep } from "./org-quality.service";
import { supabase } from "../config/supabase";

const mockedSupabase = vi.mocked(supabase);

function mockRows(rows: unknown[]) {
  mockedSupabase.from.mockReturnValue({
    select: vi.fn().mockReturnValue({
      eq: vi.fn().mockResolvedValue({ data: rows, error: null }),
    }),
  } as never);
}

function mockRowsError(message: string) {
  mockedSupabase.from.mockReturnValue({
    select: vi.fn().mockReturnValue({
      eq: vi.fn().mockResolvedValue({ data: null, error: { message } }),
    }),
  } as never);
}

function row(overrides: Partial<Record<string, unknown>>) {
  return {
    dimension_type: "org",
    dimension_value: "",
    window_days: 1,
    quality_score: 82.4,
    scored_count: 340,
    sample_count: 512,
    prev_quality_score: 79.1,
    prev_scored_count: 298,
    computed_at: "2026-07-04T05:00:00Z",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.clearAllMocks();
});

// ---- getOrgQualityScores -----------------------------------------------------

describe("getOrgQualityScores", () => {
  it("shapes org-level rows into today/sevenDay/thirtyDay with a computed delta", async () => {
    mockRows([
      row({ window_days: 1, quality_score: 82.4, prev_quality_score: 79.1 }),
      row({ window_days: 7, quality_score: 80.1, prev_quality_score: 81.0 }),
      row({ window_days: 30, quality_score: 79.8, prev_quality_score: null, prev_scored_count: 0 }),
    ]);

    const result = await getOrgQualityScores("org_1");

    expect(result.org.today).toEqual({
      score: 82.4,
      scoredCount: 340,
      sampleCount: 512,
      prevScore: 79.1,
      delta: 3.3,
      insufficientData: false,
    });
    expect(result.org.sevenDay.delta).toBe(-0.9);
    // No prior-period data (brand-new org) → delta is null, not a misleading number.
    expect(result.org.thirtyDay.prevScore).toBeNull();
    expect(result.org.thirtyDay.delta).toBeNull();
  });

  it("buckets model/provider/feature rows into their respective drilldown arrays", async () => {
    mockRows([
      row({ window_days: 1 }),
      row({ window_days: 1, dimension_type: "model", dimension_value: "gpt-4o", scored_count: 50 }),
      row({ window_days: 7, dimension_type: "model", dimension_value: "gpt-4o", scored_count: 300 }),
      row({ window_days: 1, dimension_type: "provider", dimension_value: "openai" }),
      row({ window_days: 1, dimension_type: "feature", dimension_value: "chat-support" }),
    ]);

    const result = await getOrgQualityScores("org_1");

    expect(result.byModel).toHaveLength(1);
    expect(result.byModel[0].dimensionValue).toBe("gpt-4o");
    expect(result.byModel[0].today.scoredCount).toBe(50);
    expect(result.byModel[0].sevenDay.scoredCount).toBe(300);
    // Missing window for a dimension (e.g. no 30d row yet) reads as "no data", not an error.
    expect(result.byModel[0].thirtyDay.score).toBeNull();
    expect(result.byModel[0].thirtyDay.insufficientData).toBe(true);

    expect(result.byProvider).toHaveLength(1);
    expect(result.byProvider[0].dimensionValue).toBe("openai");
    expect(result.byFeature).toHaveLength(1);
    expect(result.byFeature[0].dimensionValue).toBe("chat-support");
  });

  it("flags insufficientData below the configured scored_count threshold", async () => {
    mockRows([row({ window_days: 1, scored_count: 19 })]);
    const result = await getOrgQualityScores("org_1");
    expect(result.org.today.insufficientData).toBe(true);

    mockRows([row({ window_days: 1, scored_count: 20 })]);
    const result2 = await getOrgQualityScores("org_1");
    expect(result2.org.today.insufficientData).toBe(false);
  });

  it("returns a fully-populated 'no data' shape for an org with zero rows", async () => {
    mockRows([]);
    const result = await getOrgQualityScores("org_new");

    expect(result.org.today).toEqual({
      score: null,
      scoredCount: 0,
      sampleCount: 0,
      prevScore: null,
      delta: null,
      insufficientData: true,
    });
    expect(result.byModel).toEqual([]);
    expect(result.byProvider).toEqual([]);
    expect(result.byFeature).toEqual([]);
    expect(result.computedAt).toBeNull();
  });

  it("fails open to the 'no data' shape on a DB error, never throws", async () => {
    mockRowsError("connection refused");
    const result = await getOrgQualityScores("org_1");
    expect(result.org.today.score).toBeNull();
    expect(result.byModel).toEqual([]);
  });
});

// ---- runQualitySweep ---------------------------------------------------------

describe("runQualitySweep", () => {
  it("calls refresh_org_quality_scores once per window (1, 7, 30) and sums rows upserted", async () => {
    mockedSupabase.rpc
      .mockResolvedValueOnce({ data: 3, error: null } as never)
      .mockResolvedValueOnce({ data: 5, error: null } as never)
      .mockResolvedValueOnce({ data: 2, error: null } as never);

    const result = await runQualitySweep();

    expect(mockedSupabase.rpc).toHaveBeenCalledTimes(3);
    expect(mockedSupabase.rpc).toHaveBeenNthCalledWith(1, "refresh_org_quality_scores", {
      p_window_days: 1,
    });
    expect(mockedSupabase.rpc).toHaveBeenNthCalledWith(2, "refresh_org_quality_scores", {
      p_window_days: 7,
    });
    expect(mockedSupabase.rpc).toHaveBeenNthCalledWith(3, "refresh_org_quality_scores", {
      p_window_days: 30,
    });
    expect(result.rowsUpserted).toBe(10);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("throws when any window's RPC call returns a DB error", async () => {
    mockedSupabase.rpc
      .mockResolvedValueOnce({ data: 3, error: null } as never)
      .mockResolvedValueOnce({ data: null, error: { message: "function not found" } } as never);

    await expect(runQualitySweep()).rejects.toThrow("org_quality_scores sweep failed");
  });
});
