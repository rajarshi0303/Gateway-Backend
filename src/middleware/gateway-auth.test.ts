import type { Express } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestApp } from "../test-helpers/express-app";

// Mock the two external dependencies of the middleware: Clerk session reads and
// the gateway-key DB lookup. The middleware's own logic (token extraction,
// ag_live_ detection) runs for real.
vi.mock("@clerk/express", () => ({ getAuth: vi.fn() }));
vi.mock("../services/gateway-keys.service", () => ({ lookupGatewayKey: vi.fn() }));

import { getAuth } from "@clerk/express";
import { lookupGatewayKey } from "../services/gateway-keys.service";
import { requireGatewayAuth } from "./gateway-auth";

const mockedGetAuth = vi.mocked(getAuth);
const mockedLookup = vi.mocked(lookupGatewayKey);

// A probe app: requireGatewayAuth then a handler that echoes the resolved
// gateway context so tests can assert what was populated.
let app: Express;
beforeEach(() => {
  app = makeTestApp((a) => {
    a.get("/probe", requireGatewayAuth, (req, res) => {
      res.json({ gateway: req.gateway });
    });
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("requireGatewayAuth — gateway API key (ag_live_)", () => {
  it("authenticates a valid key and sets api_key context from the lookup", async () => {
    mockedLookup.mockResolvedValue({ orgId: "org_key", keyId: "key_1" });

    const res = await request(app).get("/probe").set("Authorization", "Bearer ag_live_validkey");

    expect(res.status).toBe(200);
    expect(res.body.gateway).toEqual({
      userId: null,
      orgId: "org_key",
      orgRole: null,
      authType: "api_key",
    });
    expect(mockedLookup).toHaveBeenCalledWith("ag_live_validkey");
    // A valid gateway key must not fall through to Clerk.
    expect(mockedGetAuth).not.toHaveBeenCalled();
  });

  it("returns 401 for an invalid/revoked key", async () => {
    mockedLookup.mockResolvedValue(null);

    const res = await request(app).get("/probe").set("Authorization", "Bearer ag_live_revoked");

    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/invalid or revoked/i);
  });

  it("forwards a lookup failure to the error handler (500)", async () => {
    mockedLookup.mockRejectedValue(new Error("db down"));

    const res = await request(app).get("/probe").set("Authorization", "Bearer ag_live_boom");

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Internal server error");
  });
});

describe("requireGatewayAuth — Clerk session fallback", () => {
  it("authenticates a session with an active org", async () => {
    mockedGetAuth.mockReturnValue({ userId: "user_1", orgId: "org_1", orgRole: "admin" } as any);

    const res = await request(app).get("/probe");

    expect(res.status).toBe(200);
    expect(res.body.gateway).toEqual({
      userId: "user_1",
      orgId: "org_1",
      orgRole: "admin",
      authType: "session",
    });
    expect(mockedLookup).not.toHaveBeenCalled();
  });

  it("defaults orgRole to null when Clerk omits it", async () => {
    mockedGetAuth.mockReturnValue({ userId: "user_1", orgId: "org_1" } as any);
    const res = await request(app).get("/probe");
    expect(res.body.gateway.orgRole).toBeNull();
  });

  it("returns 401 when there is no authenticated user", async () => {
    mockedGetAuth.mockReturnValue({ userId: null } as any);
    const res = await request(app).get("/probe");
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("Unauthorized");
  });

  it("returns 400 when the user has no active org", async () => {
    mockedGetAuth.mockReturnValue({ userId: "user_1", orgId: null } as any);
    const res = await request(app).get("/probe");
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/no active organization/i);
  });

  it("falls through to the session path for a non-gateway bearer token", async () => {
    mockedGetAuth.mockReturnValue({ userId: null } as any);

    const res = await request(app).get("/probe").set("Authorization", "Bearer sk-not-a-gateway-key");

    // Token isn't ag_live_, so no DB lookup; Clerk runs and rejects.
    expect(mockedLookup).not.toHaveBeenCalled();
    expect(res.status).toBe(401);
  });
});
