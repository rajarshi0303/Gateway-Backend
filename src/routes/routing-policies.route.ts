import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { requireOrg } from "../middleware/clerk-auth";
import { createLogger } from "../lib/logger";
import {
  createPolicy,
  deletePolicy,
  listPolicies,
  updatePolicy,
  type PolicyInput,
} from "../services/feature-policies.service";
import {
  isCatalogModel,
  getCatalogEntry,
  MODEL_CATALOG,
  costScorePer1K,
  ROUTING_GOALS,
  CAPABILITY_KEYS,
} from "../routing/catalog";
import { PROVIDER_IDS } from "../providers/types";

const router = Router();

// Input-Token rule (migrated from V1's prompt_tokens condition + action): when
// the estimated prompt size matches, pin the action model.
const inputTokenSchema = z
  .object({
    operator: z.enum(["eq", "gt", "gte", "lt", "lte"]),
    value: z.number().int().nonnegative(),
    action: z.object({
      // Must be a model the catalog knows about, else the rule could never resolve.
      model: z.string().refine(isCatalogModel, {
        message: "Unknown model — not present in the routing catalog",
      }),
      provider: z.enum(PROVIDER_IDS).optional(),
    }),
  })
  // When provider is given, the (provider, model) PAIR must exist in the catalog.
  .refine((r) => !r.action.provider || !!getCatalogEntry(r.action.provider, r.action.model), {
    message: "Unknown provider/model pair — not present in the routing catalog",
    path: ["action", "provider"],
  });

const policyBodySchema = z
  .object({
    // Either a named feature policy, or the org Default Routing Policy.
    feature: z.string().trim().min(1).nullish(),
    is_default: z.boolean().optional().default(false),
    goal: z.enum(ROUTING_GOALS),
    required_capabilities: z.array(z.enum(CAPABILITY_KEYS)).optional().default([]),
    preferred_providers: z.array(z.enum(PROVIDER_IDS)).optional().default([]),
    preferred_models: z
      .array(
        z.string().refine(isCatalogModel, {
          message: "Unknown model — not present in the routing catalog",
        }),
      )
      .optional()
      .default([]),
    input_token: inputTokenSchema.nullish(),
    // Force this feature to always route to one model, skipping the rest of
    // the pipeline (checked live against connected providers at request time).
    pinned_model: z
      .string()
      .refine(isCatalogModel, {
        message: "Unknown model — not present in the routing catalog",
      })
      .nullish(),
    enabled: z.boolean().optional().default(true),
  })
  // Exactly one of: a named feature, or the default policy.
  .refine((p) => (p.is_default ? !p.feature : !!p.feature), {
    message: "Provide a feature name, or set is_default (not both, not neither)",
    path: ["feature"],
  });

// Normalize the validated body into the service's PolicyInput shape.
function toPolicyInput(data: z.infer<typeof policyBodySchema>): PolicyInput {
  return {
    feature: data.is_default ? null : data.feature ?? null,
    is_default: data.is_default,
    goal: data.goal,
    required_capabilities: data.required_capabilities,
    preferred_providers: data.preferred_providers,
    preferred_models: data.preferred_models,
    input_token: data.input_token ?? null,
    pinned_model: data.pinned_model ?? null,
    enabled: data.enabled,
  };
}

const idParamSchema = z.object({ id: z.string().uuid() });

// Postgres unique-violation — a duplicate feature or a second default policy.
function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "23505";
}

router.use(requireOrg);

// Read-only model catalog — the dashboard uses this to populate the preferred-
// model / input-token pickers and show routing metadata. No org scoping: the
// catalog is global, but requireOrg still gates access to authenticated users.
router.get("/catalog", (req: Request, res: Response) => {
  res.json({
    data: MODEL_CATALOG.map((entry) => ({
      ...entry,
      costScorePer1K: costScorePer1K(entry),
    })),
  });
});

router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const policies = await listPolicies(req.gateway!.orgId, res.locals.abortSignal);
    res.json({ data: policies });
  } catch (err) {
    next(err);
  }
});

router.post("/", async (req: Request, res: Response, next: NextFunction) => {
  const log = createLogger({ org: req.gateway!.orgId });
  const parsed = policyBodySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid body", details: parsed.error.issues });
  }

  try {
    const created = await createPolicy({
      orgId: req.gateway!.orgId,
      userId: req.gateway!.userId!,
      input: toPolicyInput(parsed.data),
      signal: res.locals.abortSignal,
    });
    log.info("routing", "Saved routing policy", {
      policyId: created.id,
      feature: created.feature,
      isDefault: created.is_default,
      userId: req.gateway!.userId!,
    });
    res.status(201).json({ data: created });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return res.status(409).json({
        error: "A policy for this feature already exists, or a default policy is already set",
      });
    }
    next(err);
  }
});

router.put("/:id", async (req: Request, res: Response, next: NextFunction) => {
  const log = createLogger({ org: req.gateway!.orgId });
  const idParsed = idParamSchema.safeParse(req.params);
  if (!idParsed.success) {
    return res.status(400).json({ error: "Invalid id" });
  }
  const parsed = policyBodySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid body", details: parsed.error.issues });
  }

  try {
    const updated = await updatePolicy({
      orgId: req.gateway!.orgId,
      id: idParsed.data.id,
      input: toPolicyInput(parsed.data),
      signal: res.locals.abortSignal,
    });
    if (!updated) {
      return res.status(404).json({ error: "Not found" });
    }
    log.info("routing", "Updated routing policy", {
      policyId: updated.id,
      feature: updated.feature,
      isDefault: updated.is_default,
      userId: req.gateway!.userId!,
    });
    res.json({ data: updated });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return res.status(409).json({
        error: "A policy for this feature already exists, or a default policy is already set",
      });
    }
    next(err);
  }
});

router.delete("/:id", async (req: Request, res: Response, next: NextFunction) => {
  const log = createLogger({ org: req.gateway!.orgId });
  const parsed = idParamSchema.safeParse(req.params);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid id" });
  }

  try {
    const ok = await deletePolicy({
      orgId: req.gateway!.orgId,
      id: parsed.data.id,
      signal: res.locals.abortSignal,
    });
    if (!ok) {
      return res.status(404).json({ error: "Not found" });
    }
    log.info("routing", "Deleted routing policy", {
      policyId: parsed.data.id,
      userId: req.gateway!.userId!,
    });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

export default router;
