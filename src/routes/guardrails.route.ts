import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { requireOrg } from "../middleware/clerk-auth";
import { createLogger } from "../lib/logger";
import { guardrailConfigSchema } from "../guardrails/types";
import type { OpenAIShapedRequest } from "../providers/types";
import { hasAnyActiveGuardrail } from "../guardrails/engine";
import { simulateGuardrails } from "../guardrails/simulator";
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

// Cap the prompt to bound the moderation call cost/latency (the only guardrail
// that leaves the box). Generous enough for realistic prompts.
const MAX_SIMULATE_PROMPT_LEN = 50_000;
const simulateBodySchema = z.object({
  prompt: z.string().min(1).max(MAX_SIMULATE_PROMPT_LEN),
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

// Policy Simulator — run the org's SAVED guardrail config against a pasted prompt
// and return the verdict of every active safety guardrail plus the overall
// decision. Read-only: loads config, runs the pure simulator, logs nothing and
// writes nothing. Off the request path (no gateway auth, no provider call).
router.post("/simulate", async (req: Request, res: Response, next: NextFunction) => {
  const parsed = simulateBodySchema.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ error: "Invalid body", details: parsed.error.issues });
  }

  try {
    const settings = await getGuardrailSettings(
      req.gateway!.orgId,
      res.locals.abortSignal,
    );

    // Nothing to run: engine off or no active guardrail. Mirror the request-path
    // skip so the UI can show a clear "engine disabled" state.
    if (!settings.enabled || !hasAnyActiveGuardrail(settings.config)) {
      return res.json({
        data: { engineEnabled: false, decision: "allow", results: [] },
      });
    }

    const messages = [{ role: "user", content: parsed.data.prompt }];
    const body = { model: "simulator", messages } as OpenAIShapedRequest;
    const result = await simulateGuardrails(settings.config, {
      body,
      content: messages,
    });

    res.json({ data: { engineEnabled: true, ...result } });
  } catch (err) {
    next(err);
  }
});

export default router;
