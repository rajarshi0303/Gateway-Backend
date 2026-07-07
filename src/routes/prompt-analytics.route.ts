import { Router, Request, Response, NextFunction } from "express";
import { requireOrg } from "../middleware/clerk-auth";
import {
  getPromptAnalytics,
  parseRange,
  type PromptAnalyticsFilters,
} from "../services/prompt-analytics.service";

// GET /prompt-analytics — deterministic, on-demand Prompt Analytics for the
// Prompt Analytics dashboard. Available to all org members (read-only analytics).
// orgId always comes from the verified session (req.gateway), never the client.
// Optional query params mirror the analytics filter toolbar: range (24h|7d|30d|90d,
// default 7d), provider, model, env, feature. Passing prompt_name additionally
// returns that prompt's per-version breakdown (the version-comparison drilldown).

const router = Router();
router.use(requireOrg);

router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.gateway!.orgId;
    const range = parseRange(typeof req.query.range === "string" ? req.query.range : null);
    const qp = (k: string): string | null =>
      typeof req.query[k] === "string" && req.query[k] !== "" ? (req.query[k] as string) : null;
    const filters: PromptAnalyticsFilters = {
      provider: qp("provider"),
      model: qp("model"),
      env: qp("env"),
      feature: qp("feature"),
      prompt_name: qp("prompt_name"),
    };

    const analytics = await getPromptAnalytics(orgId, range, filters, res.locals.abortSignal);
    res.json({ data: analytics });
  } catch (err) {
    next(err);
  }
});

export default router;
