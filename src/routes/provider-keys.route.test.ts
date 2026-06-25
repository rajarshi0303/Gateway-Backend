import type { Express } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestApp } from "../test-helpers/express-app";

// requireOrg (used by the router) reads the Clerk session; the service layer
// owns all DB + crypto. Mock both; the route logic + Zod validation run for real.
vi.mock("@clerk/express", () => ({ getAuth: vi.fn() }));
vi.mock("../services/provider-keys.service", () => ({
  listProviderKeys: vi.fn(),
  upsertProviderKey: vi.fn(),
  deleteProviderKey: vi.fn(),
}));

import { getAuth } from "@clerk/express";
import {
  deleteProviderKey,
  listProviderKeys,
  upsertProviderKey,
} from "../services/provider-keys.service";
import providerKeysRouter from "./provider-keys.route";

const mockedGetAuth = vi.mocked(getAuth);
const mockedList = vi.mocked(listProviderKeys);
const mockedUpsert = vi.mocked(upsertProviderKey);
const mockedDelete = vi.mocked(deleteProviderKey);

let app: Express;
beforeEach(() => {
  // Default: an authenticated session for org_1.
  mockedGetAuth.mockReturnValue({ userId: "user_1", orgId: "org_1", orgRole: "admin" } as any);
  app = makeTestApp((a) => a.use("/provider-keys", providerKeysRouter));
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("GET /provider-keys", () => {
  it("returns the org's keys, scoped to the authenticated org", async () => {
    mockedList.mockResolvedValue([
      { id: "1", provider: "openai", key_preview: "sk-...wxyz", created_at: "t", updated_at: "t" },
    ]);

    const res = await request(app).get("/provider-keys");

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(mockedList).toHaveBeenCalledWith("org_1", undefined);
  });

  it("returns 401 when unauthenticated", async () => {
    mockedGetAuth.mockReturnValue({ userId: null } as any);
    const res = await request(app).get("/provider-keys");
    expect(res.status).toBe(401);
    expect(mockedList).not.toHaveBeenCalled();
  });

  it("surfaces a service failure as 500", async () => {
    mockedList.mockRejectedValue(new Error("db down"));
    const res = await request(app).get("/provider-keys");
    expect(res.status).toBe(500);
  });
});

describe("POST /provider-keys", () => {
  it("upserts using the org from auth (never the request body)", async () => {
    mockedUpsert.mockResolvedValue({
      id: "1",
      provider: "openai",
      key_preview: "sk-...wxyz",
      created_at: "t",
      updated_at: "t",
    });

    const res = await request(app)
      .post("/provider-keys")
      // attempt to spoof a different org via the body — must be ignored
      .send({ provider: "openai", apiKey: "sk-proj-abcdefghijklmnopqrst", orgId: "org_attacker" });

    expect(res.status).toBe(201);
    expect(res.body.data.provider).toBe("openai");
    expect(mockedUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: "org_1",
        userId: "user_1",
        provider: "openai",
        apiKey: "sk-proj-abcdefghijklmnopqrst",
      }),
    );
  });

  it("rejects a too-short API key with 400 and never calls the service", async () => {
    const res = await request(app).post("/provider-keys").send({ provider: "openai", apiKey: "short" });
    expect(res.status).toBe(400);
    expect(mockedUpsert).not.toHaveBeenCalled();
  });

  it("rejects an unknown provider with 400", async () => {
    const res = await request(app)
      .post("/provider-keys")
      .send({ provider: "cohere", apiKey: "sk-proj-abcdefghijklmnopqrst" });
    expect(res.status).toBe(400);
  });
});

describe("DELETE /provider-keys/:provider", () => {
  it("returns 204 when a key was deleted", async () => {
    mockedDelete.mockResolvedValue(true);
    const res = await request(app).delete("/provider-keys/anthropic");
    expect(res.status).toBe(204);
    expect(mockedDelete).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: "org_1", provider: "anthropic" }),
    );
  });

  it("returns 404 when nothing was deleted", async () => {
    mockedDelete.mockResolvedValue(false);
    const res = await request(app).delete("/provider-keys/openai");
    expect(res.status).toBe(404);
  });

  it("returns 400 for an invalid provider param", async () => {
    const res = await request(app).delete("/provider-keys/google");
    expect(res.status).toBe(400);
    expect(mockedDelete).not.toHaveBeenCalled();
  });
});
