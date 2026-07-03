import type { Express } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestApp } from "../test-helpers/express-app";

// requireOrg reads the Clerk session; the service owns all DB IO. Mock getAuth
// and the service's IO functions; the route's own Zod validation runs for real.
vi.mock("@clerk/express", () => ({ getAuth: vi.fn() }));
vi.mock("../services/hallucination.service", () => ({
  getHallucinationSettings: vi.fn(),
  upsertHallucinationSettings: vi.fn(),
}));

import { getAuth } from "@clerk/express";
import {
  getHallucinationSettings,
  upsertHallucinationSettings,
} from "../services/hallucination.service";
import hallucinationRouter from "./hallucination.route";

const mockedGetAuth = vi.mocked(getAuth);
const mockedGet = vi.mocked(getHallucinationSettings);
const mockedUpsert = vi.mocked(upsertHallucinationSettings);

let app: Express;
beforeEach(() => {
  mockedGetAuth.mockReturnValue({ userId: "user_1", orgId: "org_1", orgRole: "admin" } as any);
  app = makeTestApp((a) => a.use("/hallucination", hallucinationRouter));
});
afterEach(() => {
  vi.clearAllMocks();
});

describe("GET /hallucination", () => {
  it("returns the org's settings", async () => {
    mockedGet.mockResolvedValue({ enabled: true, sampleRate: 25 });

    const res = await request(app).get("/hallucination");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { enabled: true, sampleRate: 25 } });
    expect(mockedGet).toHaveBeenCalledWith("org_1", undefined);
  });
});

describe("PUT /hallucination", () => {
  it("persists a valid config", async () => {
    mockedUpsert.mockResolvedValue({ enabled: true, sampleRate: 5 });

    const res = await request(app)
      .put("/hallucination")
      .send({ enabled: true, sampleRate: 5 });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { enabled: true, sampleRate: 5 } });
    expect(mockedUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: "org_1", userId: "user_1", enabled: true, sampleRate: 5 }),
    );
  });

  it.each([0, 101, -5, 3.5])(
    "rejects an out-of-range or non-integer sample rate (%s)",
    async (rate) => {
      const res = await request(app)
        .put("/hallucination")
        .send({ enabled: true, sampleRate: rate });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Invalid body");
      expect(mockedUpsert).not.toHaveBeenCalled();
    },
  );

  it("rejects a missing enabled flag", async () => {
    const res = await request(app).put("/hallucination").send({ sampleRate: 10 });

    expect(res.status).toBe(400);
    expect(mockedUpsert).not.toHaveBeenCalled();
  });

  it("accepts any whole percentage in range, including non-preset values", async () => {
    for (const rate of [1, 7, 10, 37, 100]) {
      mockedUpsert.mockResolvedValue({ enabled: true, sampleRate: rate });
      const res = await request(app)
        .put("/hallucination")
        .send({ enabled: true, sampleRate: rate });
      expect(res.status).toBe(200);
    }
  });
});
