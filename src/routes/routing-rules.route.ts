import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { requireOrg } from "../middleware/clerk-auth";
import { createLogger } from "../lib/logger";
import {
  createRoutingRule,
  deleteRoutingRule,
  listRoutingRules,
} from "../services/routing-rules.service";
import {
  isCatalogModel,
  getCatalogEntry,
  MODEL_CATALOG,
  costScorePer1K,
} from "../routing/catalog";

const router = Router();

const conditionSchema = z.discriminatedUnion("field", [
  z.object({
    field: z.literal("task"),
    // A task label is a string; only equality is meaningful.
    operator: z.literal("eq"),
    value: z.string().trim().min(1),
  }),
  z.object({
    field: z.literal("prompt_tokens"),
    operator: z.enum(["eq", "gt", "gte", "lt", "lte"]),
    value: z.number().int().nonnegative(),
  }),
]);

const actionSchema = z
  .object({
    // Must be a model the routing catalog knows about, else the rule could never
    // resolve. Validated against the catalog rather than a hardcoded enum.
    model: z.string().refine(isCatalogModel, {
      message: "Unknown model — not present in the routing catalog",
    }),
    provider: z.enum(["openai", "anthropic"]).optional(),
  })
  // When provider is given, the (provider, model) PAIR must exist in the catalog.
  // model alone passing isCatalogModel isn't enough: e.g. { model: "gpt-5.5",
  // provider: "anthropic" } would be accepted but getCatalogEntry() in the engine
  // returns undefined, so the rule would be silently skipped on every request.
  .refine((a) => !a.provider || !!getCatalogEntry(a.provider, a.model), {
    message: "Unknown provider/model pair — not present in the routing catalog",
    path: ["provider"],
  });

const createBodySchema = z.object({
  enabled: z.boolean().optional().default(true),
  priority: z.number().int().min(0).max(10_000).optional().default(100),
  condition: conditionSchema,
  action: actionSchema,
});

const idParamSchema = z.object({
  id: z.string().uuid(),
});

router.use(requireOrg);

// Read-only model catalog — the dashboard uses this to populate the "route to"
// model dropdown and show routing metadata. Cost is the relative reference-mix
// score from pricing.ts (null when the model isn't priced). No org scoping: the
// catalog is global, but requireOrg still gates access to authenticated users.
router.get("/catalog", (req: Request, res: Response) => {
  const log = createLogger({ org: req.gateway!.orgId });
  res.json({
    data: MODEL_CATALOG.map((entry) => ({
      ...entry,
      costScorePer1K: costScorePer1K(entry),
    })),
  });
  log.info("routing", "Read routing catalog", { count: MODEL_CATALOG.length });
});

router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  const log = createLogger({ org: req.gateway!.orgId });
  try {
    const rules = await listRoutingRules(req.gateway!.orgId, res.locals.abortSignal);
    res.json({ data: rules });
    log.info("routing", "Listed routing rules", { count: rules.length });
  } catch (err) {
    next(err);
  }
});

router.post("/", async (req: Request, res: Response, next: NextFunction) => {
  const log = createLogger({ org: req.gateway!.orgId });
  const parsed = createBodySchema.safeParse(req.body);
  if (!parsed.success) {
    log.warn("routing", "Invalid request", { reason: "create body validation failed" });
    return res.status(400).json({ error: "Invalid body", details: parsed.error.issues });
  }

  try {
    const created = await createRoutingRule({
      orgId: req.gateway!.orgId,
      userId: req.gateway!.userId!,
      enabled: parsed.data.enabled,
      priority: parsed.data.priority,
      condition: parsed.data.condition,
      action: parsed.data.action,
      signal: res.locals.abortSignal,
    });
    res.status(201).json({ data: created });
    log.info("routing", "Saved routing rule", { ruleId: created.id });
  } catch (err) {
    next(err);
  }
});

router.delete("/:id", async (req: Request, res: Response, next: NextFunction) => {
  const log = createLogger({ org: req.gateway!.orgId });
  const parsed = idParamSchema.safeParse(req.params);
  if (!parsed.success) {
    log.warn("routing", "Invalid request", { reason: "invalid rule id" });
    return res.status(400).json({ error: "Invalid id" });
  }

  try {
    const ok = await deleteRoutingRule({
      orgId: req.gateway!.orgId,
      id: parsed.data.id,
      signal: res.locals.abortSignal,
    });
    if (!ok) {
      log.warn("routing", "Routing rule not found", { ruleId: parsed.data.id });
      return res.status(404).json({ error: "Not found" });
    }
    res.status(204).send();
    log.info("routing", "Deleted routing rule", { ruleId: parsed.data.id });
  } catch (err) {
    next(err);
  }
});

export default router;
