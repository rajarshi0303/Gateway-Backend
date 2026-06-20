import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { requireOrg } from "../middleware/clerk-auth";
import { createLogger } from "../lib/logger";
import { guardrailConfigSchema } from "../guardrails/types";
import { isCatalogModel } from "../routing/catalog";
import {
  getGuardrailSettings,
  upsertGuardrailSettings,
  listGuardrailViolations,
} from "../services/guardrails.service";

const router = Router();

const putBodySchema = z.object({
  enabled: z.boolean(),
  // Reject cost-aware candidate models that aren't in the routing catalog — a
  // stale/typo'd name would silently never qualify. Same pattern as routing-rule
  // action validation. Schema-level shape is enforced by guardrailConfigSchema.
  config: guardrailConfigSchema.superRefine((cfg, ctx) => {
    const candidates = cfg.max_cost_per_request?.candidates;
    if (!candidates) return;
    candidates.forEach((model, i) => {
      if (!isCatalogModel(model)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["max_cost_per_request", "candidates", i],
          message: `Unknown model "${model}" — not in the routing catalog`,
        });
      }
    });
  }),
});

const violationsQuerySchema = z.object({
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  type: z
    .enum([
      "pii",
      "prompt_injection",
      "keyword_blocking",
      "max_input_tokens",
      "max_cost_per_request",
    ])
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

router.use(requireOrg);

// Full settings for the dashboard.
router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  const log = createLogger({ org: req.gateway!.orgId });
  try {
    const settings = await getGuardrailSettings(
      req.gateway!.orgId,
      res.locals.abortSignal,
    );
    res.json({ data: settings });
    log.info("guardrail", "Read guardrail config");
  } catch (err) {
    next(err);
  }
});

// Create/replace the org's guardrail config (singleton per org).
router.put("/", async (req: Request, res: Response, next: NextFunction) => {
  const log = createLogger({ org: req.gateway!.orgId });
  const parsed = putBodySchema.safeParse(req.body);
  if (!parsed.success) {
    log.warn("guardrail", "Invalid request", { reason: "config body validation failed" });
    return res
      .status(400)
      .json({ error: "Invalid body", details: parsed.error.issues });
  }

  try {
    const saved = await upsertGuardrailSettings({
      orgId: req.gateway!.orgId,
      userId: req.gateway!.userId!,
      enabled: parsed.data.enabled,
      config: parsed.data.config,
      signal: res.locals.abortSignal,
    });
    res.json({ data: saved });
    log.info("guardrail", "Updated guardrail config", { enabled: parsed.data.enabled });
  } catch (err) {
    next(err);
  }
});

// Recent guardrail violations for the org (audit / dashboard).
router.get("/violations", async (req: Request, res: Response, next: NextFunction) => {
  const log = createLogger({ org: req.gateway!.orgId });
  const parsed = violationsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    log.warn("guardrail", "Invalid request", { reason: "violations query validation failed" });
    return res
      .status(400)
      .json({ error: "Invalid query", details: parsed.error.issues });
  }

  try {
    const rows = await listGuardrailViolations(
      req.gateway!.orgId,
      parsed.data,
      res.locals.abortSignal,
    );
    res.json({ data: rows });
    log.info("guardrail", "Listed guardrail violations", { count: rows.length });
  } catch (err) {
    next(err);
  }
});

export default router;
