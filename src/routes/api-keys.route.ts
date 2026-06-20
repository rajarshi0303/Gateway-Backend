import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { requireOrg } from "../middleware/clerk-auth";
import { createLogger } from "../lib/logger";
import {
  createGatewayKey,
  listGatewayKeys,
  revokeGatewayKey,
} from "../services/gateway-keys.service";

const router = Router();

const createBodySchema = z.object({
  name: z.string().trim().min(1).max(64),
});

const idParamSchema = z.object({
  id: z.string().uuid(),
});

router.use(requireOrg);

router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  const orgId = req.gateway!.orgId;
  const log = createLogger({ org: orgId });
  try {
    const keys = await listGatewayKeys(orgId, res.locals.abortSignal);
    log.info("api-key", "Listed gateway keys", { count: keys.length });
    res.json({ data: keys });
  } catch (err) {
    next(err);
  }
});

router.post("/", async (req: Request, res: Response, next: NextFunction) => {
  const orgId = req.gateway!.orgId;
  const log = createLogger({ org: orgId });
  const parsed = createBodySchema.safeParse(req.body);
  if (!parsed.success) {
    log.warn("api-key", "Invalid body", { reason: "validation" });
    return res.status(400).json({ error: "Invalid body", details: parsed.error.issues });
  }

  try {
    const created = await createGatewayKey({
      orgId,
      userId: req.gateway!.userId!,
      name: parsed.data.name,
      signal: res.locals.abortSignal,
    });
    log.info("api-key", "Created gateway key", { keyId: created.id, name: created.name });
    res.status(201).json({ data: created });
  } catch (err) {
    next(err);
  }
});

router.delete("/:id", async (req: Request, res: Response, next: NextFunction) => {
  const orgId = req.gateway!.orgId;
  const log = createLogger({ org: orgId });
  const parsed = idParamSchema.safeParse(req.params);
  if (!parsed.success) {
    log.warn("api-key", "Invalid id", { reason: "validation" });
    return res.status(400).json({ error: "Invalid id" });
  }

  try {
    const ok = await revokeGatewayKey({
      orgId,
      id: parsed.data.id,
      signal: res.locals.abortSignal,
    });
    if (!ok) {
      log.warn("api-key", "Gateway key not found", { keyId: parsed.data.id });
      return res.status(404).json({ error: "Not found" });
    }
    log.info("api-key", "Revoked gateway key", { keyId: parsed.data.id });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

export default router;
