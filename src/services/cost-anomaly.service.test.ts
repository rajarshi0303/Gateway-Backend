import { beforeEach, describe, expect, it, vi } from "vitest";

// Behavior tests for the cost-anomaly sweep. The detection decision (guards +
// multiplier comparison) runs for real; the seams are mocked: the Supabase client,
// env config, the budget-service helpers (config read + audit write), the admin
// lookup, and email delivery.

vi.mock("../config/supabase", () => ({
  supabase: { from: vi.fn(), rpc: vi.fn() },
}));

vi.mock("../config/env", () => ({
  env: { ANOMALY_LOOKBACK_DAYS: 30, ANOMALY_MIN_DAYS_WITH_DATA: 7 },
}));

vi.mock("./budget.service", () => ({
  getAnomalyConfig: vi.fn(),
  recordBudgetAction: vi.fn().mockResolvedValue(undefined),
  currentPeriodStart: vi.fn().mockReturnValue("2026-07-01"),
}));

vi.mock("./org-admins.service", () => ({
  getOrgAdminEmails: vi.fn().mockResolvedValue([]),
}));

vi.mock("./email.service", () => ({
  sendBudgetAlertEmail: vi.fn().mockResolvedValue(undefined),
}));

import { runAnomalySweep } from "./cost-anomaly.service";
import { supabase } from "../config/supabase";
import { getAnomalyConfig, recordBudgetAction } from "./budget.service";
import { getOrgAdminEmails } from "./org-admins.service";
import { sendBudgetAlertEmail } from "./email.service";

const mockedSupabase = vi.mocked(supabase);
const mockedGetAnomalyConfig = vi.mocked(getAnomalyConfig);
const mockedRecordBudgetAction = vi.mocked(recordBudgetAction);
const mockedGetOrgAdminEmails = vi.mocked(getOrgAdminEmails);
const mockedSendEmail = vi.mocked(sendBudgetAlertEmail);

// Default enabled config: flag a day at >= 3x baseline, floor $1/day.
const DEFAULT_CONFIG = { thresholdMultiplier: 3, minDailySpendUsd: 1 };

// A "typical $18/day, today $420" spike — a clear anomaly (23.33x) with full history.
const SPIKE_SCAN = {
  target_date: "2026-07-01",
  spend_usd: 420,
  baseline_avg_usd: 18,
  ratio: 23.33,
  lookback_days: 30,
  days_with_data: 30,
  by_provider: [{ provider: "openai", spend_usd: 420 }],
  by_model: [{ model: "gpt-5.4", spend_usd: 420 }],
};

/**
 * Wire the Supabase mock: one org in the sweep, a scan result from the RPC, and an
 * optional pre-existing cost_anomalies row. Returns the upsert spy for assertions.
 */
function setup(opts: {
  scan: unknown;
  existing?: unknown;
  existErr?: { message: string } | null;
  upsertErr?: { message: string } | null;
  orgs?: { clerk_org_id: string }[];
}) {
  const { scan, existing = null, existErr = null, upsertErr = null } = opts;
  const orgs = opts.orgs ?? [{ clerk_org_id: "org_1" }];
  const upsertSpy = vi.fn().mockResolvedValue({ error: upsertErr });

  mockedSupabase.rpc.mockResolvedValue({ data: scan, error: null } as never);
  mockedSupabase.from.mockImplementation(((table: string) => {
    if (table === "organizations") {
      return { select: vi.fn().mockResolvedValue({ data: orgs, error: null }) };
    }
    if (table === "cost_anomalies") {
      return {
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: existing, error: existErr }),
            }),
          }),
        }),
        upsert: upsertSpy,
      };
    }
    throw new Error(`unexpected from(${table})`);
  }) as never);

  return upsertSpy;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedGetAnomalyConfig.mockResolvedValue({ ...DEFAULT_CONFIG });
  mockedGetOrgAdminEmails.mockResolvedValue([]);
});

