import type { Express } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestApp } from "../test-helpers/express-app";

// requireOrg reads the Clerk session; the insights service owns all DB IO + rules.
// Mock the service so the route contract (auth, param parsing, envelope) is tested
// without touching Supabase.
vi.mock("@clerk/express", () => ({ getAuth: vi.fn() }));
vi.mock("../services/insights.service", async (importActual) => {
  const actual = await importActual<typeof import("../services/insights.service")>();
  return { ...actual, getInsights: vi.fn() };
});

import { getAuth } from "@clerk/express";
import { getInsights } from "../services/insights.service";
import insightsRouter from "./insights.route";

const mockedGetAuth = vi.mocked(getAuth);
const mockedGetInsights = vi.mocked(getInsights);

const SAMPLE = [
  { id: "trend:model:gpt-5", kind: "trend" as const, severity: "info" as const, title: "gpt-5 usage increased 43% this week", body: "Spend went from $10.00 to $14.30 this week.", dimension: "model" as const, metric: 4.3, delta_pct: 43 },
];

let app: Express;
beforeEach(() => {
  mockedGetAuth.mockReturnValue({ userId: "user_1", orgId: "org_1", orgRole: "member" } as never);
  app = makeTestApp((a) => a.use("/insights", insightsRouter));
});
afterEach(() => {
  vi.clearAllMocks();
});

describe("GET /insights", () => {
  it("returns the insight list in a { data } envelope for an authed org member", async () => {
    mockedGetInsights.mockResolvedValue(SAMPLE);
    const res = await request(app).get("/insights?range=7d");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: SAMPLE });
    expect(mockedGetInsights).toHaveBeenCalledWith("org_1", "7d", expect.any(Object), undefined);
  });

  it("defaults an unknown/absent range to 7d", async () => {
    mockedGetInsights.mockResolvedValue([]);
    await request(app).get("/insights?range=bogus");
    expect(mockedGetInsights).toHaveBeenCalledWith("org_1", "7d", expect.any(Object), undefined);
  });

  it("forwards dimension filters and coerces empty strings to null", async () => {
    mockedGetInsights.mockResolvedValue([]);
    await request(app).get("/insights?range=30d&model=gpt-5&feature=&provider=openai");
    expect(mockedGetInsights).toHaveBeenCalledWith(
      "org_1",
      "30d",
      { provider: "openai", model: "gpt-5", env: null, feature: null },
      undefined,
    );
  });

  it("requires an active org (401 when unauthenticated)", async () => {
    mockedGetAuth.mockReturnValue({ userId: null, orgId: null } as never);
    const res = await request(app).get("/insights");
    expect(res.status).toBe(401);
    expect(mockedGetInsights).not.toHaveBeenCalled();
  });

  it("surfaces a service failure as a 500", async () => {
    mockedGetInsights.mockRejectedValue(new Error("db down"));
    const res = await request(app).get("/insights?range=7d");
    expect(res.status).toBe(500);
  });
});
