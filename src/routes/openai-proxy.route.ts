import { Router, Request, Response, NextFunction } from "express";
import { logRequestInBackground } from "../logging/request-log";
import { getOrgLogPayloads } from "../services/org-settings.service";
import { ProviderValidationError } from "../providers/types";
import type { NormalizedUsage, OpenAIShapedRequest, ProviderId } from "../providers/types";
import { extractRoutingConfig } from "../routing/extract-routing";
import { resolveRoute } from "../routing/engine";
import { selectCostAwareModel } from "../routing/cost-aware";
import {
  extractRateLimitSnapshot,
  rateLimitLogFields,
  classifyUpstreamError,
} from "../lib/rate-limit";
import type { ErrorType } from "../lib/rate-limit";
import {
  executeWithFallback,
  extractReliabilityConfig,
  buildAttemptList,
  pickProviderOverride,
} from "../lib/fallback";
import type { AttemptCtx, AttemptFailure } from "../lib/fallback";
import {
  MAX_PAYLOAD_CAPTURE_CHARS,
  PerAttemptTimeoutError,
  resolveTotalTimeoutMs,
  resolvePerAttemptTimeoutMs,
  forwardObservabilityHeaders,
  pickMetadata,
  guardrailBlockResponse,
  blockingViolation,
  extractStreamedAssistantText,
} from "./proxy-shared";
import { calculateCostUsd } from "../lib/pricing";
import { randomUUID } from "crypto";
import { createRequestLogger } from "../lib/logger";
import { selectAdapter } from "../providers/registry";
import { getActiveGuardrails } from "../services/guardrails.service";
import {
  getActiveBudget,
  getCurrentPeriodSpend,
  resolveBudgetFallback,
  recordSpendInBackground,
  recordBudgetActionInBackground,
  currentPeriodStart,
} from "../services/budget.service";
import {
  runSafetyGuardrails,
  runUsageGuardrails,
  runOutputGuardrails,
} from "../guardrails/engine";
import type { GuardrailConfig, Violation } from "../guardrails/types";
import { logGuardrailViolationsInBackground } from "../logging/guardrail-violation-log";

const router = Router();

// Apply output guardrails to a non-streaming OpenAI chat-completion response,
// in place. Masks each choice's message content; returns blocked=true at the
// first choice a guardrail blocks. Detect/mask/block per the org's config.
async function applyChatOutputGuardrails(
  config: GuardrailConfig,
  openaiJson: Record<string, unknown>,
  usage: NormalizedUsage,
): Promise<{ blocked: boolean; violations: Violation[] }> {
  const choices = openaiJson.choices;
  if (!Array.isArray(choices)) return { blocked: false, violations: [] };

  const violations: Violation[] = [];
  for (const choice of choices) {
    if (!choice || typeof choice !== "object") continue;
    const message = (choice as { message?: { content?: unknown } }).message;
    if (!message || typeof message.content !== "string") continue;

    const result = await runOutputGuardrails(config, {
      text: message.content,
      usage,
      streaming: false,
    });
    violations.push(...result.violations);
    if (result.blocked) return { blocked: true, violations };
    if (result.text !== message.content) message.content = result.text;
  }
  return { blocked: false, violations };
}

