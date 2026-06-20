// Reliability layer: per-request retry + provider fallback for the OpenAI proxy.
//
// `executeWithFallback` owns the attempt loop — it resolves each target's
// adapter + key, builds the upstream request, and calls `fetchWithRetry`
// (which does the per-attempt HTTP/network retries). On a fallback-eligible
// failure it logs the failed attempt and tries the next target. It returns the
// FIRST successful response, or the terminal failure for the route to forward.
//
// Hard invariant: this module NEVER writes to the Express response. The route
// is the sole writer and only runs after the loop returns, so fallback can
// only ever happen before the first byte reaches the client (pre-first-byte).

import type { Request } from "express";
import { ProviderValidationError } from "../providers/types";
import type {
  OpenAIShapedRequest,
  ProviderAdapter,
  ProviderId,
  UpstreamRequest,
} from "../providers/types";
import { selectAdapter } from "../providers/registry";
import { getDecryptedProviderKey } from "../services/provider-keys.service";
import { fetchWithRetry } from "./fetch-retry";
import type { RetryEvent } from "./fetch-retry";
import { createLogger } from "./logger";
import type { StepLogger } from "./logger";
import { isOpen, recordFailure, recordSuccess } from "./circuit-breaker";
import {
  extractRateLimitSnapshot,
  rateLimitLogFields,
  classifyUpstreamError,
} from "./rate-limit";
import type { ErrorType, RateLimitSnapshot } from "./rate-limit";
import {
  pickForwardedHeaders,
  createAttemptDeadline,
  DEFAULT_PER_ATTEMPT_TIMEOUT_MS,
  PerAttemptTimeoutError,
} from "../routes/proxy-shared";

export interface FallbackTarget {
  provider: ProviderId;
  model: string;
}

export interface ReliabilityConfig {
  fallback?: { enabled?: boolean; targets?: FallbackTarget[] };
  retry?: { maxAttempts?: number };
  timeout?: { perAttemptMs?: number; totalMs?: number };
}

interface Attempt {
  // The explicit provider override for this target. Undefined for the primary
  // when the caller didn't pin one (provider is then inferred from the model).
  provider: ProviderId | undefined;
  model: string;
  isPrimary: boolean;
}

// Mutated by the orchestrator so the route's catch block and terminal log row
// reflect the attempt that actually ran last (even when an error is thrown).
export interface AttemptCtx {
  resolvedProvider: ProviderId;
  resolvedModel: string;
  upstreamStartMs: number | null;
  // Set true when the terminal failure handed back to the route was ALREADY
  // written as an intermediate failover row (the chain exhausted by skips after
  // a real failure — see the re-surface block at the end of executeWithFallback).
  // The route then omits provider_status_code/error_type/rate_limit on its
  // terminal row, so that single failure isn't counted twice in the rate-limit /
  // error_type dashboards. False on every normal terminal path.
  alreadyLoggedTerminalFailure: boolean;
  // HTTP-level retry events from the most recent fetchWithRetry call. Updated at
  // the start of each attempt so the route's terminal log (success or catch) can
  // attach them to the row. Empty when the attempt was skipped pre-upstream
  // (unknown model, missing key, buildUpstream failure) or on the first try.
  retryEvents: RetryEvent[];
}

// Per-attempt failure surfaced to the route's logger for an intermediate
// (failed-over or skipped) attempt. The route fills in the shared fields
// (org/user/metadata/payload/timing-origin) and writes one request_logs row.
export interface AttemptFailure {
  provider: string;
  model: string;
  latencyMs: number;
  errorMessage: string;
  providerRequestId?: string;
  // Body text for opt-in payload logging (the upstream error response, if any).
  responseError?: string;
  // Rate-limit intelligence for this failed-over attempt. provider_status_code
  // + error_type let the terminal/intermediate rows be aggregated without
  // parsing error_message; rateLimit captures the normalized header snapshot
  // (incl. retry-after) for an HTTP failover. All absent for a pre-upstream
  // skip (unknown model / missing key / untranslatable) where no attempt ran.
  providerStatusCode?: number;
  errorType?: ErrorType;
  rateLimit?: RateLimitSnapshot;
  // HTTP-level retries that fired on this provider before the failover.
  // Empty for pre-upstream skips (unknown model, missing key, buildUpstream
  // failure) where fetchWithRetry was never reached.
  retryEvents?: RetryEvent[];
}

