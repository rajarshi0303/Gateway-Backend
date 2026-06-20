import { Router, Request, Response } from "express";
import { env } from "../config/env";
import { createLogger } from "../lib/logger";
import { runPricingSync } from "../services/pricing-sync.service";

const router = Router();

// POST /internal/sync-pricing
// Triggers a full LiteLLM pricing sync. Protected by a bearer token.
// Returns 503 if PRICING_SYNC_SECRET is not configured (endpoint disabled).
router.post("/sync-pricing", async (req: Request, res: Response) => {
  const log = createLogger();
  if (!env.PRICING_SYNC_SECRET) {
    return res.status(503).json({ error: "Pricing sync is not configured on this server." });
  }

  const authHeader = req.headers.authorization ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (token !== env.PRICING_SYNC_SECRET) {
    log.warn("pricing-sync", "Sync rejected", { reason: "bad_secret" });
    return res.status(401).json({ error: "Unauthorized." });
  }

  log.info("pricing-sync", "Pricing sync requested");
  const result = await runPricingSync();
  const statusCode = result.status === "completed" ? 200 : 500;
  return res.status(statusCode).json(result);
});

export default router;
