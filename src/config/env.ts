import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().positive().default(5000),

  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),

  CLERK_PUBLISHABLE_KEY: z.string().min(1),
  CLERK_SECRET_KEY: z.string().min(1),

  // 32-byte key as 64-char hex string (AES-256-GCM)
  ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, "ENCRYPTION_KEY must be 64 hex chars (32 bytes)"),

  // Pricing sync — both optional; endpoint is disabled when PRICING_SYNC_SECRET is absent.
  PRICING_SYNC_SECRET: z.string().optional(),
  PRICING_CHANGE_ALERT_THRESHOLD_PCT: z.coerce.number().positive().default(20),

  // Resend — budget alert emails. Both optional; email sending is a no-op when
  // either is absent (budget enforcement never depends on email delivery).
  RESEND_API_KEY: z.string().optional(),
  RESEND_FROM_EMAIL: z.string().email().optional(),

  // Platform-level OpenAI key. Optional; today its only consumer is the
  // content-moderation guardrail (the one gateway-owned OpenAI call — normal proxy
  // traffic uses per-org provider keys, not this). The guardrail fails OPEN (no-op,
  // request proceeds) when it's absent, so moderation is disabled until a key is set.
  // The moderation call is bounded by MODERATION_TIMEOUT_MS.
  OPENAI_API_KEY: z.string().optional(),
  MODERATION_MODEL: z.string().default("omni-moderation-latest"),
  MODERATION_TIMEOUT_MS: z.coerce.number().int().positive().default(3000),

  // Hallucination Detection (V1: LLM-as-a-Judge). Reuses the platform OPENAI_API_KEY
  // above — the judge NEVER uses an org's provider key. Runs asynchronously after
  // the response is returned, so the timeout is generous (it's off the hot path).
  // HALLUCINATION_MODEL defaults to OpenAI's cheapest suitable chat model. The
  // feature is per-org configurable (org_hallucination_settings) and fails OPEN
  // (no-op, nothing stored) when the key is absent or the judge call fails.
  HALLUCINATION_MODEL: z.string().default("gpt-4o-mini"),
  HALLUCINATION_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),

  // Cost forecast sweep (daily, in-process node-cron). Disabled by default; enable
  // on exactly ONE instance (the dedup is not cross-instance atomic — see
  // cost-forecast.service.ts). FORECAST_SWEEP_CRON is a standard cron expression.
  FORECAST_SWEEP_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  FORECAST_SWEEP_CRON: z.string().default("0 6 * * *"), // 06:00 UTC daily
  FORECAST_LOOKBACK_DAYS: z.coerce.number().int().positive().default(30),

  // Routing metrics sweep (bi-daily, in-process node-cron). Disabled by default; enable
  // on exactly ONE instance (same constraint as FORECAST_SWEEP_ENABLED). Aggregates
  // request_logs into routing_metrics to drive live latency/reliability signals in the
  // routing engine.
  ROUTING_METRICS_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  ROUTING_METRICS_CRON: z.string().default("0 */12 * * *"), // 00:00 and 12:00 UTC
  ROUTING_METRICS_WINDOW_HOURS: z.coerce.number().int().positive().default(24),
  ROUTING_METRICS_MIN_REQUEST_COUNT: z.coerce.number().int().positive().default(100),
  ROUTING_METRICS_CACHE_TTL_MS: z.coerce.number().int().positive().default(30_000),
  // Minimum evaluated (quality-judged) samples before routing_metrics.live_quality_score
  // overrides catalog.qualityScore. Gates on evaluation_count, not request_count —
  // only a sampled fraction of requests get a quality verdict, so this is far lower.
  ROUTING_QUALITY_MIN_EVAL_COUNT: z.coerce.number().int().positive().default(20),

  // Cost anomaly sweep (daily, in-process node-cron). Evaluates the previous complete
  // UTC day's spend against a trailing calendar-day baseline and flags spikes.
  // Disabled by default; enable on exactly ONE instance (the anomaly dedup is a
  // read-modify-write, not cross-instance atomic — see cost-anomaly.service.ts).
  // ANOMALY_MIN_DAYS_WITH_DATA suppresses false positives for new/sporadic orgs.
  ANOMALY_SWEEP_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  ANOMALY_SWEEP_CRON: z.string().default("30 6 * * *"), // 06:30 UTC daily (after the forecast sweep)
  ANOMALY_LOOKBACK_DAYS: z.coerce.number().int().positive().default(30),
  ANOMALY_MIN_DAYS_WITH_DATA: z.coerce.number().int().positive().default(7),

  // Org AI Quality Score sweep (daily, in-process node-cron). Disabled by default;
  // enable on exactly ONE instance (same constraint as the other sweeps above).
  // Aggregates request_logs.response_score into org_quality_scores at the org,
  // model, provider, and feature-tag level — the dashboard's primary AI-quality KPI.
  ORG_QUALITY_SWEEP_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  ORG_QUALITY_SWEEP_CRON: z.string().default("0 5 * * *"), // 05:00 UTC daily (ahead of forecast/anomaly)
  // Minimum scored_count before a quality_score is treated as trustworthy rather
  // than shown as "not enough data". Applied at READ time (org-quality.service.ts),
  // not baked into the sweep — mirrors ROUTING_QUALITY_MIN_EVAL_COUNT's role for
  // routing_metrics.live_quality_score.
  ORG_QUALITY_MIN_SCORED_COUNT: z.coerce.number().int().positive().default(20),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables:");
  console.error(z.treeifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;
