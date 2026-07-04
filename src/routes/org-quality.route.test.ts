import type { Express } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestApp } from "../test-helpers/express-app";

// requireOrg reads the Clerk session; the org-quality service owns all DB IO.
// Mock getAuth and the service function, same pattern as whatif.route.test.ts.
vi.mock("@clerk/express", () => ({ getAuth: vi.fn() }));
vi.mock("../services/org-quality.service", () => ({
  getOrgQualityScores: vi.fn(),
}));

import { getAuth } from "@clerk/express";
import { getOrgQualityScores } from "../services/org-quality.service";
import orgQualityRouter from "./org-quality.route";

const mockedGetAuth = vi.mocked(getAuth);
const mockedGetScores = vi.mocked(getOrgQualityScores);

const SAMPLE_WINDOW = {
  score: 82.4,
  scoredCount: 340,
  sampleCount: 512,
  prevScore: 79.1,
  delta: 3.3,
  insufficientData: false,
};

let app: Express;
beforeEach(() => {
  mockedGetAuth.mockReturnValue({ userId: "user_1", orgId: "org_1", orgRole: "admin" } as any);
  app = makeTestApp((a) => a.use("/quality", orgQualityRouter));
});
afterEach(() => {
  vi.clearAllMocks();
});

describe("GET /quality", () => {
  it("returns the org KPI plus drilldowns, scoped to the authenticated org", async () => {
    mockedGetScores.mockResolvedValue({
      org: { today: SAMPLE_WINDOW, sevenDay: SAMPLE_WINDOW, thirtyDay: SAMPLE_WINDOW },
      byModel: [{ dimensionValue: "gpt-4o", today: SAMPLE_WINDOW, sevenDay: SAMPLE_WINDOW, thirtyDay: SAMPLE_WINDOW }],
      byProvider: [],
      byFeature: [],
      computedAt: "2026-07-04T05:00:00Z",
    });

    const res = await request(app).get("/quality");

    expect(res.status).toBe(200);
    expect(res.body.data.org.today).toMatchObject({ score: 82.4, insufficientData: false });
    expect(res.body.data.byModel).toHaveLength(1);
    // orgId always comes from auth, never a client-supplied value.
    expect(mockedGetScores).toHaveBeenCalledWith("org_1", undefined);
  });

  it("returns a 'no data' shape for an org with no requests, not an error", async () => {
    const emptyWindow = {
      score: null,
      scoredCount: 0,
      sampleCount: 0,
      prevScore: null,
      delta: null,
      insufficientData: true,
    };
    mockedGetScores.mockResolvedValue({
      org: { today: emptyWindow, sevenDay: emptyWindow, thirtyDay: emptyWindow },
      byModel: [],
      byProvider: [],
      byFeature: [],
      computedAt: null,
    });

    const res = await request(app).get("/quality");

    expect(res.status).toBe(200);
    expect(res.body.data.org.today.score).toBeNull();
    expect(res.body.data.org.today.insufficientData).toBe(true);
  });

  it("returns 401 when unauthenticated", async () => {
    mockedGetAuth.mockReturnValue({ userId: null } as any);
    const res = await request(app).get("/quality");
    expect(res.status).toBe(401);
    expect(mockedGetScores).not.toHaveBeenCalled();
  });

  it("propagates an unexpected service error to the global error handler as 500", async () => {
    mockedGetScores.mockRejectedValue(new Error("boom"));
    const res = await request(app).get("/quality");
    expect(res.status).toBe(500);
  });
});
