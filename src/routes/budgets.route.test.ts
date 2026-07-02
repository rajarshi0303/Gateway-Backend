import type { Express } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestApp } from "../test-helpers/express-app";

// requireOrg reads the Clerk session; the budget service owns all DB IO. Mock the
// service's IO functions but keep the real budgetConfigSchema so PUT validation
// (including the new anomaly fields) runs for real.
vi.mock("@clerk/express", () => ({ getAuth: vi.fn() }));
vi.mock("../services/budget.service", async (importActual) => {
  const actual = await importActual<typeof import("../services/budget.service")>();
  return {
    ...actual,
    getBudgetSettings: vi.fn(),
    upsertBudgetSettings: vi.fn(),
    getCurrentPeriodSpend: vi.fn(),
    listRecentBudgetActions: vi.fn(),
    listRecentAnomalies: vi.fn(),
  };
});

import { getAuth } from "@clerk/express";
import {
  getBudgetSettings,
  upsertBudgetSettings,
  getCurrentPeriodSpend,
  listRecentBudgetActions,
  listRecentAnomalies,
} from "../services/budget.service";
import budgetsRouter from "./budgets.route";

const mockedGetAuth = vi.mocked(getAuth);
const mockedGetSettings = vi.mocked(getBudgetSettings);
const mockedUpsert = vi.mocked(upsertBudgetSettings);
const mockedSpend = vi.mocked(getCurrentPeriodSpend);
const mockedActions = vi.mocked(listRecentBudgetActions);
const mockedAnomalies = vi.mocked(listRecentAnomalies);

const SETTINGS = {
  enabled: true,
  monthly_limit_usd: 100,
  enforcement_policy: "notify_only" as const,
  alert_thresholds: [80, 90, 100],
  fallback_provider: null,
  fallback_model: null,
  anomaly_enabled: true,
  anomaly_threshold_multiplier: 3,
  anomaly_min_daily_spend_usd: 1,
};

let app: Express;
beforeEach(() => {
  mockedGetAuth.mockReturnValue({ userId: "user_1", orgId: "org_1", orgRole: "admin" } as any);
  app = makeTestApp((a) => a.use("/budgets", budgetsRouter));
});
afterEach(() => {
  vi.clearAllMocks();
});

describe("GET /budgets", () => {
  it("returns settings, live status, recent actions, and recent anomalies", async () => {
    mockedGetSettings.mockResolvedValue({ ...SETTINGS });
    mockedSpend.mockResolvedValue({ periodStart: "2026-07-01", spendUsd: 42, overBudget: false });
    mockedActions.mockResolvedValue([]);
    mockedAnomalies.mockResolvedValue([
      {
        anomaly_date: "2026-06-30",
        spend_usd: 420,
        baseline_avg_usd: 18,
        ratio: 23.33,
        threshold_multiplier: 3,
        lookback_days: 30,
        days_with_data: 30,
        breakdown: { by_provider: [], by_model: [] },
        created_at: "2026-07-01T06:30:00Z",
      },
    ]);

    const res = await request(app).get("/budgets");

    expect(res.status).toBe(200);
    expect(res.body.data.recentAnomalies).toHaveLength(1);
    expect(res.body.data.recentAnomalies[0]).toMatchObject({ ratio: 23.33, spend_usd: 420 });
    expect(res.body.data.settings.anomaly_enabled).toBe(true);
    // Anomaly reads are scoped to the authenticated org.
    expect(mockedAnomalies).toHaveBeenCalledWith("org_1", 10, undefined);
  });

  it("returns 401 when unauthenticated", async () => {
    mockedGetAuth.mockReturnValue({ userId: null } as any);
    const res = await request(app).get("/budgets");
    expect(res.status).toBe(401);
    expect(mockedAnomalies).not.toHaveBeenCalled();
  });
});

describe("PUT /budgets", () => {
  it("accepts and round-trips the anomaly detection fields", async () => {
    mockedUpsert.mockResolvedValue({
      ...SETTINGS,
      anomaly_enabled: true,
      anomaly_threshold_multiplier: 5,
      anomaly_min_daily_spend_usd: 2,
    });

    const res = await request(app)
      .put("/budgets")
      .send({
        enabled: true,
        monthly_limit_usd: 100,
        enforcement_policy: "notify_only",
        alert_thresholds: [80, 100],
        anomaly_enabled: true,
        anomaly_threshold_multiplier: 5,
        anomaly_min_daily_spend_usd: 2,
      });

    expect(res.status).toBe(200);
    expect(res.body.data.anomaly_threshold_multiplier).toBe(5);
    expect(mockedUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: "org_1",
        config: expect.objectContaining({
          anomaly_enabled: true,
          anomaly_threshold_multiplier: 5,
          anomaly_min_daily_spend_usd: 2,
        }),
      }),
    );
  });

  it("applies anomaly defaults when the fields are omitted", async () => {
    mockedUpsert.mockResolvedValue({ ...SETTINGS, enabled: false, monthly_limit_usd: null });

    const res = await request(app)
      .put("/budgets")
      .send({
        enabled: false,
        monthly_limit_usd: null,
        enforcement_policy: "notify_only",
        alert_thresholds: [80],
      });

    expect(res.status).toBe(200);
    expect(mockedUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          anomaly_enabled: false,
          anomaly_threshold_multiplier: 3,
          anomaly_min_daily_spend_usd: 1,
        }),
      }),
    );
  });

  it("rejects a multiplier below 1 with 400 and does not touch the service", async () => {
    const res = await request(app)
      .put("/budgets")
      .send({
        enabled: false,
        monthly_limit_usd: null,
        enforcement_policy: "notify_only",
        alert_thresholds: [80],
        anomaly_threshold_multiplier: 0.5,
      });

    expect(res.status).toBe(400);
    expect(mockedUpsert).not.toHaveBeenCalled();
  });
});
