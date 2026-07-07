import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import { clerkMiddleware } from "@clerk/express";
import { env } from "./config/env";
import { supabase } from "./config/supabase";
import { requireOrg } from "./middleware/clerk-auth";
import { requireGatewayAuth } from "./middleware/gateway-auth";
import providerKeysRouter from "./routes/provider-keys.route";
import apiKeysRouter from "./routes/api-keys.route";
import routingPoliciesRouter from "./routes/routing-policies.route";
import guardrailsRouter from "./routes/guardrails.route";
import budgetsRouter from "./routes/budgets.route";
import hallucinationRouter from "./routes/hallucination.route";
import whatifRouter from "./routes/whatif.route";
import orgQualityRouter from "./routes/org-quality.route";
import insightsRouter from "./routes/insights.route";
import failureIntelligenceRouter from "./routes/failure-intelligence.route";
import promptAnalyticsRouter from "./routes/prompt-analytics.route";
import openaiProxyRouter from "./routes/openai-proxy.route";
import openaiResponsesRouter from "./routes/openai-responses.route";
import openaiModelsRouter from "./routes/openai-models.route";
import pricingSyncRouter from "./routes/pricing-sync.route";
import { loadPricingCache } from "./services/pricing.service";
import { drainBackgroundTasks } from "./lib/background-tasks";
import { startForecastCron } from "./jobs/forecast-cron";
import { startRoutingMetricsCron } from "./jobs/routing-metrics-cron";
import { startAnomalyCron } from "./jobs/anomaly-cron";
import { startOrgQualityCron } from "./jobs/org-quality-cron";
import type { ScheduledTask } from "node-cron";
import { createLogger } from "./lib/logger";

const log = createLogger();

const app = express();

app.use(cors());
// 25mb accommodates base64-encoded vision images and small audio inputs.
// OpenAI's vision guide accepts images that routinely exceed 5mb after base64.
app.use(express.json({ limit: "25mb" }));
app.use(clerkMiddleware());

// Handler/response timeout for the lightweight, non-/openai routes (/, /health,
// /me, /provider-keys, /api-keys). Each does a Supabase round-trip, so a stalled
// DB call would otherwise hold the connection open with no application bound —
// server.requestTimeout (below) only covers request *receipt*, not how long a
// handler runs. On timeout we abort an AbortController (cancelling the in-flight
// PostgREST request, which cancels the underlying SQL statement) AND return 503,
// so both the client connection and the DB work are bounded. Handlers reach the
// signal via res.locals.abortSignal and forward it to PostgREST .abortSignal().
// The /openai surface is exempt: it self-manages per-attempt and whole-request
// deadlines and streams responses that legitimately outlast this window.
const ROUTE_TIMEOUT_MS = 15_000;

app.use((req: Request, res: Response, next: NextFunction) => {
  if (req.path === "/openai" || req.path.startsWith("/openai/")) return next();
  const ac = new AbortController();
  res.locals.abortSignal = ac.signal;
  const timer = setTimeout(() => {
    ac.abort(); // cancel the in-flight Supabase round-trip
    if (res.headersSent) return; // response already underway — let it finish
    res.status(503).json({ error: "Request timed out" });
  }, ROUTE_TIMEOUT_MS);
  res.on("finish", () => clearTimeout(timer));
  res.on("close", () => clearTimeout(timer));
  next();
});

app.get("/", (_req: Request, res: Response) => {
  res.send("AI Gateway backend is running.");
});

app.get("/health", async (_req: Request, res: Response) => {
  const query = supabase.from("users").select("clerk_user_id").limit(1);
  const { error } = await (res.locals.abortSignal
    ? query.abortSignal(res.locals.abortSignal)
    : query);
  if (error) {
    // Liveness success is intentionally NOT logged (LBs poll /health constantly
    // — logging every hit floods the stream); only a real DB failure is surfaced.
    log.error("health", "Health check failed — db unreachable", { error: error.message });
    return res.status(500).json({ status: "error", db: error.message });
  }
  res.json({ status: "ok", db: "connected" });
});

app.get("/me", requireOrg, (req: Request, res: Response) => {
  createLogger({ org: req.gateway!.orgId }).info("auth", "Profile read", {
    authType: req.gateway!.authType,
  });
  res.json(req.gateway);
});