describe("runAnomalySweep — detection", () => {
  it("flags an anomaly and alerts when a day is >= the multiplier over baseline", async () => {
    mockedGetOrgAdminEmails.mockResolvedValue(["admin@org.com"]);
    const upsert = setup({ scan: SPIKE_SCAN });

    const result = await runAnomalySweep();

    expect(result.anomaliesDetected).toBe(1);
    expect(result.alertsSent).toBe(1);
    expect(result.errors).toBe(0);

    // Persisted with the real computed numbers.
    expect(upsert).toHaveBeenCalledTimes(1);
    const [row, onConflict] = upsert.mock.calls[0];
    expect(row).toMatchObject({
      clerk_org_id: "org_1",
      spend_usd: 420,
      baseline_avg_usd: 18,
      ratio: 23.33,
      threshold_multiplier: 3,
    });
    expect(onConflict).toEqual({ onConflict: "clerk_org_id,anomaly_date" });

    // Detect-once side effects fired for the new anomaly.
    expect(mockedRecordBudgetAction).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: "org_1", action: "anomaly_detected" }),
    );
    expect(mockedSendEmail).toHaveBeenCalledTimes(1);
    expect(mockedSendEmail.mock.calls[0][0].to).toEqual(["admin@org.com"]);
  });

  it("calls cost_anomaly_scan with the configured lookback window", async () => {
    setup({ scan: SPIKE_SCAN });
    await runAnomalySweep();
    expect(mockedSupabase.rpc).toHaveBeenCalledWith(
      "cost_anomaly_scan",
      expect.objectContaining({ p_org_id: "org_1", p_lookback_days: 30 }),
    );
  });

  it("does not flag when the ratio is below the multiplier", async () => {
    const upsert = setup({
      scan: { ...SPIKE_SCAN, spend_usd: 36, baseline_avg_usd: 18, ratio: 2 },
    });

    const result = await runAnomalySweep();

    expect(result.anomaliesDetected).toBe(0);
    expect(upsert).not.toHaveBeenCalled();
    expect(mockedRecordBudgetAction).not.toHaveBeenCalled();
    expect(mockedSendEmail).not.toHaveBeenCalled();
  });

  it("does not flag when the day's spend is below the min-daily-spend floor", async () => {
    // ratio is 5x (above multiplier) but only $0.50 spent — below the $1 floor.
    const upsert = setup({
      scan: { ...SPIKE_SCAN, spend_usd: 0.5, baseline_avg_usd: 0.1, ratio: 5 },
    });

    const result = await runAnomalySweep();

    expect(result.anomaliesDetected).toBe(0);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("does not flag when there is too little history (days_with_data < min)", async () => {
    const upsert = setup({ scan: { ...SPIKE_SCAN, days_with_data: 3 } });

    const result = await runAnomalySweep();

    expect(result.anomaliesDetected).toBe(0);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("does not flag when the baseline is zero (ratio undefined)", async () => {
    const upsert = setup({
      scan: { ...SPIKE_SCAN, baseline_avg_usd: 0, ratio: null },
    });

    const result = await runAnomalySweep();

    expect(result.anomaliesDetected).toBe(0);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("skips orgs that have not enabled anomaly detection", async () => {
    mockedGetAnomalyConfig.mockResolvedValue(null);
    setup({ scan: SPIKE_SCAN });

    const result = await runAnomalySweep();

    expect(result.orgsScanned).toBe(1);
    expect(result.anomaliesDetected).toBe(0);
    // Never even runs the scan when disabled.
    expect(mockedSupabase.rpc).not.toHaveBeenCalled();
  });
});

describe("runAnomalySweep — idempotency", () => {
  it("upserts but does not re-alert when an anomaly already exists for the day", async () => {
    mockedGetOrgAdminEmails.mockResolvedValue(["admin@org.com"]);
    const upsert = setup({ scan: SPIKE_SCAN, existing: { anomaly_date: "2026-07-01" } });

    const result = await runAnomalySweep();

    // Still detected + upserted (row refreshed in place) — but no duplicate side effects.
    expect(result.anomaliesDetected).toBe(1);
    expect(result.alertsSent).toBe(0);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(mockedRecordBudgetAction).not.toHaveBeenCalled();
    expect(mockedSendEmail).not.toHaveBeenCalled();
  });
});

describe("runAnomalySweep — resilience", () => {
  it("isolates and counts a per-org failure without throwing", async () => {
    mockedGetAnomalyConfig.mockRejectedValue(new Error("db down"));
    setup({ scan: SPIKE_SCAN });

    const result = await runAnomalySweep();

    expect(result.errors).toBe(1);
    expect(result.anomaliesDetected).toBe(0);
    expect(result.orgsScanned).toBe(1);
  });

  it("returns zero counts when listing organizations fails", async () => {
    mockedSupabase.rpc.mockResolvedValue({ data: SPIKE_SCAN, error: null } as never);
    mockedSupabase.from.mockImplementation(((table: string) => {
      if (table === "organizations") {
        return { select: vi.fn().mockResolvedValue({ data: null, error: { message: "boom" } }) };
      }
      throw new Error(`unexpected from(${table})`);
    }) as never);

    const result = await runAnomalySweep();

    expect(result.orgsScanned).toBe(0);
    expect(result.anomaliesDetected).toBe(0);
  });
});
