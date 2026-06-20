import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { requireOrg } from "../middleware/clerk-auth";
import { createLogger } from "../lib/logger";
import {
  deleteProviderKey,
  listProviderKeys,
  upsertProviderKey,
} from "../services/provider-keys.service";

const router = Router();

const upsertBodySchema = z.object({
  provider: z.enum(["openai", "anthropic"]),
  apiKey: z.string().min(20, "API key looks too short"),
});

const providerParamSchema = z.object({
  provider: z.enum(["openai", "anthropic"]),
});

router.use(requireOrg);

router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  const orgId = req.gateway!.orgId;
  const log = createLogger({ org: orgId });
  try {
    const keys = await listProviderKeys(orgId, res.locals.abortSignal);
    log.info("provider-key", "Listed provider keys", { count: keys.length });
    res.json({ data: keys });
  } catch (err) {
    next(err);
  }
});

router.post("/", async (req: Request, res: Response, next: NextFunction) => {
  const orgId = req.gateway!.orgId;
  const log = createLogger({ org: orgId });
  const parsed = upsertBodySchema.safeParse(req.body);
  if (!parsed.success) {
    log.warn("provider-key", "Invalid body", { reason: "validation" });
    return res.status(400).json({ error: "Invalid body", details: parsed.error.issues });
  }

  try {
    const saved = await upsertProviderKey({
      orgId,
      userId: req.gateway!.userId!,
      provider: parsed.data.provider,
      apiKey: parsed.data.apiKey,
      signal: res.locals.abortSignal,
    });
    log.info("provider-key", "Saved provider key", { provider: parsed.data.provider });
    res.status(201).json({ data: saved });
  } catch (err) {
    next(err);
  }
});

router.delete("/:provider", async (req: Request, res: Response, next: NextFunction) => {
  const orgId = req.gateway!.orgId;
  const log = createLogger({ org: orgId });
  const parsed = providerParamSchema.safeParse(req.params);
  if (!parsed.success) {
    log.warn("provider-key", "Invalid provider", { reason: "validation" });
    return res.status(400).json({ error: "Invalid provider" });
  }

  try {
    const deleted = await deleteProviderKey({
      orgId,
      provider: parsed.data.provider,
      signal: res.locals.abortSignal,
    });
    if (!deleted) {
      log.warn("provider-key", "Provider key not found", { provider: parsed.data.provider });
      return res.status(404).json({ error: "Not found" });
    }
    log.info("provider-key", "Deleted provider key", { provider: parsed.data.provider });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

export default router;
