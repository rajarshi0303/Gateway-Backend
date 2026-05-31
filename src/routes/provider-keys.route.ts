import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { requireOrg } from "../middleware/clerk-auth";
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
  try {
    const keys = await listProviderKeys(req.gateway!.orgId, res.locals.abortSignal);
    res.json({ data: keys });
  } catch (err) {
    next(err);
  }
});

router.post("/", async (req: Request, res: Response, next: NextFunction) => {
  const parsed = upsertBodySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid body", details: parsed.error.issues });
  }

  try {
    const saved = await upsertProviderKey({
      orgId: req.gateway!.orgId,
      userId: req.gateway!.userId!,
      provider: parsed.data.provider,
      apiKey: parsed.data.apiKey,
      signal: res.locals.abortSignal,
    });
    res.status(201).json({ data: saved });
  } catch (err) {
    next(err);
  }
});

router.delete("/:provider", async (req: Request, res: Response, next: NextFunction) => {
  const parsed = providerParamSchema.safeParse(req.params);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid provider" });
  }

  try {
    const deleted = await deleteProviderKey({
      orgId: req.gateway!.orgId,
      provider: parsed.data.provider,
      signal: res.locals.abortSignal,
    });
    if (!deleted) return res.status(404).json({ error: "Not found" });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

export default router;