router.post(
  "/v1/chat/completions",
  async (req: Request, res: Response, _next: NextFunction) => {
    const orgId = req.gateway!.orgId;
    const userId = req.gateway!.userId;
    const t0 = Date.now();

    // Per-request id, minted at entry and used for three correlated purposes:
    //   1. returned to the caller as x-gateway-request-id (set before any write,
    //      so it lands on streaming responses too),
    //   2. threaded into every structured log line for this request,
    //   3. stored on the request_logs row and guardrail_violations rows.
    // Grep one `req_…` to reconstruct the whole journey end to end.
    const requestId = `req_${randomUUID()}`;
    res.setHeader("x-gateway-request-id", requestId);
    // Scoped logger; gains provider/model via .child() once routing resolves them.
    let log = createRequestLogger({ org: orgId, req: requestId });
    log.info("auth", "Authenticated", { authType: req.gateway!.authType });

    const body = (req.body ?? {}) as OpenAIShapedRequest;
    // Strip the gateway-only envelopes off the body before forwarding upstream:
    // first the intelligent-routing envelope, then the fallback/retry/timeout
    // config. cleanBody is what every upstream attempt forwards; the original
    // body is what we audit.
    const { cleanBody: routingStrippedBody, routing } = extractRoutingConfig(body);
    const { cleanBody: reliabilityCleanBody, config } = extractReliabilityConfig(routingStrippedBody);
    // Mutable: input guardrails (PII mask) may replace this with a redacted body
    // before it's forwarded upstream.
    let cleanBody = reliabilityCleanBody;
    // Global ceiling (the AbortController timer below). The per-provider
    // per-attempt budget is resolved after the attempt list is built, since its
    // implicit default depends on whether a fallback chain is actually active.
    const totalTimeoutMs = resolveTotalTimeoutMs(config.timeout?.totalMs);
    // The model the caller asked for. "auto" triggers intelligent routing below,
    // which resolves it to a concrete canonicalModel + provider. For any other
    // model, routing doesn't run and behavior is unchanged.
    const requestedModel = typeof cleanBody.model === "string" ? cleanBody.model : "unknown";
    // Resolved routing decision, threaded into every terminal log row. Populated
    // only when requestedModel === "auto".
    let canonicalModel = requestedModel;
    let routingOverride: ProviderId | undefined;
    let routingGoal: string | undefined;
    let routingReason: string | undefined;
    const isStreaming = cleanBody.stream === true;
    // Caller tags for cost-attribution / tracing. Stripped from the upstream
    // body — this is gateway-level observability, not a provider param.
    const metadata = pickMetadata(cleanBody);

    log.info("request", "Request received", {
      requestedModel,
      stream: isStreaming,
      hasTools: Array.isArray((cleanBody as { tools?: unknown[] }).tools)
        ? (cleanBody as { tools?: unknown[] }).tools!.length > 0
        : false,
    });

    // Per-org opt-in: persist full request/response bodies for debugging/audit.
    // Gates both the request body we attach and whether we accumulate the
    // streamed response. Off → zero extra work or memory. We log the ORIGINAL
    // body (incl. fallback/retry) so the audit reflects what the caller sent.
    //
    // Kick the flag read off here but DON'T await it: it only needs orgId, so it
    // runs concurrently with the upstream path (provider-key fetch + the AI call,
    // both inside executeWithFallback) instead of adding a serial DB round trip
    // before them. It's resolved (awaited) only at the terminal log sites below —
    // always after the client response has been written, so it never delays a
    // response. getOrgLogPayloads never rejects (it fails closed → false).
    const logPayloadsPromise = getOrgLogPayloads(orgId);

    // Per-org guardrail config, read on every request via a 60s-cached lookup
    // (fails open → null). Kicked off concurrently with the payload-flag read;
    // awaited at the safety-enforcement point below. null → guardrails are
    // disabled for this org and the engine is bypassed entirely (zero overhead).
    const guardrailsPromise = getActiveGuardrails(orgId);

    // Per-org budget config, read on every request via the same 60s-cached
    // lookup (fails open → null). Kicked off concurrently with the guardrail and
    // payload-flag reads; awaited at the budget-enforcement point below. null →
    // budgets are disabled for this org and enforcement is bypassed entirely
    // (zero overhead, mirroring guardrails).
    const budgetPromise = getActiveBudget(orgId);

    // Single AbortController governs every upstream attempt + the stream reader.
    // Trips on either: the shared timeout deadline (covering the primary and all
    // fallback attempts), or the client disconnecting. `timedOut` is set
    // authoritatively by the timer so the catch block can distinguish timeout
    // from client-disconnect without inspecting req.destroyed (which races with
    // the close handler).
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      log.warn("upstream", "Global timeout reached — aborting request", {
        totalTimeoutMs,
      });
      controller.abort();
    }, totalTimeoutMs);
    const onClientClose = () => controller.abort();
    req.on("close", onClientClose);

    // Mutated by the orchestrator to reflect the attempt that ran last, so the
    // catch block and terminal log row carry the right provider/model/latency
    // even when an error is thrown. latency_ms is measured from each attempt's
    // upstreamStartMs (AI/upstream time only, excluding gateway setup); it stays
    // null on a pre-upstream failure (unknown model, missing key) → latency 0.
    const ctx: AttemptCtx = {
      resolvedProvider: "openai",
      resolvedModel: requestedModel,
      upstreamStartMs: null,
      alreadyLoggedTerminalFailure: false,
      retryEvents: [],
    };
    const upstreamLatencyMs = () =>
      ctx.upstreamStartMs === null ? 0 : Date.now() - ctx.upstreamStartMs;

    try {
      // ── PHASE 1: SAFETY GUARDRAILS (before Intelligent Routing) ──
      // Provider/model aren't resolved yet, so these checks (PII, prompt
      // injection, keyword blocking, max input tokens) don't need them. A block
      // here rejects the request before any provider cost is incurred. When
      // guardrails are disabled (null) the engine is skipped entirely.
      const guardrails = await guardrailsPromise;
      // Whether any OUTPUT-phase guardrail is active (PII only in V1). Gates the
      // streamed-text accumulation below so we don't buffer the response unless
      // an output guardrail needs it.
      const outputGuardrailsActive = !!(
        guardrails &&
        guardrails.pii &&
        guardrails.pii.action !== "disabled"
      );
      if (guardrails) {
        const safety = await runSafetyGuardrails(guardrails, {
          body: cleanBody,
          content: cleanBody.messages,
        });
        log.info("guardrail", "Safety guardrails evaluated", {
          phase: "safety",
          violations: safety.violations.length,
          blocked: safety.blocked,
        });
        if (safety.violations.length > 0) {
          logGuardrailViolationsInBackground({
            orgId,
            requestId,
            model: requestedModel,
            provider: null,
            violations: safety.violations,
          });
        }
        if (safety.blocked) {
          const v = blockingViolation(safety.violations)!;
          const { status, body: errBody } = guardrailBlockResponse(v);
          log.warn("guardrail", "Blocked by safety guardrail", {
            phase: "safety",
            type: v.guardrailType,
            action: "block",
            http: status,
          });
          res.status(status).json(errBody);
          log.error("request", "Request failed", {
            status: "error",
            http: status,
            errorType: "guardrail_blocked",
            totalMs: Date.now() - t0,
          });
          return;
        }
        // Adopt the (possibly PII-masked) messages for routing + upstream.
        if (safety.content !== cleanBody.messages) {
          log.info("guardrail", "Input masked by safety guardrail", {
            phase: "safety",
            action: "mask",
          });
          cleanBody = { ...cleanBody, messages: safety.content };
        }
      }

      // ── BUDGET CHECK (before Intelligent Routing) ──
      // Enforce the org's monthly budget on the org's CURRENT RECORDED spend,
      // before any provider cost is incurred. Enforcement is based on spend
      // recorded by prior requests — the request that tips the org over budget is
      // allowed (its cost is unknown until the provider responds); subsequent
      // requests see the updated spend and are blocked/rerouted per policy. When
      // budgets are disabled (null) this is skipped entirely (zero overhead).
      const budgetConfig = await budgetPromise;
      // Budget metadata threaded into the terminal log rows below.
      let budgetAction = "none";
      let budgetLimitUsd: number | null = null;
      let budgetUsagePercent: number | null = null;
      const budgetPolicy = budgetConfig?.enforcementPolicy;
      // Set when the fallback_model policy reroutes this request; pins the model
      // below and short-circuits intelligent routing.
      let budgetFallback: { provider: ProviderId; model: string } | null = null;

      if (budgetConfig) {
        const { spendUsd } = await getCurrentPeriodSpend(orgId);
        budgetLimitUsd = budgetConfig.monthlyLimitUsd;
        budgetUsagePercent =
          budgetConfig.monthlyLimitUsd > 0
            ? Math.round((spendUsd / budgetConfig.monthlyLimitUsd) * 10000) / 100
            : null;

        // Decide over-budget LIVE against the current configured limit, not the
        // stored budget_periods.over_budget flag. That flag is only recomputed by
        // the spend RPC on a *successful* request, so under hard_stop it would
        // latch true forever once tripped — every later request blocks before
        // reaching a provider, so no success ever recomputes it, and raising the
        // limit to recover wouldn't take effect until month rollover. Comparing
        // the live spend to the live limit self-heals the moment the limit moves.
        const overBudget =
          budgetConfig.monthlyLimitUsd > 0 && spendUsd >= budgetConfig.monthlyLimitUsd;

        log.info("budget", "Budget evaluated", {
          spend: spendUsd,
          limit: budgetConfig.monthlyLimitUsd,
          pct: budgetUsagePercent,
          overBudget,
          policy: budgetConfig.enforcementPolicy,
        });

        if (overBudget) {
          switch (budgetConfig.enforcementPolicy) {
            case "hard_stop": {
              budgetAction = "request_blocked";
              log.warn("budget", "Over budget — request blocked", {
                action: "hard_stop",
                spend: spendUsd,
                limit: budgetConfig.monthlyLimitUsd,
                pct: budgetUsagePercent,
              });
              recordBudgetActionInBackground({
                orgId,
                periodStart: currentPeriodStart(),
                action: "request_blocked",
                detail: `Spend $${spendUsd.toFixed(2)} of $${budgetConfig.monthlyLimitUsd.toFixed(2)}`,
              });
              res.status(403).json({
                error: {
                  message: "Organization monthly budget exceeded.",
                  type: "budget_exceeded",
                  code: "budget_exceeded",
                },
              });
              const logPayloads = await logPayloadsPromise;
              log.error("request", "Request failed", {
                status: "error",
                http: 403,
                errorType: "budget_exceeded",
                totalMs: Date.now() - t0,
              });
              logRequestInBackground({
                orgId,
                userId,
                requestId,
                provider: ctx.resolvedProvider,
                model: requestedModel,
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
                metadata,
                startedAtMs: t0,
                latencyMs: 0,
                status: "error",
                errorMessage: "budget_exceeded",
                errorType: "invalid_request",
                requestedModel,
                budgetLimitUsd,
                budgetUsagePercent,
                budgetPolicy,
                budgetAction,
                requestBody: logPayloads ? body : undefined,
                responseBody: logPayloads ? { error: "budget_exceeded" } : undefined,
              });
              return;
            }
            case "fallback_model": {
              const fb = await resolveBudgetFallback(orgId, budgetConfig);
              if (fb) {
                budgetFallback = fb;
                budgetAction = "fallback_applied";
                log.warn("budget", "Over budget — model fallback applied", {
                  action: "fallback_model",
                  to: `${fb.provider}/${fb.model}`,
                  spend: spendUsd,
                  limit: budgetConfig.monthlyLimitUsd,
                });
                recordBudgetActionInBackground({
                  orgId,
                  periodStart: currentPeriodStart(),
                  action: "fallback_applied",
                  detail: `Routed to ${fb.provider}/${fb.model} (spend $${spendUsd.toFixed(2)} of $${budgetConfig.monthlyLimitUsd.toFixed(2)})`,
                });
              }
              // No valid fallback available → allow through (notify-only behavior).
              break;
            }
            case "notify_only":
            default:
              // Allowed; threshold alerts are fired by the spend updater.
              log.info("budget", "Over budget — allowed (notify_only)", {
                action: "notify_only",
                spend: spendUsd,
                limit: budgetConfig.monthlyLimitUsd,
                pct: budgetUsagePercent,
              });
              break;
          }
        }
      }

      // Budget fallback (fallback_model policy, over budget) pins a configured
      // cheaper model and wins over intelligent routing / the requested model.
      if (budgetFallback) {
        canonicalModel = budgetFallback.model;
        routingOverride = budgetFallback.provider;
        routingGoal = "budget_fallback";
        routingReason = `budget fallback → ${budgetFallback.provider}/${budgetFallback.model}`;
        ctx.resolvedProvider = budgetFallback.provider;
        ctx.resolvedModel = budgetFallback.model;
        log.info("routing", "Routing skipped — budget fallback pinned model", {
          skipped: "budget_fallback",
          provider: budgetFallback.provider,
          model: budgetFallback.model,
        });
      }

      // Intelligent routing: resolve `model: "auto"` to a concrete provider +
      // model before the attempt/fallback machinery runs. resolveRoute reads the
      // model catalog, org routing rules, and the request routing goal; its
      // dependencies fail open (empty rules/providers) so it doesn't throw on a
      // transient DB blip. The rest of the pipeline is unchanged — it just sees a
      // concrete model + provider override. Skipped when a budget fallback already
      // pinned the model above.
      if (!budgetFallback && requestedModel === "auto") {
        const decision = await resolveRoute({
          orgId,
          routing,
          messages: cleanBody.messages,
          log,
        });
        canonicalModel = decision.model;
        routingOverride = decision.provider;
        routingGoal = decision.goal;
        routingReason = decision.reason;
        ctx.resolvedProvider = decision.provider;
        ctx.resolvedModel = decision.model;
        log.info("routing", "Selected route", {
          provider: decision.provider,
          model: decision.model,
          goal: decision.goal,
          reason: decision.reason,
        });

        // ── COST-AWARE ROUTING (after routing, before attempt building) ──
        // Opt-in per org. When the routed model would exceed the cost limit, try
        // cheaper candidate models and re-pin the cheapest that fits — instead of
        // letting the usage guardrail block outright. If none qualifies the
        // selection is unchanged and that guardrail blocks exactly as before.
        // Skipped entirely when disabled → zero overhead.
        const costGuard = guardrails?.max_cost_per_request;
        if (costGuard?.cost_aware_routing) {
          const sel = selectAdapter(canonicalModel, routingOverride);
          if (sel) {
            const ca = await selectCostAwareModel({
              orgId,
              selected: { provider: sel.adapter.id, model: canonicalModel },
              body: cleanBody,
              content: cleanBody.messages,
              limitUsd: costGuard.limit_usd,
              candidates: costGuard.candidates,
              log,
            });
            if (ca.changed) {
              log.info("cost-routing", "Swapped model for cost", {
                changed: true,
                from: `${sel.adapter.id}/${canonicalModel}`,
                to: `${ca.provider}/${ca.model}`,
                limitUsd: costGuard.limit_usd,
                reason: ca.reason,
              });
              canonicalModel = ca.model;
              routingOverride = ca.provider;
              ctx.resolvedProvider = ca.provider;
              ctx.resolvedModel = ca.model;
              // Keep the original goal; record the swap in the reason.
              routingReason = `${routingReason} | ${ca.reason}`;
            } else {
              log.info("cost-routing", "Model fits cost limit — no swap", {
                model: canonicalModel,
                limitUsd: costGuard.limit_usd,
              });
            }
          }
        }
      }

      // Routing decision surfaced back to the caller in the response (top-level
      // `routing` for non-streaming; inside the `gateway_metadata` SSE event for
      // streaming). Populated only for `model: "auto"`; a concrete model leaves
      // this undefined so its response is byte-for-byte unchanged. This mirrors
      // the routing columns logged to request_logs, without an extra round-trip.
      const routingInfo =
        requestedModel === "auto"
          ? {
              requested_model: requestedModel,
              resolved_provider: ctx.resolvedProvider,
              resolved_model: ctx.resolvedModel,
              goal: routingGoal,
              reason: routingReason,
            }
          : undefined;

      // A routing decision pins the provider; otherwise honor a single-key
      // provider_options envelope as today.
      const override = routingOverride ?? pickProviderOverride(cleanBody);
      const attempts = buildAttemptList(canonicalModel, override, config);
      // Per-provider budget, clamped to <= totalTimeoutMs. Tightened to the
      // sub-total default only when a fallback chain is active (>1 attempt); a
      // lone attempt keeps the full whole-request ceiling so slow non-streaming
      // reasoning models aren't cut off early. See resolvePerAttemptTimeoutMs.
      const perAttemptTimeoutMs = resolvePerAttemptTimeoutMs(
        config.timeout?.perAttemptMs,
        totalTimeoutMs,
        attempts.length > 1,
      );

      // From here on every log line carries the resolved provider/model. The
      // orchestrator (upstream/retry/fallback steps) receives this same logger.
      log = log.child({ provider: ctx.resolvedProvider, model: ctx.resolvedModel });

      // Logs an intermediate (skipped / failed-over) attempt as its own
      // request_logs row (status="error", zero tokens). Fire-and-forget: a failed
      // attempt must NOT block failover to the next provider on a DB write, so the
      // orchestrator calls this and moves on without awaiting. The terminal
      // attempt is logged by the route's own success/error paths below.
      //
      // Note: the request body is deliberately NOT attached here. It's identical
      // for every attempt (the same original `body`), so storing it on each
      // failover row would duplicate a potentially large payload (up to the 25mb
      // express.json limit) across the whole chain. The terminal row captures it
      // once; the per-attempt response error is what's useful to keep here.
      const logIntermediate = (f: AttemptFailure): void => {
        void logPayloadsPromise
          .then((logPayloads) =>
            logRequestInBackground({
              orgId,
              userId,
              requestId,
              provider: f.provider,
              model: f.model,
              inputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              providerRequestId: f.providerRequestId,
              metadata,
              startedAtMs: t0,
              latencyMs: f.latencyMs,
              status: "error",
              errorMessage: f.errorMessage,
              providerStatusCode: f.providerStatusCode,
              errorType: f.errorType,
              rateLimit: f.rateLimit,
              retryCount: f.retryEvents?.length ?? 0,
              retryEvents: f.retryEvents?.length ? f.retryEvents : undefined,
              requestedModel,
              routingGoal,
              routingReason,
              responseBody: logPayloads ? { error: f.responseError ?? f.errorMessage } : undefined,
            }),
          )
          .catch((err) =>
            log.error("log", "Unexpected error in background logIntermediate", {
              error: err instanceof Error ? err.message : String(err),
            }),
          );
      };

      // ── PHASE 2: USAGE GUARDRAILS (after Intelligent Routing) ──
      // Runs once the concrete provider/model are known so the cost estimate
      // uses the actually-selected model's pricing. Resolve the primary attempt's
      // adapter for that purpose; if it can't resolve, skip — executeWithFallback
      // will surface the normal preflight error.
      if (guardrails) {
        const primary = attempts[0];
        const selection = selectAdapter(primary.model, primary.provider);
        if (selection) {
          const usageResult = await runUsageGuardrails(guardrails, {
            body: cleanBody,
            content: cleanBody.messages,
            model: selection.providerModel,
            provider: selection.adapter.id,
          });
          log.info("guardrail", "Usage guardrails evaluated", {
            phase: "usage",
            violations: usageResult.violations.length,
            blocked: usageResult.blocked,
          });
          if (usageResult.violations.length > 0) {
            logGuardrailViolationsInBackground({
              orgId,
              requestId,
              model: selection.providerModel,
              provider: selection.adapter.id,
              violations: usageResult.violations,
            });
          }
          if (usageResult.blocked) {
            const v = blockingViolation(usageResult.violations)!;
            const { status, body: errBody } = guardrailBlockResponse(v);
            log.warn("guardrail", "Blocked by usage guardrail", {
              phase: "usage",
              type: v.guardrailType,
              action: "block",
              http: status,
            });
            res.status(status).json(errBody);
            log.error("request", "Request failed", {
              status: "error",
              http: status,
              errorType: "guardrail_blocked",
              totalMs: Date.now() - t0,
            });
            return;
          }
        }
      }

      const result = await executeWithFallback({
        attempts,
        cleanBody,
        maxAttempts: config.retry?.maxAttempts,
        perAttemptTimeoutMs,
        controller,
        req,
        orgId,
        ctx,
        logIntermediate,
        log,
      });

      // Pre-upstream failure on the primary (unknown model / missing key): the
      // orchestrator never reached a provider. Mirror the prior 400 + log.
      if (result.kind === "preflight") {
        log.error("provider", "Preflight failed", {
          reason: result.code,
          provider: result.provider,
          model: result.model,
          http: result.status,
        });
        res.status(result.status).json({
          error: {
            message: result.message,
            type:
              result.code === "missing_provider_key"
                ? "configuration_error"
                : "invalid_request_error",
            code: result.code,
          },
        });
        // Response already sent; resolve the payload flag only now (for logging).
        const logPayloads = await logPayloadsPromise;
        log.error("request", "Request failed", {
          status: "error",
          http: result.status,
          errorType: "preflight",
          totalMs: Date.now() - t0,
        });
        logRequestInBackground({
          orgId,
          userId,
          requestId,
          provider: result.provider,
          model: result.model,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          metadata,
          startedAtMs: t0,
          latencyMs: upstreamLatencyMs(),
          status: "error",
          errorMessage: `${result.code}: ${result.message}`,
          errorType:
            result.code === "missing_provider_key" ? "configuration" : "invalid_request",
          requestedModel,
          routingGoal,
          routingReason,
          requestBody: logPayloads ? body : undefined,
          responseBody: logPayloads ? { error: result.message } : undefined,
        });
        return;
      }

      // Terminal attempt (first success, or the last failure to forward).
      const { adapter, providerModel, upstream } = result;
      // We have an upstream HTTP response, so the AI call completed — the flag
      // read (kicked off before executeWithFallback) is already resolved here;
      // this await is free. Covers every terminal path below (upstream-error,
      // streaming, non-streaming).
      const logPayloads = await logPayloadsPromise;
      const requestBody = logPayloads ? body : undefined;

      // Forward observability + rate-limit headers from upstream to client
      // before res.status (which doesn't flush, but kept consistent for
      // readability). Capture the request id for logging in both branches.
      const providerRequestId = forwardObservabilityHeaders(upstream, res);
      // Normalized rate-limit header snapshot for this terminal response. The
      // headers arrive with the response head (before any streamed body), so
      // this is captured correctly for streaming and non-streaming alike.
      // Provider remains the source of truth — this is observation only.
      const rateLimit = extractRateLimitSnapshot(upstream, adapter.id);
      const providerStatusCode = upstream.status;
      res.status(upstream.status);
      const upstreamContentType = upstream.headers.get("content-type");

      // Error path — log and forward. For streaming clients, wrap the error
      // as a synthetic SSE event so their SSE parser doesn't choke on JSON.
      if (!upstream.ok) {
        const errorText = await upstream.text();
        log.warn("upstream", "Upstream returned error", {
          status: upstream.status,
          provider: adapter.id,
          model: providerModel,
          latencyMs: upstreamLatencyMs(),
        });
        // Surface rate-limit intelligence into the trace when the provider
        // throttled us (429) or reported a retry-after window, so the limit /
        // remaining / wait can be reconstructed from logs alone.
        if (upstream.status === 429 || rateLimit?.retryAfterSeconds !== undefined) {
          log.warn("rate-limit", "Provider rate-limited", {
            provider: adapter.id,
            model: providerModel,
            classification: classifyUpstreamError(upstream.status, errorText),
            ...rateLimitLogFields(rateLimit),
          });
        }
        if (isStreaming) {
          res.setHeader("Content-Type", "text/event-stream");
          res.setHeader("Cache-Control", "no-cache");
          res.setHeader("Connection", "keep-alive");
          const payload = errorText.length > 0 ? errorText : `{"status":${upstream.status}}`;
          res.write(`event: error\ndata: ${payload.replace(/\n/g, "\\n")}\n\n`);
          res.write(`data: [DONE]\n\n`);
          res.end();
        } else {
          if (upstreamContentType) res.setHeader("Content-Type", upstreamContentType);
          res.send(errorText);
        }
        log.error("request", "Request failed", {
          status: "error",
          http: upstream.status,
          errorType: "upstream_error",
          totalMs: Date.now() - t0,
        });
        logRequestInBackground({
          orgId,
          userId,
          requestId,
          provider: adapter.id,
          model: providerModel,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          providerRequestId,
          metadata,
          startedAtMs: t0,
          latencyMs: upstreamLatencyMs(),
          status: "error",
          errorMessage: `${adapter.id} ${upstream.status}: ${errorText.slice(0, 500)}`,
          // When this terminal response was re-surfaced from the fallback chain
          // (every later target skipped), it was already written as an
          // intermediate failover row with these same dimensions — omit them
          // here so the failure is counted once, not twice, by the dashboards.
          providerStatusCode: ctx.alreadyLoggedTerminalFailure ? undefined : providerStatusCode,
          errorType: ctx.alreadyLoggedTerminalFailure
            ? undefined
            : classifyUpstreamError(upstream.status, errorText),
          rateLimit: ctx.alreadyLoggedTerminalFailure ? undefined : rateLimit,
          retryCount: ctx.retryEvents.length,
          retryEvents: ctx.retryEvents.length > 0 ? ctx.retryEvents : undefined,
          requestedModel,
          routingGoal,
          routingReason,
          requestBody,
          responseBody: logPayloads ? { error: errorText } : undefined,
        });
        return;
      }

      // Success — content-type depends on streaming mode.
      // Passthrough adapters: forward upstream's Content-Type (already SSE/JSON).
      // Translate adapters streaming: force text/event-stream since the route
      // is the one emitting OpenAI-shaped SSE chunks.
      if (isStreaming && adapter.streamHandling.mode === "translate") {
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
      } else if (upstreamContentType) {
        res.setHeader("Content-Type", upstreamContentType);
      }

      // Streaming path.
      if (isStreaming && upstream.body) {
        log.info("stream", "Stream started", { mode: adapter.streamHandling.mode });
        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        // Client-facing response stream, accumulated when payload logging is on
        // OR an output guardrail needs to inspect the response (detect-only on
        // streams). Stored as the raw assembled SSE text (faithful & replayable),
        // capped at MAX_PAYLOAD_CAPTURE_CHARS so a long stream can't grow memory
        // or the stored jsonb row without bound. Past the cap we stop
        // accumulating and flag the payload `truncated`.
        const shouldCapture = logPayloads || outputGuardrailsActive;
        const responseParts: string[] = [];
        let responseChars = 0;
        let responseTruncated = false;
        const capturePayload = (text: string) => {
          if (responseTruncated) return;
          if (responseChars + text.length > MAX_PAYLOAD_CAPTURE_CHARS) {
            responseTruncated = true;
            return;
          }
          responseParts.push(text);
          responseChars += text.length;
        };
        let lastUsage: NormalizedUsage | null = null;
        // Set on the success path (translate: when [DONE] is emitted; passthrough:
        // in the finally block) to the same value injected into gateway_metadata.
        // Passed to logRequestInBackground so the DB row stores exactly what the
        // caller received instead of recalculating independently.
        let lastCostUsd: number | null | undefined;
        let clientGone = false;
        // Set when the translator surfaces a structured upstream error event.
        // The translator has already emitted the synthetic SSE error chunks;
        // we only need this to flag the log row as status="error".
        let streamError: { message: string; type: string } | null = null;
        const handling = adapter.streamHandling;
        // Translate adapters carry per-request state (block index → tool index,
        // accumulated usage). Build a fresh translator per request.
        const translator =
          handling.mode === "translate" ? handling.createTranslator() : null;

        try {
          while (true) {
            if (controller.signal.aborted) {
              clientGone = true;
              await reader.cancel().catch(() => {});
              break;
            }
            const { done, value } = await reader.read();
            if (done) break;

            // Passthrough mode: write raw bytes immediately to preserve latency.
            // Translate mode: defer writing until the adapter has produced chunks.
            if (handling.mode === "passthrough") {
              if (!res.write(value)) {
                clientGone = true;
                controller.abort();
                await reader.cancel().catch(() => {});
                break;
              }
            }

            // Single decode of this chunk — reused for parsing and for payload
            // capture. (Decoding twice on a streaming TextDecoder corrupts its
            // multi-byte state.) In passthrough mode this decoded text is also
            // exactly what was written raw to the client above.
            const decoded = decoder.decode(value, { stream: true });
            buffer += decoded;
            if (shouldCapture && handling.mode === "passthrough") capturePayload(decoded);
            // SSE events are delimited by a blank line. Within an event, multiple
            // data: lines are concatenated with "\n" per the SSE spec.
            let sep: number;
            while ((sep = buffer.indexOf("\n\n")) !== -1) {
              const event = buffer.slice(0, sep);
              buffer = buffer.slice(sep + 2);
              const dataLines: string[] = [];
              for (const rawLine of event.split("\n")) {
                const line = rawLine.replace(/\r$/, "");
                if (line.startsWith("data:")) {
                  // Spec: a single leading space after "data:" is stripped.
                  dataLines.push(line.slice(5).replace(/^ /, ""));
                }
              }
              if (dataLines.length === 0) continue;
              const data = dataLines.join("\n");

              if (handling.mode === "passthrough") {
                const usage = handling.observe(data);
                if (usage) lastUsage = usage;
              } else {
                const { chunks, usage, error } = translator!.translate(data);
                for (const chunk of chunks) {
                  // Inject gateway_metadata cost event immediately before [DONE]
                  // so clients receive cost without an extra round-trip.
                  if (chunk === `data: [DONE]\n\n`) {
                    const metaCost = usage
                      ? await calculateCostUsd({
                          provider: adapter.id,
                          model: providerModel,
                          inputTokens: usage.inputTokens,
                          outputTokens: usage.outputTokens,
                          cachedInputTokens: usage.cachedInputTokens,
                          cacheCreation5mInputTokens: usage.cacheCreation5mInputTokens,
                          cacheCreation1hInputTokens: usage.cacheCreation1hInputTokens,
                        })
                      : null;
                    lastCostUsd = metaCost;
                    const metaChunk = `event: gateway_metadata\ndata: ${JSON.stringify({
                      cost_usd: metaCost,
                      usage: {
                        prompt_tokens: usage?.inputTokens ?? 0,
                        completion_tokens: usage?.outputTokens ?? 0,
                        total_tokens: usage?.totalTokens ?? 0,
                        cached_tokens: usage?.cachedInputTokens ?? 0,
                      },
                      ...(routingInfo && { routing: routingInfo }),
                    })}\n\n`;
                    if (logPayloads) capturePayload(metaChunk);
                    res.write(metaChunk);
                  }
                  if (shouldCapture) capturePayload(chunk);
                  if (!res.write(chunk)) {
                    clientGone = true;
                    controller.abort();
                    await reader.cancel().catch(() => {});
                    break;
                  }
                }
                if (usage) lastUsage = usage;
                // First error wins; subsequent events are upstream's choice
                // to keep emitting and we let them through (translator has
                // already emitted [DONE] so the client knows the stream ended).
                if (error && !streamError) streamError = error;
                if (clientGone) break;
              }
            }
          }
        } finally {
          // Passthrough: inject gateway_metadata after the final [DONE] event.
          // Raw bytes are forwarded before event parsing, so we can't intercept
          // [DONE] mid-stream without buffering. Writing after [DONE] is visible
          // to custom clients that continue reading past the sentinel; standard
          // OpenAI SDKs (which stop at [DONE]) will ignore it.
          // Translate mode already injects this before [DONE] in the loop above.
          if (
            !clientGone &&
            !streamError &&
            lastUsage &&
            handling.mode === "passthrough" &&
            !res.writableEnded
          ) {
            const metaCost = await calculateCostUsd({
              provider: adapter.id,
              model: providerModel,
              inputTokens: lastUsage.inputTokens,
              outputTokens: lastUsage.outputTokens,
              cachedInputTokens: lastUsage.cachedInputTokens,
            });
            lastCostUsd = metaCost;
            const passMetaChunk = `event: gateway_metadata\ndata: ${JSON.stringify({
              cost_usd: metaCost,
              usage: {
                prompt_tokens: lastUsage.inputTokens,
                completion_tokens: lastUsage.outputTokens,
                total_tokens: lastUsage.totalTokens,
                cached_tokens: lastUsage.cachedInputTokens ?? 0,
              },
              ...(routingInfo && { routing: routingInfo }),
            })}\n\n`;
            if (logPayloads) capturePayload(passMetaChunk);
            res.write(passMetaChunk);
          }
          if (!res.writableEnded) res.end();
        }

        // ── PHASE 3: OUTPUT GUARDRAILS (streaming, detect-only) ──
        // Bytes are already on the wire, so we can only observe + log, never
        // mask/block. Reconstruct the assistant text from the assembled SSE and
        // run output guardrails in detect mode (the plugin forces detect on
        // streams regardless of the configured action).
        if (guardrails && outputGuardrailsActive && !clientGone) {
          const streamedText = extractStreamedAssistantText(responseParts.join(""));
          if (streamedText.length > 0) {
            const out = await runOutputGuardrails(guardrails, {
              text: streamedText,
              usage: lastUsage,
              streaming: true,
            });
            log.info("guardrail", "Output guardrails evaluated (stream, detect-only)", {
              phase: "output",
              violations: out.violations.length,
            });
            if (out.violations.length > 0) {
              logGuardrailViolationsInBackground({
                orgId,
                requestId,
                model: providerModel,
                provider: adapter.id,
                violations: out.violations,
              });
            }
          }
        }

        if (responseTruncated) {
          log.warn("stream", "Response payload truncated at capture cap", {
            truncated: true,
          });
        }
        if (clientGone) {
          log.warn("stream", "Client disconnected mid-stream", {
            reason: "client_disconnect",
          });
          log.error("request", "Request failed", {
            status: "error",
            http: 499,
            errorType: "client_disconnect",
            totalMs: Date.now() - t0,
          });
        } else if (streamError) {
          log.error("stream", "Upstream error mid-stream", {
            reason: "upstream_error",
            type: streamError.type,
          });
          log.error("request", "Request failed", {
            status: "error",
            errorType: "upstream_error",
            totalMs: Date.now() - t0,
          });
        } else {
          log.info("cost", "Calculated cost", {
            costUsd: lastCostUsd ?? null,
            in: lastUsage?.inputTokens ?? 0,
            out: lastUsage?.outputTokens ?? 0,
            cached: lastUsage?.cachedInputTokens ?? 0,
            reasoning: lastUsage?.reasoningTokens ?? 0,
          });
          log.info("request", "Request completed", {
            status: "ok",
            http: providerStatusCode,
            stream: true,
            totalMs: Date.now() - t0,
          });
        }

        logRequestInBackground({
          orgId,
          userId,
          requestId,
          provider: adapter.id,
          model: providerModel,
          inputTokens: lastUsage?.inputTokens ?? 0,
          outputTokens: lastUsage?.outputTokens ?? 0,
          totalTokens: lastUsage?.totalTokens ?? 0,
          cachedInputTokens: lastUsage?.cachedInputTokens ?? 0,
          reasoningTokens: lastUsage?.reasoningTokens ?? 0,
          cacheCreation5mInputTokens: lastUsage?.cacheCreation5mInputTokens ?? 0,
          cacheCreation1hInputTokens: lastUsage?.cacheCreation1hInputTokens ?? 0,
          providerRequestId,
          metadata,
          startedAtMs: t0,
          latencyMs: upstreamLatencyMs(),
          status: clientGone || streamError ? "error" : "ok",
          errorMessage: clientGone
            ? "client_disconnected"
            : streamError
            ? `${streamError.type}: ${streamError.message}`
            : undefined,
          // Pass the pre-computed cost so the DB row stores exactly what the
          // caller received. Undefined on error paths → logRequest recalculates.
          costUsd: !clientGone && !streamError ? lastCostUsd : undefined,
          providerStatusCode,
          errorType: clientGone
            ? "client_disconnect"
            : streamError
            ? "upstream_error"
            : undefined,
          rateLimit,
          retryCount: ctx.retryEvents.length,
          retryEvents: ctx.retryEvents.length > 0 ? ctx.retryEvents : undefined,
          requestedModel,
          routingGoal,
          routingReason,
          budgetLimitUsd,
          budgetUsagePercent,
          budgetPolicy,
          budgetAction,
          requestBody,
          responseBody: logPayloads
            ? {
                stream: true,
                body: responseParts.join(""),
                ...(responseTruncated ? { truncated: true } : {}),
              }
            : undefined,
        });
        // Record spend against the org budget (background, atomic) on success
        // only — the same cost the caller received via gateway_metadata. Drives
        // the next request's budget check and any threshold alerts.
        if (budgetConfig && !clientGone && !streamError && lastCostUsd != null) {
          recordSpendInBackground({ orgId, costUsd: lastCostUsd, config: budgetConfig });
        }
        return;
      }

      // Non-streaming path — adapter reshapes response into OpenAI form and surfaces usage.
      const providerJson = (await upstream.json()) as Record<string, unknown>;
      const { openaiJson, usage } = adapter.parseResponse(providerJson);

      // Augment the usage object with gateway-computed cost before sending.
      const costUsd = await calculateCostUsd({
        provider: adapter.id,
        model: providerModel,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedInputTokens: usage.cachedInputTokens,
        cacheCreation5mInputTokens: usage.cacheCreation5mInputTokens,
        cacheCreation1hInputTokens: usage.cacheCreation1hInputTokens,
      });
      if (openaiJson.usage && typeof openaiJson.usage === "object") {
        (openaiJson.usage as Record<string, unknown>).cost_usd = costUsd;
      }
      log.info("cost", "Calculated cost", {
        costUsd: costUsd ?? null,
        in: usage.inputTokens,
        out: usage.outputTokens,
        cached: usage.cachedInputTokens ?? 0,
        reasoning: usage.reasoningTokens ?? 0,
      });

      // ── PHASE 3: OUTPUT GUARDRAILS (non-streaming) ──
      // Full response in hand and not yet sent, so mask/block are both valid.
      // The provider call already happened (and is billed), so the request_logs
      // row below still records status "ok" + cost even when the body is blocked.
      let outputBlocked: Violation | null = null;
      if (guardrails) {
        const out = await applyChatOutputGuardrails(guardrails, openaiJson, usage);
        log.info("guardrail", "Output guardrails evaluated", {
          phase: "output",
          violations: out.violations.length,
          blocked: out.blocked,
        });
        if (out.violations.length > 0) {
          logGuardrailViolationsInBackground({
            orgId,
            requestId,
            model: providerModel,
            provider: adapter.id,
            violations: out.violations,
          });
        }
        if (out.blocked) outputBlocked = blockingViolation(out.violations)!;
      }

      // Surface the routing decision (auto only) as a top-level field, mirroring
      // the gateway_metadata routing block on the streaming path.
      if (routingInfo) (openaiJson as Record<string, unknown>).routing = routingInfo;

      if (outputBlocked) {
        log.warn("guardrail", "Response blocked by output guardrail", {
          phase: "output",
          type: outputBlocked.guardrailType,
          action: "block",
          http: 403,
        });
        res.status(403).json({
          error: {
            message: `Response blocked by organization guardrail: ${outputBlocked.guardrailType}`,
            type: "guardrail_blocked",
            code: outputBlocked.guardrailType,
          },
        });
      } else {
        res.json(openaiJson);
      }

      log.info("request", "Request completed", {
        status: "ok",
        http: outputBlocked ? 403 : providerStatusCode,
        stream: false,
        totalMs: Date.now() - t0,
      });
      logRequestInBackground({
        orgId,
        userId,
        requestId,
        provider: adapter.id,
        model: providerModel,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        cachedInputTokens: usage.cachedInputTokens ?? 0,
        reasoningTokens: usage.reasoningTokens ?? 0,
        cacheCreation5mInputTokens: usage.cacheCreation5mInputTokens ?? 0,
        cacheCreation1hInputTokens: usage.cacheCreation1hInputTokens ?? 0,
        providerRequestId,
        metadata,
        startedAtMs: t0,
        latencyMs: upstreamLatencyMs(),
        status: "ok",
        costUsd,
        providerStatusCode,
        rateLimit,
        retryCount: ctx.retryEvents.length,
        retryEvents: ctx.retryEvents.length > 0 ? ctx.retryEvents : undefined,
        requestedModel,
        routingGoal,
        routingReason,
        budgetLimitUsd,
        budgetUsagePercent,
        budgetPolicy,
        budgetAction,
        requestBody,
        responseBody: logPayloads
          ? outputBlocked
            ? { blocked: `guardrail:${outputBlocked.guardrailType}` }
            : openaiJson
          : undefined,
      });
      // Record spend against the org budget (background, atomic) on success —
      // the same cost the caller received. Drives the next request's budget
      // check and any threshold alerts.
      if (budgetConfig && costUsd != null) {
        recordSpendInBackground({ orgId, costUsd, config: budgetConfig });
      }
    } catch (err) {
      const aborted = controller.signal.aborted;
      // Validation errors thrown by an adapter are 4xx client errors, not
      // upstream failures — surface them as such with the adapter's message.
      const validationErr =
        err instanceof ProviderValidationError ? err : null;
      // A per-attempt timeout that exhausted the fallback chain. Distinct from
      // the global timeout (which aborts `controller` → `timedOut`); here the
      // global controller is NOT aborted, so it's checked explicitly → 504.
      const perAttemptTimeout =
        err instanceof PerAttemptTimeoutError ? err : null;
      const message = timedOut
        ? `Upstream timeout after ${totalTimeoutMs}ms`
        : perAttemptTimeout
        ? perAttemptTimeout.message
        : aborted
        ? "client_disconnected"
        : err instanceof Error
        ? err.message
        : String(err);

      if (!res.headersSent) {
        const status = validationErr
          ? 400
          : timedOut
          ? 504
          : perAttemptTimeout
          ? 504
          : aborted
          ? 499
          : 502;
        res.status(status).json({
          error: {
            message: validationErr
              ? message
              : timedOut
              ? message
              : perAttemptTimeout
              ? message
              : aborted
              ? "Client closed request."
              : `Upstream request failed: ${message}`,
            type: validationErr ? "invalid_request_error" : "gateway_error",
            ...(validationErr ? { code: validationErr.code } : {}),
          },
        });
      } else if (!res.writableEnded) {
        res.end();
      }
      // Normalized classification for this gateway-level failure (no upstream
      // HTTP response reached us here, so provider_status_code stays null).
      // Re-thrown from an exhausted fallback chain (timeout/network)? The failing
      // attempt was already logged as an intermediate row with its error_type, so
      // leave it off here to avoid double-counting in the error_type dashboard.
      const errorType: ErrorType | undefined = ctx.alreadyLoggedTerminalFailure
        ? undefined
        : validationErr
        ? "invalid_request"
        : timedOut || perAttemptTimeout
        ? "timeout"
        : aborted
        ? "client_disconnect"
        : "network_error";
      // Response already sent; resolve the payload flag only now (for logging).
      const logPayloads = await logPayloadsPromise;
      const httpStatus = validationErr
        ? 400
        : timedOut || perAttemptTimeout
        ? 504
        : aborted
        ? 499
        : 502;
      log.error("request", "Request failed", {
        status: "error",
        http: httpStatus,
        errorType: errorType ?? "unknown",
        totalMs: Date.now() - t0,
        message,
      });
      logRequestInBackground({
        orgId,
        userId,
        requestId,
        provider: ctx.resolvedProvider,
        model: ctx.resolvedModel,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        metadata,
        startedAtMs: t0,
        latencyMs: upstreamLatencyMs(),
        status: "error",
        errorMessage: message,
        errorType,
        retryCount: ctx.retryEvents.length,
        retryEvents: ctx.retryEvents.length > 0 ? ctx.retryEvents : undefined,
        requestedModel,
        routingGoal,
        routingReason,
        requestBody: logPayloads ? body : undefined,
        responseBody: logPayloads ? { error: message } : undefined,
      });
    } finally {
      clearTimeout(timeout);
      req.off("close", onClientClose);
    }
  },
);

export default router;
