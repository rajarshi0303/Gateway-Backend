import type { Express } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestApp } from "../test-helpers/express-app";

// requireOrg reads the Clerk session; the whatif service owns all DB IO + cost
// math. Mock getAuth and the two service functions, but keep the real
// isWhatIfError type guard so the route's 422 branch runs for real.
vi.mock("@clerk/express", () => ({ getAuth: vi.fn() }));
vi.mock("../services/whatif.service", async (importActual) => {
  const actual = await importActual<typeof import("../services/whatif.service")>();
  return {
    ...actual,
    computeWhatIf: vi.fn(),
    getWhatIfFacets: vi.fn(),
  };
});

import { getAuth } from "@clerk/express";
import { computeWhatIf, getWhatIfFacets } from "../services/whatif.service";
import whatifRouter from "./whatif.route";

const mockedGetAuth = vi.mocked(getAuth);
const mockedCompute = vi.mocked(computeWhatIf);
const mockedFacets = vi.mocked(getWhatIfFacets);

let app: Express;
beforeEach(() => {
  mockedGetAuth.mockReturnValue({ userId: "user_1", orgId: "org_1", orgRole: "admin" } as any);
  app = makeTestApp((a) => a.use("/whatif", whatifRouter));
});
afterEach(() => {
  vi.clearAllMocks();
});

describe("GET /whatif", () => {
  it("returns the simulated savings for a valid query", async () => {
    mockedCompute.mockResolvedValue({
      feature: "chat",
      currentModel: "gpt-5",
      targetModel: "gpt-4.1-mini",
      baseline: 3.75,
      counterfactual: 1.2,
      savings: 2.55,
      requestCount: 120,
    });

    const res = await request(app).get(
      "/whatif?feature=chat&currentModel=gpt-5&targetModel=gpt-4.1-mini&range=this_month",
    );

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ savings: 2.55, baseline: 3.75, counterfactual: 1.2 });
    // Simulation is scoped to the authenticated org, never a client-supplied one.
    expect(mockedCompute).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: "org_1",
        feature: "chat",
        currentModel: "gpt-5",
        targetModel: "gpt-4.1-mini",
      }),
      undefined,
    );
  });

  it("rejects a query missing a required param with 400 and does not touch the service", async () => {
    const res = await request(app).get("/whatif?feature=chat&currentModel=gpt-5");
    expect(res.status).toBe(400);
    expect(mockedCompute).not.toHaveBeenCalled();
  });

  it("maps an unpriced target model to 422", async () => {
    mockedCompute.mockResolvedValue({ error: "unpriced_target" });
    const res = await request(app).get(
      "/whatif?feature=chat&currentModel=gpt-5&targetModel=made-up&range=7d",
    );
    expect(res.status).toBe(422);
  });

  it("returns 401 when unauthenticated", async () => {
    mockedGetAuth.mockReturnValue({ userId: null } as any);
    const res = await request(app).get(
      "/whatif?feature=chat&currentModel=gpt-5&targetModel=gpt-4.1-mini",
    );
    expect(res.status).toBe(401);
    expect(mockedCompute).not.toHaveBeenCalled();
  });
});

describe("GET /whatif/facets", () => {
  it("returns the distinct feature/model pairs", async () => {
    mockedFacets.mockResolvedValue([{ feature: "chat", models: ["gpt-5"] }]);
    const res = await request(app).get("/whatif/facets?range=30d");
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([{ feature: "chat", models: ["gpt-5"] }]);
  });

  it("rejects an unknown range with 400", async () => {
    const res = await request(app).get("/whatif/facets?range=all_time");
    expect(res.status).toBe(400);
    expect(mockedFacets).not.toHaveBeenCalled();
  });
});
