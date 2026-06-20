import { Router, Request, Response, NextFunction } from "express";
import { requireOrg } from "../middleware/clerk-auth";
import { createLogger } from "../lib/logger";
import { isCatalogModel } from "../routing/catalog";
import { z } from "zod";
import {
  budgetConfigSchema,
  getBudgetSettings,
  upsertBudgetSettings,
  getCurrentPeriodSpend,
  listRecentBudgetActions,
} from "../services/budget.service";

const router = Router();

// Validate the fallback model against the routing catalog when the fallback_model
// policy is in use — a stale/typo'd name would never resolve at request time.
// (Provider availability for the org is re-checked on the request path against
// the org's configured provider keys.)
const putBodySchema = budgetConfigSchema.superRefine((cfg, ctx) => {
  if (cfg.enforcement_policy === "fallback_model" && cfg.fallback_model) {
    if (!isCatalogModel(cfg.fallback_model)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["fallback_model"],
        message: `Unknown model "${cfg.fallback_model}" — not in the routing catalog`,
      });
    }
  }
});

router.use(requireOrg);

// Settings + current-period status + recent actions for the dashboard.
router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  const log = createLogger({ org: req.gateway!.orgId });
  try {
    const orgId = req.gateway!.orgId;
    const signal = res.locals.abortSignal;
    const [settings, spend, recentActions] = await Promise.all([
      getBudgetSettings(orgId, signal),
      getCurrentPeriodSpend(orgId),
      listRecentBudgetActions(orgId, 20, signal),
    ]);

    const limit = settings.monthly_limit_usd;
    const usagePercent =
      limit && limit > 0 ? Math.round((spend.spendUsd / limit) * 10000) / 100 : null;
    // Computed live against the current limit (same as enforcement) so the status
    // reflects a raised/lowered limit immediately, rather than the stored
    // budget_periods.over_budget flag which only updates on a successful request.
    const overBudget = limit != null && limit > 0 && spend.spendUsd >= limit;

    res.json({
      data: {
        settings,
        status: {
          periodStart: spend.periodStart,
          spendUsd: spend.spendUsd,
          limitUsd: limit,
          remainingUsd: limit != null ? Math.max(limit - spend.spendUsd, 0) : null,
          usagePercent,
          overBudget,
          policy: settings.enforcement_policy,
        },
        recentActions,
      },
    });
    log.info("budget", "Read budget config", { recentActions: recentActions.length });
  } catch (err) {
    next(err);
  }
});

// Create/replace the org's budget config (singleton per org).
router.put("/", async (req: Request, res: Response, next: NextFunction) => {
  const log = createLogger({ org: req.gateway!.orgId });
  const parsed = putBodySchema.safeParse(req.body);
  if (!parsed.success) {
    log.warn("budget", "Invalid request", { reason: "config body validation failed" });
    return res
      .status(400)
      .json({ error: "Invalid body", details: parsed.error.issues });
  }

  try {
    const saved = await upsertBudgetSettings({
      orgId: req.gateway!.orgId,
      userId: req.gateway!.userId!,
      config: parsed.data,
      signal: res.locals.abortSignal,
    });
    res.json({ data: saved });
    log.info("budget", "Updated budget config", {
      enabled: parsed.data.enabled,
      limitUsd: parsed.data.monthly_limit_usd,
    });
  } catch (err) {
    next(err);
  }
});

export default router;
