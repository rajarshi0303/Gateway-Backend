import type { Express } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestApp } from "../test-helpers/express-app";

// requireOrg reads the Clerk session; the service owns all DB IO + rules. Mock the
// service so the route contract (auth, param parsing, envelope) is tested without
// touching Supabase.
vi.mock("@clerk/express", () => ({ getAuth: vi.fn() }));
vi.mock("../services/failure-intelligence.service", async (importActual) => {
  const actual =
    await importActual<typeof import("../services/failure-intelligence.service")>();
  return { ...actual, getFailureClusters: vi.fn() };
});

import { getAuth } from "@clerk/express";
import { getFailureClusters } from "../services/failure-intelligence.service";
import failureIntelligenceRouter from "./failure-intelligence.route";

const mockedGetAuth = vi.mocked(getAuth);
const mockedGetFailures = vi.mocked(getFailureClusters);

const SAMPLE = [
  {
    id: "cluster:rate_limit",
    title: "Rate Limit Errors",
    severity: "warning" as const,
    count: 12,
    delta_pct: 20,
    trend: "up" as const,
    root_cause: "Provider request/token-per-minute limit was hit.",
    suggested_fix: "Raise your TPM/RPM tier or enable fallback routing.",
    top_provider: "openai",
    top_model: "gpt-4o",
    models_affected: 1,
    share_pct: 80,
  },
];

let app: Express;
beforeEach(() => {
  mockedGetAuth.mockReturnValue({ userId: "user_1", orgId: "org_1", orgRole: "member" } as never);
  app = makeTestApp((a) => a.use("/failures", failureIntelligenceRouter));
});
afterEach(() => {
  vi.clearAllMocks();
});

describe("GET /failures", () => {
  it("returns the cluster list in a { data } envelope for an authed org member", async () => {
    mockedGetFailures.mockResolvedValue(SAMPLE);
    const res = await request(app).get("/failures?range=7d");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: SAMPLE });
    expect(mockedGetFailures).toHaveBeenCalledWith("org_1", "7d", expect.any(Object), undefined);
  });

  it("defaults an unknown/absent range to 7d", async () => {
    mockedGetFailures.mockResolvedValue([]);
    await request(app).get("/failures?range=bogus");
    expect(mockedGetFailures).toHaveBeenCalledWith("org_1", "7d", expect.any(Object), undefined);
  });

  it("forwards dimension filters and coerces empty strings to null", async () => {
    mockedGetFailures.mockResolvedValue([]);
    await request(app).get("/failures?range=30d&model=gpt-5&feature=&provider=openai");
    expect(mockedGetFailures).toHaveBeenCalledWith(
      "org_1",
      "30d",
      { provider: "openai", model: "gpt-5", env: null, feature: null },
      undefined,
    );
  });

  it("requires an active org (401 when unauthenticated)", async () => {
    mockedGetAuth.mockReturnValue({ userId: null, orgId: null } as never);
    const res = await request(app).get("/failures");
    expect(res.status).toBe(401);
    expect(mockedGetFailures).not.toHaveBeenCalled();
  });

  it("surfaces a service failure as a 500", async () => {
    mockedGetFailures.mockRejectedValue(new Error("db down"));
    const res = await request(app).get("/failures?range=7d");
    expect(res.status).toBe(500);
  });
});