app.use("/provider-keys", providerKeysRouter);
app.use("/api-keys", apiKeysRouter);
app.use("/routing-policies", routingPoliciesRouter);
app.use("/guardrails", guardrailsRouter);
app.use("/budgets", budgetsRouter);
app.use("/hallucination", hallucinationRouter);
app.use("/whatif", whatifRouter);
app.use("/quality", orgQualityRouter);
app.use("/insights", insightsRouter);
app.use("/failures", failureIntelligenceRouter);
app.use("/prompt-analytics", promptAnalyticsRouter);
// Authenticate the whole /openai surface once. Mounting several routers on the
// same path runs each router's middleware until a route matches, so a per-router
// requireGatewayAuth ran 1–3× per request (3× for /v1/models). One mount here
// means exactly one gateway-key lookup per request, and req.gateway persists to
// whichever router ultimately matches.
app.use("/openai", requireGatewayAuth); // Authenticate the whole /openai surface once (for all three routes)
app.use("/openai", openaiProxyRouter); // Contains the Main completions gateway — multi-provider, fallback, streaming (POST /openai/v1/chat/completions)
app.use("/openai", openaiResponsesRouter); // OpenAI-only passthrough for Responses API (POST /openai/v1/responses)
app.use("/openai", openaiModelsRouter); // OpenAI-only passthrough for Models API (GET /openai/v1/models)
app.use("/internal", pricingSyncRouter); // Internal ops endpoints (pricing sync, etc.)
// Catch-all for unrecognized /openai/* paths — must come after all supported route mounts.
app.use("/openai", (req: Request, res: Response) => {
  createLogger({ org: req.gateway?.orgId }).warn("request", "Unsupported endpoint", {
    method: req.method,
    path: req.path,
    http: 501,
  });
  res.status(501).json({
    error: {
      message: `The endpoint ${req.method} ${req.path} is not supported by this gateway.`,
      type: "invalid_request_error",
      code: "unsupported_endpoint",
    },
  });
});

app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  // If the response already went out (e.g. the route-timeout middleware sent 503
  // and then the aborted Supabase call rejected), let Express's default handler
  // close the socket — a second write would only throw ERR_HTTP_HEADERS_SENT.
  if (res.headersSent) return next(err);
  log.error("request", "Unhandled error", { error: err instanceof Error ? err.message : String(err) });
  res.status(500).json({ error: "Internal server error" });
});

// Graceful shutdown. On SIGTERM/SIGINT (every rolling deploy sends SIGTERM)
// Node's default action is to terminate immediately — which would drop the
// in-flight tail of detached request_logs writes. Instead: stop accepting new
// connections, drain the background log writes (bounded by SHUTDOWN_DRAIN_MS so
// shutdown can't hang on a wedged DB or a long-lived SSE stream), then exit.
const SHUTDOWN_DRAIN_MS = 5_000;
let shuttingDown = false;
let server: ReturnType<typeof app.listen>;
let forecastCron: ScheduledTask | null = null;
let routingMetricsCron: ScheduledTask | null = null;
let anomalyCron: ScheduledTask | null = null;
let orgQualityCron: ScheduledTask | null = null;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return; // ignore a second signal
  shuttingDown = true;
  log.info("shutdown", "Signal received: closing server and draining background tasks", { signal });
  // Stop the forecast, routing-metrics, anomaly, and org-quality schedulers so no
  // new sweep starts mid-shutdown.
  forecastCron?.stop();
  routingMetricsCron?.stop();
  anomalyCron?.stop();
  orgQualityCron?.stop();
  // Stop accepting new connections; existing ones are allowed to finish (or are
  // cut off when we exit below). We don't await the callback — the drain window
  // is the authoritative shutdown bound.
  server?.close();
  await drainBackgroundTasks(SHUTDOWN_DRAIN_MS);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

async function start(): Promise<void> {
  // Load pricing cache from DB before accepting traffic so cost calculations
  // have data from the first request. Failure is non-fatal — the server still
  // starts and falls back to per-request DB lookups.
  await loadPricingCache();

  // Daily cost-forecast sweep (no-op unless FORECAST_SWEEP_ENABLED). Started after
  // the pricing cache so cost calculations have data; stopped on shutdown.
  forecastCron = startForecastCron();

  // Bi-daily routing-metrics sweep (no-op unless ROUTING_METRICS_ENABLED). Aggregates
  // request_logs into routing_metrics to provide live latency/reliability signals for
  // the intelligent routing engine. Enable on ONE instance only.
  routingMetricsCron = startRoutingMetricsCron();

  // Daily cost-anomaly sweep (no-op unless ANOMALY_SWEEP_ENABLED). Compares the
  // previous complete UTC day's spend against a trailing baseline and flags spikes.
  // Enable on ONE instance only (dedup is not cross-instance atomic).
  anomalyCron = startAnomalyCron();

  // Daily org-quality-score sweep (no-op unless ORG_QUALITY_SWEEP_ENABLED). Aggregates
  // request_logs.response_score into org_quality_scores — the dashboard's primary
  // AI-quality KPI. Enable on ONE instance only.
  orgQualityCron = startOrgQualityCron();

  server = app.listen(env.PORT, () => {
    log.info("startup", "Server running", { port: env.PORT });
  });

  // Socket-level HTTP server hardening (applies to every route). These bound how
  // long the CLIENT may take to deliver its request — protection against slow /
  // malicious peers (slowloris, trickled bodies) that hold a connection open. They
  // do NOT bound handler execution time (see the route timeout middleware above).
  // headersTimeout and requestTimeout match the Node 18+ defaults; set explicitly
  // to document intent and survive future default changes. keepAliveTimeout below
  // is deliberately raised above its 5s default (see its own note).
  server.headersTimeout = 60_000; // receive complete request headers (slowloris guard)
  server.requestTimeout = 300_000; // receive the full request, incl. the 25mb body cap
  // Idle keep-alive. Kept above the common 60s load-balancer idle so the LB never
  // reuses a socket Node just closed (a classic source of sporadic 502s).
  server.keepAliveTimeout = 65_000;
}

start().catch((err) => {
  log.error("startup", "Fatal startup error", { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
