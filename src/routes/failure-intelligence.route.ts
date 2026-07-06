import { Router, Request, Response, NextFunction } from "express";
import { requireOrg } from "../middleware/clerk-auth";
import {
  getFailureClusters,
  parseRange,
  type FailureFilters,
} from "../services/failure-intelligence.service";

// GET /failures — deterministic, on-demand AI Failure Intelligence for the Request
// Analytics panel. Groups AI failures into actionable clusters (rate limit, auth,
// timeouts, hallucinations, token limit, guardrail blocks, …) with root cause,
// suggested fix, severity, and trend. Available to all org members (read-only
// analytics). orgId always comes from the verified session (req.gateway), never
// the client. Optional query params mirror the analytics filter toolbar: range
// (24h|7d|30d|90d, default 7d), provider, model, env, feature.

const router = Router();
router.use(requireOrg);

router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.gateway!.orgId;
    const range = parseRange(typeof req.query.range === "string" ? req.query.range : null);
    const qp = (k: string): string | null =>
      typeof req.query[k] === "string" && req.query[k] !== "" ? (req.query[k] as string) : null;
    const filters: FailureFilters = {
      provider: qp("provider"),
      model: qp("model"),
      env: qp("env"),
      feature: qp("feature"),
    };

    const clusters = await getFailureClusters(orgId, range, filters, res.locals.abortSignal);
    res.json({ data: clusters });
  } catch (err) {
    next(err);
  }
});

export default router;
