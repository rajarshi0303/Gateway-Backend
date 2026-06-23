import type { Express } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestApp } from "../test-helpers/express-app";

vi.mock("@clerk/express", () => ({ getAuth: vi.fn() }));
vi.mock("../services/gateway-keys.service", () => ({
  createGatewayKey: vi.fn(),
  listGatewayKeys: vi.fn(),
  revokeGatewayKey: vi.fn(),
}));

import { getAuth } from "@clerk/express";
import {
  createGatewayKey,
  listGatewayKeys,
  revokeGatewayKey,
} from "../services/gateway-keys.service";
import apiKeysRouter from "./api-keys.route";

const mockedGetAuth = vi.mocked(getAuth);
const mockedCreate = vi.mocked(createGatewayKey);
const mockedList = vi.mocked(listGatewayKeys);
const mockedRevoke = vi.mocked(revokeGatewayKey);

const VALID_UUID = "550e8400-e29b-41d4-a716-446655440000";

let app: Express;
beforeEach(() => {
  mockedGetAuth.mockReturnValue({ userId: "user_1", orgId: "org_1", orgRole: "admin" } as any);
  app = makeTestApp((a) => a.use("/api-keys", apiKeysRouter));
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("GET /api-keys", () => {
  it("lists keys for the authenticated org", async () => {
    mockedList.mockResolvedValue([
      { id: "1", name: "prod", key_prefix: "ag_live_xxx", last4: "wxyz", created_at: "t", last_used_at: null },
    ]);
    const res = await request(app).get("/api-keys");
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(mockedList).toHaveBeenCalledWith("org_1", undefined);
  });

  it("returns 401 when unauthenticated", async () => {
    mockedGetAuth.mockReturnValue({ userId: null } as any);
    const res = await request(app).get("/api-keys");
    expect(res.status).toBe(401);
  });
});

describe("POST /api-keys", () => {
  it("creates a key and returns the raw key once (201)", async () => {
    mockedCreate.mockResolvedValue({
      id: "1",
      name: "ci-bot",
      key_prefix: "ag_live_abc",
      last4: "wxyz",
      created_at: "t",
      last_used_at: null,
      key: "ag_live_the_full_raw_key",
    });

    const res = await request(app).post("/api-keys").send({ name: "ci-bot" });

    expect(res.status).toBe(201);
    expect(res.body.data.key).toBe("ag_live_the_full_raw_key");
    expect(mockedCreate).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: "org_1", userId: "user_1", name: "ci-bot" }),
    );
  });

  it("trims and rejects an empty name with 400", async () => {
    const res = await request(app).post("/api-keys").send({ name: "   " });
    expect(res.status).toBe(400);
    expect(mockedCreate).not.toHaveBeenCalled();
  });

  it("rejects a name over 64 chars with 400", async () => {
    const res = await request(app).post("/api-keys").send({ name: "x".repeat(65) });
    expect(res.status).toBe(400);
  });
});

describe("DELETE /api-keys/:id", () => {
  it("returns 204 when a key was revoked", async () => {
    mockedRevoke.mockResolvedValue(true);
    const res = await request(app).delete(`/api-keys/${VALID_UUID}`);
    expect(res.status).toBe(204);
    expect(mockedRevoke).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: "org_1", id: VALID_UUID }),
    );
  });

  it("returns 404 when nothing was revoked", async () => {
    mockedRevoke.mockResolvedValue(false);
    const res = await request(app).delete(`/api-keys/${VALID_UUID}`);
    expect(res.status).toBe(404);
  });

  it("returns 400 for a non-uuid id", async () => {
    const res = await request(app).delete("/api-keys/not-a-uuid");
    expect(res.status).toBe(400);
    expect(mockedRevoke).not.toHaveBeenCalled();
  });
});
