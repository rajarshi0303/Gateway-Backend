import { Router, Request, Response, NextFunction } from "express";
import { requireOrg } from "../middleware/clerk-auth";
import { getOrgQualityScores } from "../services/org-quality.service";

const router = Router();

router.use(requireOrg);

// Organization AI Quality Score — the dashboard's primary AI-quality KPI, plus
// drilldowns by model/provider/feature-tag, all in one call since this is a small
// pre-aggregated read (unlike What-If's on-demand simulation, there's no expensive
// work to gate behind query params).
router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await getOrgQualityScores(req.gateway!.orgId, res.locals.abortSignal);
    res.json({ data });
  } catch (err) {
    next(err);
  }
});

export default router;
