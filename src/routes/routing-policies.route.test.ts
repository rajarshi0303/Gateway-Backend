import type { Express } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestApp } from "../test-helpers/express-app";

// requireOrg reads the Clerk session; the service layer owns all DB IO. Mock
// both; the route logic + Zod validation (goal/capabilities/providers/models/
// input-token) run for real against the live catalog.
vi.mock("@clerk/express", () => ({ getAuth: vi.fn() }));
vi.mock("../services/feature-policies.service", () => ({
  listPolicies: vi.fn(),
  createPolicy: vi.fn(),
  updatePolicy: vi.fn(),
  deletePolicy: vi.fn(),
}));

import { getAuth } from "@clerk/express";
import {
  listPolicies,
  createPolicy,
  updatePolicy,
  deletePolicy,
} from "../services/feature-policies.service";
import routingPoliciesRouter from "./routing-policies.route";

const mockedGetAuth = vi.mocked(getAuth);
const mockedList = vi.mocked(listPolicies);
const mockedCreate = vi.mocked(createPolicy);
const mockedUpdate = vi.mocked(updatePolicy);
const mockedDelete = vi.mocked(deletePolicy);

const sample = (over: Record<string, unknown> = {}) => ({
  id: "p1",
  feature: "chat",
  is_default: false,
  goal: "balanced",
  required_capabilities: [],
  preferred_providers: [],
  preferred_models: [],
  input_token: null,
  pinned_model: null,
  enabled: true,
  created_at: "t",
  updated_at: "t",
  ...over,
}) as never;

let app: Express;
beforeEach(() => {
  mockedGetAuth.mockReturnValue({ userId: "user_1", orgId: "org_1", orgRole: "admin" } as never);
  app = makeTestApp((a) => a.use("/routing-policies", routingPoliciesRouter));
});
afterEach(() => vi.clearAllMocks());

describe("GET /routing-policies/catalog", () => {
  it("returns the model catalog with a cost score per entry", async () => {
    const res = await request(app).get("/routing-policies/catalog");
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data[0]).toHaveProperty("model");
    expect(res.body.data[0]).toHaveProperty("capabilities");
    expect(res.body.data[0]).toHaveProperty("costScorePer1K");
  });
});

describe("GET /routing-policies", () => {
  it("returns the org's policies", async () => {
    mockedList.mockResolvedValue([sample()]);
    const res = await request(app).get("/routing-policies");
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(mockedList).toHaveBeenCalledWith("org_1", undefined);
  });
});

