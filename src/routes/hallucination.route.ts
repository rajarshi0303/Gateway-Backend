import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { requireOrg } from "../middleware/clerk-auth";
import { createLogger } from "../lib/logger";
import { sampleRateSchema } from "../hallucination/types";
import {
  getHallucinationSettings,
  upsertHallucinationSettings,
} from "../services/hallucination.service";

const router = Router();

// sampleRate is any whole percentage 1–100 (matches the DB CHECK constraint,
// migration 038). The dashboard offers presets as quick-picks, but any value in
// range is accepted.
const putBodySchema = z.object({
  enabled: z.boolean(),
  sampleRate: sampleRateSchema,
});

router.use(requireOrg);

// Full settings for the dashboard.
router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const settings = await getHallucinationSettings(
      req.gateway!.orgId,
      res.locals.abortSignal,
    );
    res.json({ data: settings });
  } catch (err) {
    next(err);
  }
});

// Create/replace the org's Hallucination Detection config (singleton per org).
router.put("/", async (req: Request, res: Response, next: NextFunction) => {
  const log = createLogger({ org: req.gateway!.orgId });
  const parsed = putBodySchema.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ error: "Invalid body", details: parsed.error.issues });
  }

  try {
    const saved = await upsertHallucinationSettings({
      orgId: req.gateway!.orgId,
      userId: req.gateway!.userId!,
      enabled: parsed.data.enabled,
      sampleRate: parsed.data.sampleRate,
      signal: res.locals.abortSignal,
    });
    log.info("hallucination", "Updated hallucination config", {
      userId: req.gateway!.userId!,
      enabled: saved.enabled,
      sampleRate: saved.sampleRate,
    });
    res.json({ data: saved });
  } catch (err) {
    next(err);
  }
});

export default router;
