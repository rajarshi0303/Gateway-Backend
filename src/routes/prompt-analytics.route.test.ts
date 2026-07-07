import type { Express } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestApp } from "../test-helpers/express-app";
import type { PromptAnalytics } from "../services/prompt-analytics.rules";

// requireOrg reads the Clerk session; the service owns all DB IO + rules. Mock the
// service so the route contract (auth, param parsing, envelope) is tested without
// touching Supabase.
vi.mock("@clerk/express", () => ({ getAuth: vi.fn() }));
vi.mock("../services/prompt-analytics.service", async (importActual) => {
  const actual =
    await importActual<typeof import("../services/prompt-analytics.service")>();
  return { ...actual, getPromptAnalytics: vi.fn() };
});

import { getAuth } from "@clerk/express";
import { getPromptAnalytics } from "../services/prompt-analytics.service";
import promptAnalyticsRouter from "./prompt-analytics.route";

const mockedGetAuth = vi.mocked(getAuth);
const mockedGet = vi.mocked(getPromptAnalytics);

const SAMPLE: PromptAnalytics = {
  range: "7d",
  window: { from: "", to: "", prev_from: "", span_secs: 604800 },
  totals: { requests: 100, requests_prev: 80, tagged: 60, untagged: 40, coverage_pct: 60 },
  prompts: [],
  top_prompts: [],
  slowest_prompts: [],
  most_expensive_prompts: [],
  highest_failure_prompts: [],
  highest_hallucination_prompts: [],
  versions: [],
};

let app: Express;
beforeEach(() => {
  mockedGetAuth.mockReturnValue({ userId: "user_1", orgId: "org_1", orgRole: "member" } as never);
  app = makeTestApp((a) => a.use("/prompt-analytics", promptAnalyticsRouter));
});
afterEach(() => {
  vi.clearAllMocks();
});

describe("GET /prompt-analytics", () => {
  it("returns the analytics in a { data } envelope for an authed org member", async () => {
    mockedGet.mockResolvedValue(SAMPLE);
    const res = await request(app).get("/prompt-analytics?range=7d");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: SAMPLE });
    expect(mockedGet).toHaveBeenCalledWith("org_1", "7d", expect.any(Object), undefined);
  });

  it("defaults an unknown/absent range to 7d", async () => {
    mockedGet.mockResolvedValue(SAMPLE);
    await request(app).get("/prompt-analytics?range=bogus");
    expect(mockedGet).toHaveBeenCalledWith("org_1", "7d", expect.any(Object), undefined);
  });

  it("forwards filters + prompt_name and coerces empty strings to null", async () => {
    mockedGet.mockResolvedValue(SAMPLE);
    await request(app).get(
      "/prompt-analytics?range=30d&model=gpt-5&feature=&provider=openai&prompt_name=Customer%20Support%20Bot",
    );
    expect(mockedGet).toHaveBeenCalledWith(
      "org_1",
      "30d",
      {
        provider: "openai",
        model: "gpt-5",
        env: null,
        feature: null,
        prompt_name: "Customer Support Bot",
      },
      undefined,
    );
  });

  it("requires an active org (401 when unauthenticated)", async () => {
    mockedGetAuth.mockReturnValue({ userId: null, orgId: null } as never);
    const res = await request(app).get("/prompt-analytics");
    expect(res.status).toBe(401);
    expect(mockedGet).not.toHaveBeenCalled();
  });

  it("surfaces a service failure as a 500", async () => {
    mockedGet.mockRejectedValue(new Error("db down"));
    const res = await request(app).get("/prompt-analytics?range=7d");
    expect(res.status).toBe(500);
  });
});
