import type { Request, Response, NextFunction } from "express";
import { getAuth } from "@clerk/express";
import { isGatewayKey } from "../lib/gateway-keys";
import { lookupGatewayKey } from "../services/gateway-keys.service";
import { createLogger } from "../lib/logger";

const log = createLogger();

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : null;
}

export async function requireGatewayAuth(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const token = extractBearerToken(req);

  if (token && isGatewayKey(token)) {
    try {
      const result = await lookupGatewayKey(token);
      if (!result) {
        log.warn("auth", "Gateway key rejected", { reason: "invalid_or_revoked" });
        return res.status(401).json({ error: "Invalid or revoked API key." });
      }
      req.gateway = {
        userId: null,
        orgId: result.orgId,
        orgRole: null,
        authType: "api_key",
      };
      return next();
    } catch (err) {
      return next(err);
    }
  }

  const auth = getAuth(req);
  if (!auth.userId) {
    log.warn("auth", "Request rejected", { reason: "unauthenticated" });
    return res.status(401).json({ error: "Unauthorized" });
  }
  if (!auth.orgId) {
    log.warn("auth", "Request rejected", { reason: "no_active_org" });
    return res.status(400).json({
      error: "No active organization. Select an organization in the dashboard first.",
    });
  }

  req.gateway = {
    userId: auth.userId,
    orgId: auth.orgId,
    orgRole: auth.orgRole ?? null,
    authType: "session",
  };
  next();
}
