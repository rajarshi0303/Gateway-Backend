import type { Request, Response, NextFunction } from "express";
import { getAuth } from "@clerk/express";

export interface GatewayAuthContext {
  userId: string | null;
  orgId: string;
  orgRole: string | null;
  authType: "session" | "api_key";
}

declare global {
  namespace Express {
    interface Request {
      gateway?: GatewayAuthContext;
    }
  }
}

export function requireOrg(req: Request, res: Response, next: NextFunction) {
  const auth = getAuth(req);

  if (!auth.userId) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  if (!auth.orgId) {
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
