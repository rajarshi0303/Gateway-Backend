import express, { Request, Response } from "express";
import cors from "cors";
import { clerkMiddleware } from "@clerk/express";
import { env } from "./config/env";
import { supabase } from "./config/supabase";
import { requireOrg } from "./middleware/clerk-auth";
import { requireGatewayAuth } from "./middleware/gateway-auth";
import providerKeysRouter from "./routes/provider-keys.route";
import apiKeysRouter from "./routes/api-keys.route";
import openaiProxyRouter from "./routes/openai-proxy.route";
import openaiResponsesRouter from "./routes/openai-responses.route";
import openaiModelsRouter from "./routes/openai-models.route";

const app = express();

app.use(cors());
// 25mb accommodates base64-encoded vision images and small audio inputs.
// OpenAI's vision guide accepts images that routinely exceed 5mb after base64.
app.use(express.json({ limit: "25mb" }));
app.use(clerkMiddleware());

app.get("/", (_req: Request, res: Response) => {
  res.send("AI Gateway backend is running.");
});

app.get("/health", async (_req: Request, res: Response) => {
  const { error } = await supabase.from("users").select("clerk_user_id").limit(1);
  if (error) {
    return res.status(500).json({ status: "error", db: error.message });
  }
  res.json({ status: "ok", db: "connected" });
});

app.get("/me", requireOrg, (req: Request, res: Response) => {
  res.json(req.gateway);
});

app.use("/provider-keys", providerKeysRouter);
app.use("/api-keys", apiKeysRouter);
// Authenticate the whole /openai surface once. Mounting several routers on the
// same path runs each router's middleware until a route matches, so a per-router
// requireGatewayAuth ran 1–3× per request (3× for /v1/models). One mount here
// means exactly one gateway-key lookup per request, and req.gateway persists to
// whichever router ultimately matches.
app.use("/openai", requireGatewayAuth);
app.use("/openai", openaiProxyRouter);
app.use("/openai", openaiResponsesRouter);
app.use("/openai", openaiModelsRouter);

app.use((err: unknown, _req: Request, res: Response, _next: express.NextFunction) => {
  console.error("Unhandled error:", err);
  res.status(500).json({ error: "Internal server error" });
});

app.listen(env.PORT, () => {
  console.log(`Server running on http://localhost:${env.PORT}`);
});
