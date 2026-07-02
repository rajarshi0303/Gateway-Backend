import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { requireOrg } from "../middleware/clerk-auth";
import { computeWhatIf, getWhatIfFacets, isWhatIfError } from "../services/whatif.service";

const router = Router();

// Preset ranges for the What-If simulation. `this_month` is month-to-date and
// matches the dashboard's headline framing ("saved this month"). All windows are
// computed in UTC — consistent with the analytics/forecast aggregations, which
// also bucket on started_at in UTC. Documented in the cost-governance domain doc.
const RANGES = ["7d", "30d", "90d", "this_month"] as const;
type RangeKey = (typeof RANGES)[number];

const DAY_MS = 24 * 60 * 60 * 1000;

/** Resolve a preset range to a half-open [from, to) UTC window. */
function rangeWindow(range: RangeKey): { from: Date; to: Date } {
  const to = new Date();
  if (range === "this_month") {
    const from = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), 1));
    return { from, to };
  }
  const days = range === "7d" ? 7 : range === "30d" ? 30 : 90;
  return { from: new Date(to.getTime() - days * DAY_MS), to };
}

const facetsQuerySchema = z.object({
  range: z.enum(RANGES).default("this_month"),
});

const computeQuerySchema = z.object({
  feature: z.string().min(1),
  currentModel: z.string().min(1),
  targetModel: z.string().min(1),
  range: z.enum(RANGES).default("this_month"),
});

router.use(requireOrg);

// Distinct (feature, models) pairs actually present in the org's logs — drives
// the feature + current-model dropdowns.
router.get("/facets", async (req: Request, res: Response, next: NextFunction) => {
  const parsed = facetsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query", details: parsed.error.issues });
  }
  try {
    const { from, to } = rangeWindow(parsed.data.range);
    const facets = await getWhatIfFacets(req.gateway!.orgId, from, to, res.locals.abortSignal);
    res.json({ data: facets });
  } catch (err) {
    next(err);
  }
});

// Simulate the cost of re-routing one feature's traffic from currentModel to
// targetModel over the selected window.
router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  const parsed = computeQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query", details: parsed.error.issues });
  }
  try {
    const { feature, currentModel, targetModel, range } = parsed.data;
    const { from, to } = rangeWindow(range);
    const result = await computeWhatIf(
      { orgId: req.gateway!.orgId, feature, currentModel, targetModel, from, to },
      res.locals.abortSignal,
    );
    if (isWhatIfError(result)) {
      return res.status(422).json({
        error: `Target model "${targetModel}" has no pricing — cannot simulate its cost.`,
      });
    }
    res.json({ data: result });
  } catch (err) {
    next(err);
  }
});

export default router;