export type FallbackResult =
  | { kind: "response"; adapter: ProviderAdapter; providerModel: string; upstream: Response }
  | { kind: "preflight"; status: 400; code: string; message: string; provider: string; model: string };

const MIN_ATTEMPTS = 1;
const MAX_ATTEMPTS = 5;
// Upper bound on the upstream error body we keep in an intermediate log row.
const MAX_LOGGED_ERROR_CHARS = 500;
// Upper bound on caller-supplied fallback targets. The targets array is fully
// client-controlled; without a cap a failing primary plus a large list could
// amplify one inbound request into many sequential upstream calls (cost against
// the org's own keys) and many intermediate request_logs inserts. Extras past
// this bound are dropped (with a warning) rather than rejecting the request.
const MAX_FALLBACK_TARGETS = 5;

// A request can carry a sole-key `provider_options` envelope as an explicit
// provider override (the routing escape hatch). Moved here from the route so
// the orchestrator can derive the primary provider.
export function pickProviderOverride(body: OpenAIShapedRequest): ProviderId | undefined {
  const opts = body.provider_options;
  if (!opts) return undefined;
  const keys = Object.keys(opts) as ProviderId[];
  return keys.length === 1 ? keys[0] : undefined;
}

// Pull the gateway-only `fallback`/`retry` fields off the body. cleanBody is
// what every attempt forwards upstream — providers must never see these
// (OpenAI rejects unknown top-level fields; Anthropic would drop them anyway).
export function extractReliabilityConfig(body: OpenAIShapedRequest): {
  cleanBody: OpenAIShapedRequest;
  config: ReliabilityConfig;
} {
  const { fallback, retry, timeout, ...rest } = body as OpenAIShapedRequest & {
    fallback?: ReliabilityConfig["fallback"];
    retry?: ReliabilityConfig["retry"];
    timeout?: ReliabilityConfig["timeout"];
  };
  return { cleanBody: rest as OpenAIShapedRequest, config: { fallback, retry, timeout } };
}

// Ordered attempt list: [primary, ...enabled+well-formed fallback targets].
// Malformed targets (missing provider/model) are dropped here; targets naming
// an unsupported provider or unknown model are kept and skipped+logged at run
// time so the reason is visible per request.
export function buildAttemptList(
  primaryModel: string,
  override: ProviderId | undefined,
  config: ReliabilityConfig,
): Attempt[] {
  const attempts: Attempt[] = [{ provider: override, model: primaryModel, isPrimary: true }];

  if (config.fallback?.enabled && Array.isArray(config.fallback.targets)) {
    const targets = config.fallback.targets;
    if (targets.length > MAX_FALLBACK_TARGETS) {
      // Surface the truncation so a silently-dropped target is debuggable
      // rather than looking like the fallback chain was never configured.
      createLogger().warn("fallback", "Too many fallback targets — capping", {
        supplied: targets.length,
        cap: MAX_FALLBACK_TARGETS,
      });
    }
    for (const t of targets.slice(0, MAX_FALLBACK_TARGETS)) {
      if (t && typeof t.provider === "string" && typeof t.model === "string") {
        attempts.push({ provider: t.provider as ProviderId, model: t.model, isPrimary: false });
      }
    }
  }
  return attempts;
}

function clampMaxAttempts(n: number | undefined): number | undefined {
  if (typeof n !== "number" || !Number.isFinite(n)) return undefined; // → fetch-retry default
  return Math.min(MAX_ATTEMPTS, Math.max(MIN_ATTEMPTS, Math.floor(n)));
}

// Same transient class fetch-retry already retried at the HTTP layer: if it was
// worth retrying on one provider, it's worth failing over to another.
//
// 4xx client errors are deliberately NOT eligible (except 429). In particular a
// primary 401/403 (bad/revoked/missing-scope key) is terminal: it's a config
// error that another provider can't fix, and failing over would silently mask a
// broken key instead of surfacing it to the operator. Only 429 and transient
// 5xx (≠501) fail over.
function isFallbackEligibleStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status !== 501);
}

function readRequestId(r: Response): string | undefined {
  return r.headers.get("x-request-id") ?? r.headers.get("request-id") ?? undefined;
}

