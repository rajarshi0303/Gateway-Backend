import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { requireGatewayAuth } from "../middleware/gateway-auth";
import { MissingProviderKeyError, runChat } from "../services/chat.service";
import { UnknownModelError } from "../providers/registry";

const router = Router();

const messageSchema = z.object({
  role: z.enum(["system", "user", "assistant"]),
  content: z.string().min(1),
});

const chatBodySchema = z.object({
  model: z.string().min(1),
  messages: z.array(messageSchema).min(1),
  feature: z.string().min(1).max(64).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().positive().max(32000).optional(),
});

router.use(requireGatewayAuth);

router.post("/", async (req: Request, res: Response, next: NextFunction) => {
  const parsed = chatBodySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid body", details: parsed.error.issues });
  }

  try {
    const result = await runChat({
      ...parsed.data,
      orgId: req.gateway!.orgId,
      userId: req.gateway!.userId,
    });
    res.json(result);
  } catch (err) {
    if (err instanceof UnknownModelError) {
      return res.status(400).json({ error: err.message });
    }
    if (err instanceof MissingProviderKeyError) {
      return res.status(400).json({ error: err.message, provider: err.provider });
    }
    next(err);
  }
});

export default router;