describe("POST /routing-policies", () => {
  it("creates a feature policy and normalizes the input", async () => {
    mockedCreate.mockResolvedValue(sample({ feature: "chat", goal: "balanced" }));
    const res = await request(app)
      .post("/routing-policies")
      .send({
        feature: "chat",
        goal: "balanced",
        required_capabilities: ["tools"],
        preferred_providers: ["openai"],
        preferred_models: ["gpt-5.5"],
      });

    expect(res.status).toBe(201);
    expect(mockedCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: "org_1",
        userId: "user_1",
        input: expect.objectContaining({
          feature: "chat",
          is_default: false,
          goal: "balanced",
          required_capabilities: ["tools"],
          preferred_providers: ["openai"],
          preferred_models: ["gpt-5.5"],
          input_token: null,
        }),
      }),
    );
  });

  it("creates the default policy (is_default, no feature)", async () => {
    mockedCreate.mockResolvedValue(sample({ feature: null, is_default: true }));
    const res = await request(app)
      .post("/routing-policies")
      .send({ is_default: true, goal: "cheapest" });

    expect(res.status).toBe(201);
    expect(mockedCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ feature: null, is_default: true }),
      }),
    );
  });

  it("accepts an input-token rule", async () => {
    mockedCreate.mockResolvedValue(sample());
    const res = await request(app)
      .post("/routing-policies")
      .send({
        feature: "docs",
        goal: "cheapest",
        input_token: {
          operator: "gt",
          value: 50000,
          action: { model: "claude-haiku-4-5", provider: "anthropic" },
        },
      });
    expect(res.status).toBe(201);
  });

  it("accepts a pinned model", async () => {
    mockedCreate.mockResolvedValue(sample({ pinned_model: "gpt-5.5" }));
    const res = await request(app)
      .post("/routing-policies")
      .send({ feature: "chat", goal: "cheapest", pinned_model: "gpt-5.5" });

    expect(res.status).toBe(201);
    expect(mockedCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ pinned_model: "gpt-5.5" }),
      }),
    );
  });

  it("normalizes an absent pinned model to null", async () => {
    mockedCreate.mockResolvedValue(sample());
    const res = await request(app)
      .post("/routing-policies")
      .send({ feature: "chat", goal: "cheapest" });

    expect(res.status).toBe(201);
    expect(mockedCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ pinned_model: null }),
      }),
    );
  });

  it("rejects a pinned model not in the catalog (400)", async () => {
    const res = await request(app)
      .post("/routing-policies")
      .send({ feature: "chat", goal: "cheapest", pinned_model: "ghost-model" });
    expect(res.status).toBe(400);
  });

  it("rejects a body with neither feature nor is_default (400)", async () => {
    const res = await request(app).post("/routing-policies").send({ goal: "balanced" });
    expect(res.status).toBe(400);
    expect(mockedCreate).not.toHaveBeenCalled();
  });

  it("rejects an unknown goal (400)", async () => {
    const res = await request(app)
      .post("/routing-policies")
      .send({ feature: "chat", goal: "nonsense" });
    expect(res.status).toBe(400);
  });

  it("rejects a preferred model not in the catalog (400)", async () => {
    const res = await request(app)
      .post("/routing-policies")
      .send({ feature: "chat", goal: "balanced", preferred_models: ["ghost-model"] });
    expect(res.status).toBe(400);
  });

  it("rejects an input-token rule with a bad provider/model pair (400)", async () => {
    const res = await request(app)
      .post("/routing-policies")
      .send({
        feature: "chat",
        goal: "balanced",
        input_token: {
          operator: "gt",
          value: 100,
          action: { model: "gpt-5.5", provider: "anthropic" },
        },
      });
    expect(res.status).toBe(400);
  });

  it("maps a unique-violation to 409 (duplicate feature or second default)", async () => {
    mockedCreate.mockRejectedValue({ code: "23505" });
    const res = await request(app)
      .post("/routing-policies")
      .send({ feature: "chat", goal: "balanced" });
    expect(res.status).toBe(409);
  });
});

describe("PUT /routing-policies/:id", () => {
  const id = "11111111-1111-4111-8111-111111111111";

  it("updates an existing policy", async () => {
    mockedUpdate.mockResolvedValue(sample({ id, goal: "fastest" }));
    const res = await request(app)
      .put(`/routing-policies/${id}`)
      .send({ feature: "chat", goal: "fastest" });
    expect(res.status).toBe(200);
    expect(res.body.data.goal).toBe("fastest");
    // orgId must always come from the auth layer, never from client input.
    expect(mockedUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: "org_1", id }),
    );
  });

  it("returns 404 when the policy does not exist", async () => {
    mockedUpdate.mockResolvedValue(null);
    const res = await request(app)
      .put(`/routing-policies/${id}`)
      .send({ feature: "chat", goal: "fastest" });
    expect(res.status).toBe(404);
  });

  it("rejects an invalid id (400)", async () => {
    const res = await request(app)
      .put("/routing-policies/not-a-uuid")
      .send({ feature: "chat", goal: "fastest" });
    expect(res.status).toBe(400);
  });
});

describe("DELETE /routing-policies/:id", () => {
  const id = "11111111-1111-4111-8111-111111111111";

  it("deletes a policy", async () => {
    mockedDelete.mockResolvedValue(true);
    const res = await request(app).delete(`/routing-policies/${id}`);
    expect(res.status).toBe(204);
  });

  it("returns 404 when the policy does not exist", async () => {
    mockedDelete.mockResolvedValue(false);
    const res = await request(app).delete(`/routing-policies/${id}`);
    expect(res.status).toBe(404);
  });
});