// Returns true when an error type represents a genuine provider-health failure
// that should trip the circuit breaker. 429 / quota / 4xx are excluded: the
// provider is reachable; hammering it more aggressively won't help, but it's
// still UP. Circuit-breaking on 429 would mask rate-limit errors as health
// failures and prevent legitimate requests from reaching a healthy provider.
function isBreakerTrigger(errorType: ErrorType | undefined): boolean {
  return (
    errorType === "upstream_error" ||
    errorType === "timeout" ||
    errorType === "network_error"
  );
}

export async function executeWithFallback(args: {
  attempts: Attempt[];
  cleanBody: OpenAIShapedRequest;
  maxAttempts?: number;
  perAttemptTimeoutMs?: number;
  controller: AbortController;
  req: Request;
  orgId: string;
  ctx: AttemptCtx;
  // Fire-and-forget: logging a skipped/failed-over attempt must not block the
  // loop from advancing to the next provider, so this returns void (not a
  // promise to await). The route's implementation schedules the write in the
  // background.
  logIntermediate: (failure: AttemptFailure) => void;
  // Scoped request logger (org/req bound). Used for the upstream/retry/fallback
  // step lines. Optional so non-route callers/tests need not supply one.
  log?: StepLogger;
}): Promise<FallbackResult> {
  const { attempts, cleanBody, controller, req, orgId, ctx, logIntermediate } = args;
  const log = args.log ?? createLogger();
  const maxAttempts = clampMaxAttempts(args.maxAttempts);
  // Per-attempt deadline applied independently to each attempt. The route
  // resolves/clamps this against the whole-request budget and passes the final
  // value; default defensively in case a caller omits it.
  const perAttemptTimeoutMs = args.perAttemptTimeoutMs ?? DEFAULT_PER_ATTEMPT_TIMEOUT_MS;

  // The most recent attempt that actually reached upstream and failed over.
  // A fallback target is only ever reached after an earlier attempt failed at
  // the network/HTTP layer, so if the loop later exhausts because every
  // remaining target is *skipped* (unknown model, missing key, or a target the
  // request can't be translated for), we surface THIS real error to the route
  // instead of a misleading 400 no_valid_target — the original failure is
  // retryable and the caller must see it as such.
  let lastUpstreamFailure:
    | { kind: "response"; adapter: ProviderAdapter; providerModel: string; upstream: Response; retryEvents: RetryEvent[] }
    | { kind: "error"; error: unknown; provider: ProviderId; model: string; retryEvents: RetryEvent[] }
    | { kind: "timeout"; provider: ProviderId; model: string; perAttemptMs: number; retryEvents: RetryEvent[] }
    | null = null;

  for (let i = 0; i < attempts.length; i++) {
    const target = attempts[i];
    const hasMore = i < attempts.length - 1;

    // Collect HTTP-level retry events for this provider attempt. Updated on
    // ctx so the route's terminal log always carries the most recent attempt's
    // events — even if this iteration is a pre-upstream skip (no fetchWithRetry
    // call), the fresh empty array is correct (zero retries occurred).
    const attemptRetryEvents: RetryEvent[] = [];
    ctx.retryEvents = attemptRetryEvents;

    // 1. Resolve adapter. selectAdapter returns null for unknown models and for
    //    unsupported/unregistered providers (e.g. google) — both handled here.
    const selection = selectAdapter(target.model, target.provider);
    if (!selection) {
      if (target.isPrimary) {
        return {
          kind: "preflight",
          status: 400,
          code: "unknown_model",
          message: `Unknown model: ${target.model}`,
          provider: target.provider ?? ctx.resolvedProvider,
          model: target.model,
        };
      }
      log.warn("fallback", "Skipping target — unknown model / unsupported provider", {
        target: `${target.provider ?? "?"}/${target.model}`,
      });
      logIntermediate({
        provider: target.provider ?? "unknown",
        model: target.model,
        latencyMs: 0,
        errorMessage: `fallback_skipped: unknown_model_or_unsupported_provider: ${target.provider ?? ""}/${target.model}`,
      });
      continue;
    }
    const { adapter, providerModel } = selection;
    // Record the resolved target before the key check so a missing-key preflight
    // (and any thrown ProviderValidationError) logs the right provider/model.
    ctx.resolvedProvider = adapter.id;
    ctx.resolvedModel = providerModel;

    // 2a. Circuit breaker: skip this provider if it is currently open (marked
    //     unhealthy from a recent health failure on a prior request). Checked
    //     before the key fetch to avoid a Supabase round trip for a dead provider.
    //
    //     Exception — primary with no fallback: let the request through as a
    //     probe. There is no alternative; a guaranteed-error response is worse
    //     than probing a provider that may have recovered.
    if (isOpen(adapter.id)) {
      if (!hasMore) {
        // Last target in the chain — probe through whether primary or fallback.
        // There is no next target to route to; returning a guaranteed error is
        // worse than probing a provider that may have recovered. The normal
        // per-attempt retry + timeout machinery applies, so the worst case is
        // the same terminal error path as without the circuit breaker.
        log.info("circuit-breaker", "Provider open but no remaining targets — probing", {
          provider: adapter.id,
        });
      } else {
        log.warn("fallback", "Skipping target — circuit breaker open", {
          provider: adapter.id,
          model: providerModel,
        });
        logIntermediate({
          provider: adapter.id,
          model: providerModel,
          latencyMs: 0,
          errorMessage: `circuit_breaker_open: ${adapter.id} is temporarily marked unhealthy, skipping`,
          errorType: "circuit_open",
        });
        continue;
      }
    }

    // 2b. Fetch the org's key for this provider.
    const apiKey = await getDecryptedProviderKey({ orgId, provider: adapter.id });
    if (!apiKey) {
      if (target.isPrimary) {
        return {
          kind: "preflight",
          status: 400,
          code: "missing_provider_key",
          message: `No ${adapter.id} API key configured for this organization.`,
          provider: adapter.id,
          model: providerModel,
        };
      }
      log.warn("fallback", "Skipping target — missing provider key", {
        provider: adapter.id,
        model: providerModel,
      });
      logIntermediate({
        provider: adapter.id,
        model: providerModel,
        latencyMs: 0,
        errorMessage: `fallback_skipped: missing_provider_key: no ${adapter.id} API key configured`,
      });
      continue;
    }

    // 3. Build the upstream request from cleanBody (same reshaping the route did
    //    inline). buildUpstream may throw ProviderValidationError — on the
    //    primary it propagates (route returns 400, no fallback); on a fallback
    //    target it's treated as a skip so the chain can continue (see catch).
    let bodyForAdapter: OpenAIShapedRequest = cleanBody;
    if (adapter.id !== "openai") {
      const { metadata: _md, ...rest } = cleanBody;
      bodyForAdapter = rest as OpenAIShapedRequest;
    }
    const requestForAdapter: OpenAIShapedRequest = { ...bodyForAdapter, model: providerModel };
    let upstreamReq: UpstreamRequest;
    try {
      upstreamReq = adapter.buildUpstream(requestForAdapter, apiKey);
    } catch (err) {
      // A ProviderValidationError means the request can't be translated for THIS
      // provider. On the primary it's a genuine 400 → propagate (route returns
      // 400). On a fallback target it's just incompatible: skip+log and let the
      // chain continue, so a primary blip doesn't get masked by the fallback's
      // incompatibility. Any other (unexpected) error propagates regardless.
      if (target.isPrimary || !(err instanceof ProviderValidationError)) throw err;
      logIntermediate({
        provider: adapter.id,
        model: providerModel,
        latencyMs: 0,
        errorMessage: `fallback_skipped: invalid_request_error: ${err.message}`,
      });
      continue;
    }
    if (adapter.id === "openai") {
      Object.assign(upstreamReq.headers, pickForwardedHeaders(req));
    }

    // 4. Fire the upstream call. latency for this attempt is measured from here.
    const attemptStart = Date.now();
    ctx.upstreamStartMs = attemptStart;

    // Per-attempt deadline: bounds THIS attempt independently of the global one.
    // Linked to controller.signal so a global timeout / client-disconnect still
    // propagates down (and, for the winning attempt, tears down its streaming
    // body, which fetch ties to deadline.signal).
    const deadline = createAttemptDeadline(controller.signal, perAttemptTimeoutMs);

    log.info("upstream", "Calling provider", {
      provider: adapter.id,
      model: providerModel,
      attempt: `${i + 1}/${attempts.length}`,
    });

    let upstream: Response;
    try {
      upstream = await fetchWithRetry(
        upstreamReq.url,
        {
          method: "POST",
          headers: upstreamReq.headers,
          body: upstreamReq.body,
          signal: deadline.signal,
        },
        {
          maxAttempts,
          onRetry: (e) => {
            attemptRetryEvents.push(e);
            log.warn(
              "retry",
              e.status ? `Retrying after ${e.status}` : "Retrying after network error",
              {
                provider: adapter.id,
                model: providerModel,
                attempt: e.attempt,
                status: e.status ?? "network",
                delayMs: e.delayMs,
              },
            );
          },
        },
      );
    } catch (err) {
      deadline.dispose();
      // Abort of the GLOBAL controller (shared deadline timeout or client
      // disconnect) is terminal for the whole request, regardless of remaining
      // targets — let the route classify it.
      if (controller.signal.aborted) throw err;
      // Otherwise this attempt failed on its own: either it hit the per-attempt
      // timeout (deadline.timedOut) or fetchWithRetry exhausted its retries on a
      // network error. Both fail over if we can, else propagate.
      const attemptTimedOut = deadline.timedOut();
      if (hasMore) {
        const errorType: ErrorType = attemptTimedOut ? "timeout" : "network_error";
        if (isBreakerTrigger(errorType)) recordFailure(adapter.id);
        log.warn("fallback", "Switching provider after failure", {
          from: `${adapter.id}/${providerModel}`,
          to: `${attempts[i + 1].provider ?? "?"}/${attempts[i + 1].model}`,
          reason: attemptTimedOut ? "per_attempt_timeout" : "network_error",
        });
        logIntermediate({
          provider: adapter.id,
          model: providerModel,
          latencyMs: Date.now() - attemptStart,
          errorMessage: attemptTimedOut
            ? `fallback_failover: per_attempt_timeout: aborted after ${perAttemptTimeoutMs}ms`
            : `fallback_failover: network_error: ${err instanceof Error ? err.message : String(err)}`,
          errorType,
          retryEvents: attemptRetryEvents,
        });
        // Remember the real failure: if every later target is skipped, this is
        // what the route surfaces (timeout → 504, network → 502), not a 400.
        lastUpstreamFailure = attemptTimedOut
          ? { kind: "timeout", provider: adapter.id, model: providerModel, perAttemptMs: perAttemptTimeoutMs, retryEvents: attemptRetryEvents }
          : { kind: "error", error: err, provider: adapter.id, model: providerModel, retryEvents: attemptRetryEvents };
        continue;
      }
      // Last attempt (no more targets, or probe-through after breaker expiry).
      // Trip the breaker unconditionally so future requests that DO have a
      // fallback chain can skip this provider during the recovery window.
      const terminalErrorType: ErrorType = attemptTimedOut ? "timeout" : "network_error";
      if (isBreakerTrigger(terminalErrorType)) recordFailure(adapter.id);
      if (attemptTimedOut) {
        throw new PerAttemptTimeoutError(adapter.id, providerModel, perAttemptTimeoutMs);
      }
      throw err;
    }

    // Headers received — the attempt established. Stop the per-attempt timer so
    // it can't fire during a long streaming body read (governed only by the
    // global deadline). Keep the parent→child link: for the winning attempt the
    // global deadline must still be able to tear down the streaming body.
    deadline.clearTimer();

    // 5. Decide whether to fail over on the response status.
    if (!upstream.ok) {
      if (hasMore && isFallbackEligibleStatus(upstream.status)) {
        // This attempt is discarded — unlink its deadline from the parent so the
        // listener doesn't accumulate on the global controller across attempts.
        deadline.dispose();
        // Drain the body (frees the socket) and capture it for the error log.
        const errorText = await upstream.text().catch(() => "");
        // Capture rate-limit intelligence for this failed-over attempt before
        // the original Response is discarded (headers stay readable post-drain).
        const rateLimit = extractRateLimitSnapshot(upstream, adapter.id) ?? undefined;
        const failoverErrorType = classifyUpstreamError(upstream.status, errorText);
        if (isBreakerTrigger(failoverErrorType)) recordFailure(adapter.id);
        log.warn("fallback", "Switching provider after upstream error", {
          from: `${adapter.id}/${providerModel}`,
          to: `${attempts[i + 1].provider ?? "?"}/${attempts[i + 1].model}`,
          status: upstream.status,
        });
        if (upstream.status === 429 || rateLimit?.retryAfterSeconds !== undefined) {
          log.warn("rate-limit", "Provider rate-limited", {
            provider: adapter.id,
            model: providerModel,
            classification: failoverErrorType,
            ...rateLimitLogFields(rateLimit ?? null),
          });
        }
        logIntermediate({
          provider: adapter.id,
          model: providerModel,
          latencyMs: Date.now() - attemptStart,
          providerRequestId: readRequestId(upstream),
          errorMessage: `fallback_failover: ${adapter.id} ${upstream.status}: ${errorText.slice(0, MAX_LOGGED_ERROR_CHARS)}`,
          responseError: errorText,
          providerStatusCode: upstream.status,
          errorType: failoverErrorType,
          rateLimit,
          retryEvents: attemptRetryEvents,
        });
        // Remember the real upstream error (status + body + headers preserved).
        // We've drained the original body to log it, so reconstruct an
        // equivalent Response the route can forward verbatim if the fallback
        // chain ends up exhausted by skips.
        lastUpstreamFailure = {
          kind: "response",
          adapter,
          providerModel,
          upstream: new Response(errorText, {
            status: upstream.status,
            headers: upstream.headers,
          }),
          retryEvents: attemptRetryEvents,
        };
        continue;
      }
      // Terminal: permanent client error (incl. 401/403), or a transient status
      // with no targets left. For genuine 5xx, trip the breaker so future
      // requests with a fallback chain can skip this provider during the
      // recovery window. 429 / 4xx are NOT tripped (provider is reachable).
      // Body left untouched — the route reads it via its !upstream.ok block.
      if (upstream.status >= 500 && upstream.status !== 501) recordFailure(adapter.id);
      return { kind: "response", adapter, providerModel, upstream };
    }

    // Success — provider responded with 2xx. Reset its breaker so future
    // requests don't needlessly skip a provider that has recovered.
    recordSuccess(adapter.id);
    log.info("upstream", "Provider responded", {
      provider: adapter.id,
      model: providerModel,
      status: upstream.status,
      latencyMs: Date.now() - attemptStart,
    });
    return { kind: "response", adapter, providerModel, upstream };
  }

  // The loop only reaches here when the primary failed over and every fallback
  // target after it was skipped (unknown model / missing key / untranslatable).
  // Surface the primary's (or last) REAL upstream failure rather than a
  // misleading 400 — the failure was retryable and the caller must see it.
  if (lastUpstreamFailure) {
    // Every kind reachable here was already emitted as an intermediate failover
    // row above (response at the 429/5xx failover, timeout/error at the
    // network-failover branch). Flag it so the route's terminal log doesn't
    // re-count the same failure in the rate-limit / error_type dashboards.
    ctx.alreadyLoggedTerminalFailure = true;
    // Restore the retry events from the real failing attempt. ctx.retryEvents
    // was overwritten by subsequent skip iterations (circuit_open, missing key,
    // etc.) that reset it to []. The route reads ctx.retryEvents for the
    // terminal log row, so it must reflect the attempt that actually failed.
    ctx.retryEvents = lastUpstreamFailure.retryEvents;
    if (lastUpstreamFailure.kind === "response") {
      ctx.resolvedProvider = lastUpstreamFailure.adapter.id;
      ctx.resolvedModel = lastUpstreamFailure.providerModel;
      return {
        kind: "response",
        adapter: lastUpstreamFailure.adapter,
        providerModel: lastUpstreamFailure.providerModel,
        upstream: lastUpstreamFailure.upstream,
      };
    }
    if (lastUpstreamFailure.kind === "timeout") {
      // Per-attempt timeout with every later target skipped: surface as a typed
      // 504 (the route maps PerAttemptTimeoutError → 504), not a generic 400.
      ctx.resolvedProvider = lastUpstreamFailure.provider;
      ctx.resolvedModel = lastUpstreamFailure.model;
      throw new PerAttemptTimeoutError(
        lastUpstreamFailure.provider,
        lastUpstreamFailure.model,
        lastUpstreamFailure.perAttemptMs,
      );
    }
    // Network failover with no HTTP response: re-throw so the route's catch
    // classifies it (→ 502), with ctx pointing at the attempt that failed.
    ctx.resolvedProvider = lastUpstreamFailure.provider;
    ctx.resolvedModel = lastUpstreamFailure.model;
    throw lastUpstreamFailure.error;
  }

  // Defensive: only reachable if `attempts` was somehow empty (no primary).
  return {
    kind: "preflight",
    status: 400,
    code: "no_valid_target",
    message: "No valid provider target for this request.",
    provider: ctx.resolvedProvider,
    model: ctx.resolvedModel,
  };
}
