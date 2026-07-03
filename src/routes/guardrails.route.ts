import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { requireOrg } from "../middleware/clerk-auth";
import { createLogger } from "../lib/logger";
import { guardrailConfigSchema } from "../guardrails/types";
import {
  getGuardrailSettings,
  upsertGuardrailSettings,
  listGuardrailViolations,
  getGuardrailViolationStats,
} from "../services/guardrails.service";

const router = Router();

const putBodySchema = z.object({
  enabled: z.boolean(),
  config: guardrailConfigSchema,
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
      "content_moderation",
      "custom_regex",
    ])
    .optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

router.use(requireOrg);

// Full settings for the dashboard.
router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const settings = await getGuardrailSettings(
      req.gateway!.orgId,
      res.locals.abortSignal,
    );
    res.json({ data: settings });
  } catch (err) {
    next(err);
  }
});

// Create/replace the org's guardrail config (singleton per org).
router.put("/", async (req: Request, res: Response, next: NextFunction) => {
  const log = createLogger({ org: req.gateway!.orgId });
  const parsed = putBodySchema.safeParse(req.body);
  if (!parsed.success) {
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
    log.info("guardrail", "Updated guardrail config", {
      userId: req.gateway!.userId!,
      enabled: saved.enabled,
    });
    res.json({ data: saved });
  } catch (err) {
    next(err);
  }
});

// Aggregate violation counts for the dashboard overview cards.
router.get(
  "/violations/stats",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const stats = await getGuardrailViolationStats(
        req.gateway!.orgId,
        res.locals.abortSignal,
      );
      res.json({ data: stats });
    } catch (err) {
      next(err);
    }
  },
);

// Paginated guardrail violations for the org (audit / dashboard).
router.get("/violations", async (req: Request, res: Response, next: NextFunction) => {
  const parsed = violationsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ error: "Invalid query", details: parsed.error.issues });
  }

  try {
    const result = await listGuardrailViolations(
      req.gateway!.orgId,
      parsed.data,
      res.locals.abortSignal,
    );
    res.json({
      data: result.rows,
      total: result.total,
      page: result.page,
      pageSize: result.pageSize,
      totalPages: result.totalPages,
    });
  } catch (err) {
    next(err);
  }
});

export default router;
