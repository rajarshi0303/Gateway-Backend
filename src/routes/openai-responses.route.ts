import { Router, Request, Response, NextFunction } from "express";
import { getDecryptedProviderKey } from "../services/provider-keys.service";
import { logRequestInBackground } from "../logging/request-log";
import { getOrgLogPayloads } from "../services/org-settings.service";
import { selectAdapter } from "../providers/registry";
import {
  buildResponsesUpstream,
  buildResponsesSubresourceUpstream,
  normalizeResponsesUsage,
} from "../providers/openai.adapter";
import { fetchWithRetry } from "../lib/fetch-retry";
import type { RetryEvent } from "../lib/fetch-retry";
import {
  extractRateLimitSnapshot,
  rateLimitLogFields,
  classifyUpstreamError,
} from "../lib/rate-limit";
import { extractReliabilityConfig } from "../lib/fallback";
import type { NormalizedUsage, OpenAIShapedRequest, ProviderId } from "../providers/types";
import {
  MAX_PAYLOAD_CAPTURE_CHARS,
  createAttemptDeadline,
  resolveTotalTimeoutMs,
  resolvePerAttemptTimeoutMs,
  forwardObservabilityHeaders,
  pickForwardedHeaders,
  pickMetadata,
  stripGatewayMetadata,
  guardrailBlockResponse,
  blockingViolation,
} from "./proxy-shared";
import { calculateCostUsd } from "../lib/pricing";
import type { AttemptDeadline } from "./proxy-shared";
import { randomUUID } from "crypto";
import { createRequestLogger } from "../lib/logger";
import { getActiveGuardrails } from "../services/guardrails.service";
import {
  runSafetyGuardrails,
  runUsageGuardrails,
  runOutputGuardrails,
} from "../guardrails/engine";
import type { GuardrailConfig, Violation } from "../guardrails/types";
import { logGuardrailViolationsInBackground } from "../logging/guardrail-violation-log";

// Apply output guardrails to a non-streaming Responses API result, in place.
// Walks output[].content[] output_text parts (mask each / block at the first).
async function applyResponsesOutputGuardrails(
  config: GuardrailConfig,
  providerJson: Record<string, unknown>,
  usage: NormalizedUsage,
): Promise<{ blocked: boolean; violations: Violation[] }> {
  const output = providerJson.output;
  if (!Array.isArray(output)) return { blocked: false, violations: [] };

  const violations: Violation[] = [];
  for (const item of output) {
    const content = (item as { content?: unknown })?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const p = part as { type?: unknown; text?: unknown };
      if (p && p.type === "output_text" && typeof p.text === "string") {
        const result = await runOutputGuardrails(config, {
          text: p.text,
          usage,
          streaming: false,
        });
        violations.push(...result.violations);
        if (result.blocked) return { blocked: true, violations };
        if (result.text !== p.text) p.text = result.text;
      }
    }
  }
  return { blocked: false, violations };
}

// Reconstruct assistant text from an assembled Responses API SSE stream by
// concatenating response.output_text.delta events. For detect-only output
// guardrails on streaming responses.
function extractResponsesStreamedText(sse: string): string {
  const parts: string[] = [];
  for (const block of sse.split("\n\n")) {
    for (const rawLine of block.split("\n")) {
      const line = rawLine.replace(/\r$/, "");
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).replace(/^ /, "");
      if (data === "[DONE]" || data.length === 0) continue;
      try {
        const json = JSON.parse(data) as { type?: string; delta?: unknown };
        if (json.type === "response.output_text.delta" && typeof json.delta === "string") {
          parts.push(json.delta);
        }
      } catch {
        // Not a JSON data chunk — ignore.
      }
    }
  }
  return parts.join("");
}

// OpenAI-only passthrough for POST /openai/v1/responses. Mirrors the chat
// route's passthrough path (auth, abort/timeout, header forwarding, retry,
// logging) but targets OpenAI's Responses API and never translates: OpenAI's
// native SSE is exactly what the client's Responses SDK expects. Non-OpenAI
// models are rejected early — only OpenAI has a Responses API.
const router = Router();

router.post(
  "/v1/responses",
  async (req: Request, res: Response, _next: NextFunction) => {
    const orgId = req.gateway!.orgId;
    const userId = req.gateway!.userId;
    const t0 = Date.now();

    // Gateway request id: returned as x-gateway-request-id, threaded into the
    // structured logs + the request_logs row. See documentation/18-logging.md.
    const requestId = `req_${randomUUID()}`;
    res.setHeader("x-gateway-request-id", requestId);
    const log = createRequestLogger({ org: orgId, req: requestId, route: "responses" });

    const body = (req.body ?? {}) as OpenAIShapedRequest;
    // Strip gateway-only reliability fields (fallback/retry/timeout) off the
    // body so they're never forwarded to OpenAI's Responses API (which rejects
    // unknown top-level fields). This route has no fallback chain, so only the
    // per-attempt timeout from `config` is used; cleanBody is what we forward.
    const { cleanBody: reliabilityCleanBody, config } = extractReliabilityConfig(body);
    // Mutable: input guardrails (PII mask) may replace the `input` with a
    // redacted copy before it's forwarded upstream.
    let cleanBody = reliabilityCleanBody;
    // Whole-request ceiling (the global controller timer) + per-attempt budget.
    // This route has a single upstream attempt, so perAttemptMs effectively
    // tightens the deadline; it's clamped to <= totalTimeoutMs.
    const totalTimeoutMs = resolveTotalTimeoutMs(config.timeout?.totalMs);
    // No fallback chain on this route, so the per-attempt budget defaults to the
    // full totalTimeoutMs (fallbackActive=false) — a lone attempt is never
    // tightened below the global ceiling unless the caller opts in explicitly.
    const perAttemptMs = resolvePerAttemptTimeoutMs(
      config.timeout?.perAttemptMs,
      totalTimeoutMs,
      false,
    );
    const canonicalModel = typeof cleanBody.model === "string" ? cleanBody.model : "unknown";
    const isStreaming = cleanBody.stream === true;
    // Caller tags for cost-attribution / tracing. The gateway-only keys (env,
    // feature, customer_user_id) are persisted to request_logs here, then
    // stripped from the body so they're never forwarded upstream. Any other
    // user-defined metadata keys are forwarded to the Responses API unchanged;
    // if none remain the `metadata` field is dropped. pickMetadata MUST run
    // before the strip.
    const metadata = pickMetadata(cleanBody);
    cleanBody = stripGatewayMetadata(cleanBody);

    log.info("request", "Request received", {
      authType: req.gateway!.authType,
      requestedModel: canonicalModel,
      stream: isStreaming,
    });

    // Per-org opt-in: persist full request/response bodies for debugging/audit.
    // Gates both the request body we attach and whether we accumulate the
    // streamed response. Off → zero extra work or memory.
    //
    // Kick the flag read off here but DON'T await it: it only needs orgId, so it
    // runs concurrently with the provider-key fetch + the AI call instead of
    // adding a serial DB round trip before them. Resolved (awaited) only at the
    // terminal log sites below — always after the client response has been
    // written. getOrgLogPayloads never rejects (it fails closed → false).
    const logPayloadsPromise = getOrgLogPayloads(orgId);

    // Per-org guardrail config (60s-cached, fails open → null). null →
    // guardrails disabled for this org; the engine is bypassed entirely.
    const guardrailsPromise = getActiveGuardrails(orgId);

    // Single AbortController governs the upstream fetch + stream reader. Trips
    // on either timeout or client disconnect. `timedOut` is set by the timer so
    // the catch block can distinguish 504 from 499.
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

    // Resolved before the try so the outer catch's log write can reference them.
    const provider: ProviderId = "openai";
    let resolvedModel = canonicalModel;
    // Marks when we hand the request to the provider (just before fetch).
    // latency_ms is measured from here so it reflects the AI/upstream time
    // only, excluding gateway setup (org lookup, key decrypt). Stays null on
    // pre-upstream failures (unknown model, missing key) → latency_ms = 0.
    let upstreamStartMs: number | null = null;
    const upstreamLatencyMs = () =>
      upstreamStartMs === null ? 0 : Date.now() - upstreamStartMs;
    // Per-attempt deadline for the single upstream attempt. Linked to the global
    // controller so a global timeout / client-disconnect still propagates down.
    // Declared here so the catch (classification) and finally (cleanup) reach it.
    let deadline: AttemptDeadline | null = null;
    // Retry events collected by the onRetry callback inside fetchWithRetry.
    // Declared outside try so the catch block can include them in the error log.
    const retryEvents: RetryEvent[] = [];

    try {
      // ── PHASE 1: SAFETY GUARDRAILS (before any provider work) ──
      // Inspects the Responses API `input`. A block rejects before any upstream
      // call. null → guardrails disabled for this org; engine skipped entirely.
      const guardrails = await guardrailsPromise;
      const outputGuardrailsActive = !!(
        guardrails &&
        guardrails.pii &&
        guardrails.pii.action !== "disabled"
      );
      if (guardrails) {
        const safety = await runSafetyGuardrails(guardrails, {
          body: cleanBody,
          content: cleanBody.input,
        });
        if (safety.violations.length > 0) {
          logGuardrailViolationsInBackground({
            orgId,
            requestId,
            model: canonicalModel,
            provider,
            violations: safety.violations,
          });
          if (!safety.blocked) {
            log.warn("guardrail", "Guardrail violations detected", {
              phase: "safety",
              violations: safety.violations.length,
            });
          }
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
        if (safety.content !== cleanBody.input) {
          log.info("guardrail", "Input masked by safety guardrail", {
            phase: "safety",
            action: "mask",
          });
          cleanBody = { ...cleanBody, input: safety.content };
        }
      }

      // Model guard. The Responses API is OpenAI-only; reuse the registry to
      // resolve the model (honouring an `openai/`-prefixed name) and reject
      // anything that routes to another provider before any upstream call.
      const selection = selectAdapter(canonicalModel);
      if (!selection) {
        log.error("provider", "Preflight failed", {
          reason: "unknown_model",
          model: canonicalModel,
          http: 400,
        });
        res.status(400).json({
          error: {
            message: `Unknown model: ${canonicalModel}`,
            type: "invalid_request_error",
            code: "unknown_model",
          },
        });
        // Response already sent; resolve the payload flag only now (for logging).
        const logPayloads = await logPayloadsPromise;
        log.error("request", "Request failed", {
          status: "error",
          http: 400,
          errorType: "unknown_model",
          totalMs: Date.now() - t0,
        });
        logRequestInBackground({
          orgId,
          userId,
          requestId,
          provider,
          model: canonicalModel,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          metadata,
          startedAtMs: t0,
          latencyMs: upstreamLatencyMs(),
          status: "error",
          errorMessage: `unknown_model: ${canonicalModel}`,
          requestBody: logPayloads ? body : undefined,
          responseBody: logPayloads ? { error: `Unknown model: ${canonicalModel}` } : undefined,
        });
        return;
      }
      if (selection.adapter.id !== "openai") {
        log.error("provider", "Preflight failed", {
          reason: "unsupported_provider",
          model: canonicalModel,
          routedTo: selection.adapter.id,
          http: 400,
        });
        res.status(400).json({
          error: {
            message:
              "The Responses API is only supported for OpenAI models on this gateway.",
            type: "invalid_request_error",
            code: "unsupported_provider",
          },
        });
        // Log against the provider the model actually routes to, so the row
        // reflects what was attempted rather than the route's default.
        // Response already sent; resolve the payload flag only now (for logging).
        const logPayloads = await logPayloadsPromise;
        log.error("request", "Request failed", {
          status: "error",
          http: 400,
          errorType: "unsupported_provider",
          totalMs: Date.now() - t0,
        });
        logRequestInBackground({
          orgId,
          userId,
          requestId,
          provider: selection.adapter.id,
          model: selection.providerModel,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          metadata,
          startedAtMs: t0,
          latencyMs: upstreamLatencyMs(),
          status: "error",
          errorMessage: `unsupported_provider: Responses API is OpenAI-only (model routed to ${selection.adapter.id})`,
          requestBody: logPayloads ? body : undefined,
          responseBody: logPayloads
            ? { error: "The Responses API is only supported for OpenAI models on this gateway." }
            : undefined,
        });
        return;
      }
      const providerModel = selection.providerModel;
      resolvedModel = providerModel;

      const apiKey = await getDecryptedProviderKey({ orgId, provider });
      // The key fetch (a DB round trip) just completed, so the flag read kicked
      // off earlier is already resolved here; this await is free. Covers every
      // terminal path below (missing-key, upstream-error, streaming, non-stream).
      const logPayloads = await logPayloadsPromise;
      const requestBody = logPayloads ? body : undefined;
      if (!apiKey) {
        log.error("provider", "Preflight failed", {
          reason: "missing_provider_key",
          provider,
          model: providerModel,
          http: 400,
        });
        res.status(400).json({
          error: {
            message: "No openai API key configured for this organization.",
            type: "configuration_error",
            code: "missing_provider_key",
          },
        });
        log.error("request", "Request failed", {
          status: "error",
          http: 400,
          errorType: "missing_provider_key",
          totalMs: Date.now() - t0,
        });
        logRequestInBackground({
          orgId,
          userId,
          requestId,
          provider,
          model: providerModel,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          metadata,
          startedAtMs: t0,
          latencyMs: upstreamLatencyMs(),
          status: "error",
          errorMessage: "missing_provider_key: no openai API key configured",
          requestBody,
          responseBody: logPayloads
            ? { error: "No openai API key configured for this organization." }
            : undefined,
        });
        return;
      }

      // ── PHASE 2: USAGE GUARDRAILS (provider/model now known) ──
      if (guardrails) {
        const usageResult = await runUsageGuardrails(guardrails, {
          body: cleanBody,
          content: cleanBody.input,
          model: providerModel,
          provider,
        });
        if (usageResult.violations.length > 0) {
          logGuardrailViolationsInBackground({
            orgId,
            requestId,
            model: providerModel,
            provider,
            violations: usageResult.violations,
          });
          if (!usageResult.blocked) {
            log.warn("guardrail", "Guardrail violations detected", {
              phase: "usage",
              violations: usageResult.violations.length,
            });
          }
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

      const upstreamReq = buildResponsesUpstream(
        { ...cleanBody, model: providerModel },
        apiKey,
        pickForwardedHeaders(req),
      );

      log.info("upstream", "Calling provider", { provider, model: providerModel });
      upstreamStartMs = Date.now();
      deadline = createAttemptDeadline(controller.signal, perAttemptMs);
      const upstream = await fetchWithRetry(
        upstreamReq.url,
        {
          method: "POST",
          headers: upstreamReq.headers,
          body: upstreamReq.body,
          signal: deadline.signal,
        },
        // Honor the caller's retry budget (transient 429/5xx/socket failures);
        // defaults to fetchWithRetry's built-in 3 attempts when unset. No
        // fallback chain on this route, so retries are the only resiliency layer
        // beyond the timeout.
        {
          maxAttempts: config.retry?.maxAttempts,
          onRetry: (e) => {
            retryEvents.push(e);
            log.warn(
              "retry",
              e.status ? `Retrying after ${e.status}` : "Retrying after network error",
              { provider, model: providerModel, attempt: e.attempt, status: e.status ?? "network", delayMs: e.delayMs },
            );
          },
        },
      );
      // Headers received — stop the per-attempt timer so it can't fire during a
      // long streaming body read (governed only by the global deadline). Keep
      // the parent link so a global abort still tears down the streaming body.
      deadline.clearTimer();

      const providerRequestId = forwardObservabilityHeaders(upstream, res);
      // Captured once for every post-upstream log row (parity with the chat
      // route): the upstream HTTP status and the normalized rate-limit snapshot.
      const providerStatusCode = upstream.status;
      const rateLimit = extractRateLimitSnapshot(upstream, provider);
      res.status(upstream.status);
      const upstreamContentType = upstream.headers.get("content-type");

      // Error path — log and forward. For streaming clients, wrap the error as
      // a synthetic SSE event so their SSE parser doesn't choke on JSON.
      if (!upstream.ok) {
        const errorText = await upstream.text();
        log.warn("upstream", "Upstream returned error", {
          status: upstream.status,
          provider,
          model: providerModel,
          latencyMs: upstreamLatencyMs(),
        });
        if (upstream.status === 429 || rateLimit?.retryAfterSeconds !== undefined) {
          log.warn("rate-limit", "Provider rate-limited", {
            provider,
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
          provider,
          model: providerModel,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          providerRequestId,
          metadata,
          startedAtMs: t0,
          latencyMs: upstreamLatencyMs(),
          status: "error",
          errorMessage: `openai ${upstream.status}: ${errorText.slice(0, 500)}`,
          providerStatusCode,
          errorType: classifyUpstreamError(upstream.status, errorText),
          rateLimit,
          retryCount: retryEvents.length,
          retryEvents: retryEvents.length > 0 ? retryEvents : undefined,
          requestBody,
          responseBody: logPayloads ? { error: errorText } : undefined,
        });
        return;
      }

      // Success — forward upstream's Content-Type (SSE or JSON) unchanged since
      // this is a pure passthrough.
      if (upstreamContentType) res.setHeader("Content-Type", upstreamContentType);

      // Streaming path. Write raw upstream bytes immediately to preserve
      // latency, and observe SSE events only to extract usage / detect errors.
      if (isStreaming && upstream.body) {
        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        // Client-facing response stream, accumulated when payload logging is on
        // OR an output guardrail needs to inspect the response (detect-only on
        // streams). Stored as the raw assembled SSE text (faithful & replayable),
        // capped at MAX_PAYLOAD_CAPTURE_CHARS so a long stream can't grow memory
        // or the stored jsonb row without bound. Past the cap we stop
        // accumulating and flag the payload `truncated`. (Mirrors the chat route.)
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
        // Set in the finally block on the success path (same value written into
        // gateway_metadata). Passed to logRequestInBackground so the DB row
        // stores exactly what the caller received.
        let lastCostUsd: number | null | undefined;
        let clientGone = false;
        // Set when upstream emits a terminal failure event mid-stream. The raw
        // bytes are already forwarded; this only flags the log row.
        let streamError: { message: string; type: string } | null = null;

        try {
          while (true) {
            if (controller.signal.aborted) {
              clientGone = true;
              await reader.cancel().catch(() => {});
              break;
            }
            const { done, value } = await reader.read();
            if (done) break;

            if (!res.write(value)) {
              clientGone = true;
              controller.abort();
              await reader.cancel().catch(() => {});
              break;
            }

            // Single decode of this chunk — reused for parsing and payload
            // capture. (Decoding twice on a streaming TextDecoder corrupts its
            // multi-byte state.) This decoded text is exactly what was written
            // raw to the client above.
            const decoded = decoder.decode(value, { stream: true });
            buffer += decoded;
            if (shouldCapture) capturePayload(decoded);
            // SSE events are delimited by a blank line. Within an event,
            // multiple data: lines are concatenated with "\n" per the spec.
            let sep: number;
            while ((sep = buffer.indexOf("\n\n")) !== -1) {
              const event = buffer.slice(0, sep);
              buffer = buffer.slice(sep + 2);
              const dataLines: string[] = [];
              for (const rawLine of event.split("\n")) {
                const line = rawLine.replace(/\r$/, "");
                if (line.startsWith("data:")) {
                  dataLines.push(line.slice(5).replace(/^ /, ""));
                }
              }
              if (dataLines.length === 0) continue;
              const data = dataLines.join("\n");
              if (data === "[DONE]") continue;

              try {
                const parsed = JSON.parse(data) as {
                  type?: string;
                  response?: { usage?: Parameters<typeof normalizeResponsesUsage>[0] };
                  error?: { message?: string; type?: string };
                };
                // Usage rides on the response object of terminal events
                // (response.completed / .incomplete / .failed).
                if (parsed.response?.usage) {
                  lastUsage = normalizeResponsesUsage(parsed.response.usage);
                }
                if (
                  (parsed.type === "response.failed" || parsed.type === "error") &&
                  !streamError
                ) {
                  streamError = {
                    message: parsed.error?.message ?? "openai responses stream error",
                    type: parsed.error?.type ?? parsed.type,
                  };
                }
              } catch {
                // Non-JSON data line — ignore (passthrough already forwarded it).
              }
            }
          }
        } finally {
          // Passthrough: inject gateway_metadata after the final [DONE] event.
          // Raw bytes are forwarded before event parsing, so we can't intercept
          // [DONE] mid-stream without buffering. Writing after [DONE] is visible
          // to custom clients that continue reading past the sentinel; standard
          // OpenAI SDKs stop at [DONE] and will ignore it.
          if (
            !clientGone &&
            !streamError &&
            lastUsage &&
            !res.writableEnded
          ) {
            const metaCost = await calculateCostUsd({
              provider,
              model: providerModel,
              inputTokens: lastUsage.inputTokens,
              outputTokens: lastUsage.outputTokens,
              cachedInputTokens: lastUsage.cachedInputTokens,
            });
            lastCostUsd = metaCost;
            const passMetaChunk = `event: gateway_metadata\ndata: ${JSON.stringify({
              cost_usd: metaCost,
              usage: {
                input_tokens: lastUsage.inputTokens,
                output_tokens: lastUsage.outputTokens,
                total_tokens: lastUsage.totalTokens,
                cached_tokens: lastUsage.cachedInputTokens ?? 0,
              },
            })}\n\n`;
            if (logPayloads) capturePayload(passMetaChunk);
            res.write(passMetaChunk);
          }
          if (!res.writableEnded) res.end();
        }

        // ── PHASE 3: OUTPUT GUARDRAILS (streaming, detect-only) ──
        if (guardrails && outputGuardrailsActive && !clientGone) {
          const streamedText = extractResponsesStreamedText(responseParts.join(""));
          if (streamedText.length > 0) {
            const out = await runOutputGuardrails(guardrails, {
              text: streamedText,
              usage: lastUsage,
              streaming: true,
            });
            if (out.violations.length > 0) {
              logGuardrailViolationsInBackground({
                orgId,
                requestId,
                model: providerModel,
                provider,
                violations: out.violations,
              });
              log.warn("guardrail", "Guardrail violations detected", {
                phase: "output",
                violations: out.violations.length,
                streaming: true,
              });
            }
          }
        }

        if (responseTruncated) {
          log.warn("stream", "Response payload truncated at capture cap");
        }
        if (clientGone) {
          log.warn("stream", "Client disconnected mid-stream", { reason: "client_disconnect" });
          log.error("request", "Request failed", {
            status: "error", http: 499, errorType: "client_disconnect", totalMs: Date.now() - t0,
          });
        } else if (streamError) {
          log.error("stream", "Upstream error mid-stream", { reason: "upstream_error", type: streamError.type });
          log.error("request", "Request failed", {
            status: "error", errorType: "upstream_error", totalMs: Date.now() - t0,
          });
        } else {
          log.info("cost", "Calculated cost", {
            costUsd: lastCostUsd ?? null,
            in: lastUsage?.inputTokens ?? 0,
            out: lastUsage?.outputTokens ?? 0,
            cached: lastUsage?.cachedInputTokens ?? 0,
          });
          log.info("request", "Request completed", {
            status: "ok", http: providerStatusCode, stream: true, totalMs: Date.now() - t0,
          });
        }

        logRequestInBackground({
          orgId,
          userId,
          requestId,
          provider,
          model: providerModel,
          inputTokens: lastUsage?.inputTokens ?? 0,
          outputTokens: lastUsage?.outputTokens ?? 0,
          totalTokens: lastUsage?.totalTokens ?? 0,
          cachedInputTokens: lastUsage?.cachedInputTokens ?? 0,
          reasoningTokens: lastUsage?.reasoningTokens ?? 0,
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
          providerStatusCode,
          errorType: clientGone
            ? "client_disconnect"
            : streamError
            ? "upstream_error"
            : undefined,
          rateLimit,
          retryCount: retryEvents.length,
          retryEvents: retryEvents.length > 0 ? retryEvents : undefined,
          costUsd: !clientGone && !streamError ? lastCostUsd : undefined,
          requestBody,
          responseBody: logPayloads
            ? {
                stream: true,
                body: responseParts.join(""),
                ...(responseTruncated ? { truncated: true } : {}),
              }
            : undefined,
        });
        return;
      }

      // Non-streaming path — forward the JSON body verbatim and surface usage.
      const providerJson = (await upstream.json()) as {
        usage?: Parameters<typeof normalizeResponsesUsage>[0] & { cost_usd?: number | null };
      };
      const usage = normalizeResponsesUsage(providerJson.usage ?? {});

      // Inject gateway-computed cost into the usage object before sending.
      const costUsd = await calculateCostUsd({
        provider,
        model: providerModel,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedInputTokens: usage.cachedInputTokens,
      });
      if (providerJson.usage && typeof providerJson.usage === "object") {
        providerJson.usage.cost_usd = costUsd;
      }
      log.info("cost", "Calculated cost", {
        costUsd: costUsd ?? null,
        in: usage.inputTokens,
        out: usage.outputTokens,
        cached: usage.cachedInputTokens ?? 0,
      });

      // ── PHASE 3: OUTPUT GUARDRAILS (non-streaming) ──
      let outputBlocked: Violation | null = null;
      if (guardrails) {
        const out = await applyResponsesOutputGuardrails(
          guardrails,
          providerJson as Record<string, unknown>,
          usage,
        );
        if (out.violations.length > 0) {
          logGuardrailViolationsInBackground({
            orgId,
            requestId,
            model: providerModel,
            provider,
            violations: out.violations,
          });
          if (!out.blocked) {
            log.warn("guardrail", "Guardrail violations detected", {
              phase: "output",
              violations: out.violations.length,
            });
          }
        }
        if (out.blocked) outputBlocked = blockingViolation(out.violations)!;
      }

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
        res.json(providerJson);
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
        provider,
        model: providerModel,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        cachedInputTokens: usage.cachedInputTokens ?? 0,
        reasoningTokens: usage.reasoningTokens ?? 0,
        providerRequestId,
        metadata,
        startedAtMs: t0,
        latencyMs: upstreamLatencyMs(),
        status: "ok",
        providerStatusCode,
        rateLimit,
        retryCount: retryEvents.length,
        retryEvents: retryEvents.length > 0 ? retryEvents : undefined,
        costUsd,
        requestBody,
        responseBody: logPayloads
          ? outputBlocked
            ? { blocked: `guardrail:${outputBlocked.guardrailType}` }
            : providerJson
          : undefined,
      });
    } catch (err) {
      const aborted = controller.signal.aborted;
      // The per-attempt timer aborts only the child deadline, not the global
      // controller — so it's checked separately. With no fallback chain here, a
      // per-attempt timeout is always terminal → 504.
      const perAttemptTimedOut = !timedOut && (deadline?.timedOut() ?? false);
      const message = timedOut
        ? `Upstream timeout after ${totalTimeoutMs}ms`
        : perAttemptTimedOut
        ? `Per-attempt upstream timeout after ${perAttemptMs}ms`
        : aborted
        ? "client_disconnected"
        : err instanceof Error
        ? err.message
        : String(err);

      if (!res.headersSent) {
        const status = timedOut || perAttemptTimedOut ? 504 : aborted ? 499 : 502;
        res.status(status).json({
          error: {
            message: timedOut || perAttemptTimedOut
              ? message
              : aborted
              ? "Client closed request."
              : `Upstream request failed: ${message}`,
            type: "gateway_error",
          },
        });
      } else if (!res.writableEnded) {
        res.end();
      }
      // Response already sent; resolve the payload flag only now (for logging).
      const logPayloads = await logPayloadsPromise;
      log.error("request", "Request failed", {
        status: "error",
        http: timedOut || perAttemptTimedOut ? 504 : aborted ? 499 : 502,
        errorType: timedOut || perAttemptTimedOut ? "timeout" : aborted ? "client_disconnect" : "network_error",
        totalMs: Date.now() - t0,
        message,
      });
      logRequestInBackground({
        orgId,
        userId,
        requestId,
        provider,
        model: resolvedModel,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        metadata,
        startedAtMs: t0,
        latencyMs: upstreamLatencyMs(),
        status: "error",
        errorMessage: message,
        retryCount: retryEvents.length,
        retryEvents: retryEvents.length > 0 ? retryEvents : undefined,
        requestBody: logPayloads ? body : undefined,
        responseBody: logPayloads ? { error: message } : undefined,
      });
    } finally {
      clearTimeout(timeout);
      deadline?.dispose();
      req.off("close", onClientClose);
    }
  },
);

// ---------------------------------------------------------------------------
// Stateful sub-resource proxies (retrieve / cancel / delete)
//
//   GET    /v1/responses/:id          retrieve / poll (supports ?stream=true)
//   POST   /v1/responses/:id/cancel   cancel a background response
//   DELETE /v1/responses/:id          delete a stored response
//
// Stateless passthroughs: resolve the org's OpenAI key, forward the request to
// OpenAI verbatim, forward the status + body + observability headers back, and
// log an OBSERVABILITY-ONLY row. They never bill tokens/cost: a GET retrieve of
// a completed background response echoes its full `usage`, and clients poll
// repeatedly, so attributing cost here would double-count. Token cost for
// background responses is therefore not captured (documented limitation);
// synchronous responses are billed at create time as before.
// ---------------------------------------------------------------------------
async function proxyResponsesSubresource(
  req: Request,
  res: Response,
  opts: { method: "GET" | "POST" | "DELETE"; subpath: string; allowStream: boolean },
): Promise<void> {
  const orgId = req.gateway!.orgId;
  const userId = req.gateway!.userId;
  const t0 = Date.now();
  const provider: ProviderId = "openai";
  const responseId = String(req.params.id ?? "");

  const requestId = `req_${randomUUID()}`;
  res.setHeader("x-gateway-request-id", requestId);
  const log = createRequestLogger({ org: orgId, req: requestId, route: "responses-sub" });
  log.info("request", "Sub-resource request received", {
    authType: req.gateway!.authType,
    op: opts.method,
    subpath: opts.subpath || "/",
    responseId,
  });

  const logPayloadsPromise = getOrgLogPayloads(orgId);

  // Single AbortController governs the upstream fetch + (streaming) body read.
  const controller = new AbortController();
  let timedOut = false;
  const totalTimeoutMs = resolveTotalTimeoutMs(undefined);
  const timeout = setTimeout(() => {
    timedOut = true;
    log.warn("upstream", "Global timeout reached — aborting request", {
      totalTimeoutMs,
    });
    controller.abort();
  }, totalTimeoutMs);
  const onClientClose = () => controller.abort();
  req.on("close", onClientClose);

  let upstreamStartMs: number | null = null;
  const upstreamLatencyMs = () =>
    upstreamStartMs === null ? 0 : Date.now() - upstreamStartMs;

  try {
    const apiKey = await getDecryptedProviderKey({ orgId, provider });
    const logPayloads = await logPayloadsPromise;
    if (!apiKey) {
      res.status(400).json({
        error: {
          message: "No openai API key configured for this organization.",
          type: "configuration_error",
          code: "missing_provider_key",
        },
      });
      log.error("request", "Sub-resource request failed", {
        status: "error",
        http: 400,
        errorType: "missing_provider_key",
        totalMs: Date.now() - t0,
      });
      logRequestInBackground({
        orgId,
        userId,
        requestId,
        provider,
        model: "unknown",
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        metadata: undefined,
        startedAtMs: t0,
        latencyMs: upstreamLatencyMs(),
        status: "error",
        errorMessage: "missing_provider_key: no openai API key configured",
        responseBody: logPayloads
          ? { error: "No openai API key configured for this organization." }
          : undefined,
      });
      return;
    }

    const upstreamReq = buildResponsesSubresourceUpstream(
      responseId,
      apiKey,
      pickForwardedHeaders(req),
      opts.subpath,
    );

    upstreamStartMs = Date.now();
    const upstream = await fetchWithRetry(upstreamReq.url, {
      method: opts.method,
      headers: upstreamReq.headers,
      signal: controller.signal,
    });

    const providerRequestId = forwardObservabilityHeaders(upstream, res);
    const providerStatusCode = upstream.status;
    const rateLimit = extractRateLimitSnapshot(upstream, provider);
    res.status(upstream.status);
    const upstreamContentType = upstream.headers.get("content-type");

    if (!upstream.ok) {
      const errorText = await upstream.text();
      if (upstreamContentType) res.setHeader("Content-Type", upstreamContentType);
      res.send(errorText);
      log.warn("upstream", "Sub-resource upstream returned error", {
        status: upstream.status,
        latencyMs: upstreamLatencyMs(),
      });
      if (upstream.status === 429 || rateLimit?.retryAfterSeconds !== undefined) {
        log.warn("rate-limit", "Provider rate-limited", {
          provider,
          classification: classifyUpstreamError(upstream.status, errorText),
          ...rateLimitLogFields(rateLimit),
        });
      }
      log.error("request", "Sub-resource request failed", {
        status: "error",
        http: upstream.status,
        errorType: "upstream_error",
        totalMs: Date.now() - t0,
      });
      logRequestInBackground({
        orgId,
        userId,
        requestId,
        provider,
        model: "unknown",
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        providerRequestId,
        startedAtMs: t0,
        latencyMs: upstreamLatencyMs(),
        status: "error",
        errorMessage: `openai ${upstream.status}: ${errorText.slice(0, 500)}`,
        providerStatusCode,
        errorType: classifyUpstreamError(upstream.status, errorText),
        rateLimit,
        responseBody: logPayloads ? { error: errorText } : undefined,
      });
      return;
    }

    if (upstreamContentType) res.setHeader("Content-Type", upstreamContentType);

    // Streaming retrieve (?stream=true on a background response): pipe raw
    // upstream bytes straight through. No SSE parsing — these rows never bill,
    // so usage extraction is unnecessary. Streamed bodies aren't payload-captured.
    const isStream =
      opts.allowStream && (upstreamContentType?.includes("text/event-stream") ?? false);
    let clientGone = false;
    if (isStream && upstream.body) {
      const reader = upstream.body.getReader();
      try {
        while (true) {
          if (controller.signal.aborted) {
            clientGone = true;
            await reader.cancel().catch(() => {});
            break;
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (!res.write(value)) {
            clientGone = true;
            controller.abort();
            await reader.cancel().catch(() => {});
            break;
          }
        }
      } finally {
        if (!res.writableEnded) res.end();
      }
      if (clientGone) {
        log.warn("stream", "Client disconnected mid-stream", { reason: "client_disconnect" });
        log.error("request", "Sub-resource request failed", {
          status: "error", http: 499, errorType: "client_disconnect", totalMs: Date.now() - t0,
        });
      } else {
        log.info("request", "Sub-resource request completed", {
          status: "ok", http: providerStatusCode, stream: true, totalMs: Date.now() - t0,
        });
      }
      logRequestInBackground({
        orgId,
        userId,
        requestId,
        provider,
        model: "unknown",
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        providerRequestId,
        startedAtMs: t0,
        latencyMs: upstreamLatencyMs(),
        status: clientGone ? "error" : "ok",
        errorMessage: clientGone ? "client_disconnected" : undefined,
        providerStatusCode,
        errorType: clientGone ? "client_disconnect" : undefined,
        rateLimit,
      });
      return;
    }

    // Non-streaming JSON passthrough. Read as text to forward verbatim and read
    // the response object's `model` for the log row when present.
    const bodyText = await upstream.text();
    res.send(bodyText);
    let model = "unknown";
    let responseBody: unknown;
    try {
      const parsed = JSON.parse(bodyText) as { model?: unknown };
      if (typeof parsed.model === "string") model = parsed.model;
      responseBody = parsed;
    } catch {
      responseBody = { body: bodyText };
    }
    log.info("request", "Sub-resource request completed", {
      status: "ok",
      http: providerStatusCode,
      model,
      totalMs: Date.now() - t0,
    });
    logRequestInBackground({
      orgId,
      userId,
      requestId,
      provider,
      model,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      providerRequestId,
      startedAtMs: t0,
      latencyMs: upstreamLatencyMs(),
      status: "ok",
      providerStatusCode,
      rateLimit,
      responseBody: logPayloads ? responseBody : undefined,
    });
  } catch (err) {
    const aborted = controller.signal.aborted;
    const message = timedOut
      ? `Upstream timeout after ${totalTimeoutMs}ms`
      : aborted
      ? "client_disconnected"
      : err instanceof Error
      ? err.message
      : String(err);
    if (!res.headersSent) {
      const status = timedOut ? 504 : aborted ? 499 : 502;
      res.status(status).json({
        error: {
          message: timedOut
            ? message
            : aborted
            ? "Client closed request."
            : `Upstream request failed: ${message}`,
          type: "gateway_error",
        },
      });
    } else if (!res.writableEnded) {
      res.end();
    }
    const logPayloads = await logPayloadsPromise;
    log.error("request", "Sub-resource request failed", {
      status: "error",
      http: timedOut ? 504 : aborted ? 499 : 502,
      errorType: timedOut ? "timeout" : aborted ? "client_disconnect" : "network_error",
      totalMs: Date.now() - t0,
      message,
    });
    logRequestInBackground({
      orgId,
      userId,
      requestId,
      provider,
      model: "unknown",
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      startedAtMs: t0,
      latencyMs: upstreamLatencyMs(),
      status: "error",
      errorMessage: message,
      errorType: timedOut
        ? "timeout"
        : aborted
        ? "client_disconnect"
        : "network_error",
      responseBody: logPayloads ? { error: message } : undefined,
    });
  } finally {
    clearTimeout(timeout);
    req.off("close", onClientClose);
  }
}

// Retrieve / poll a response (supports ?stream=true&starting_after=N resume).
router.get("/v1/responses/:id", (req: Request, res: Response) => {
  const qs = req.originalUrl.includes("?")
    ? req.originalUrl.slice(req.originalUrl.indexOf("?"))
    : "";
  return proxyResponsesSubresource(req, res, {
    method: "GET",
    subpath: qs,
    allowStream: true,
  });
});

// Cancel a background response (no-op / idempotent for terminal responses).
router.post("/v1/responses/:id/cancel", (req: Request, res: Response) =>
  proxyResponsesSubresource(req, res, {
    method: "POST",
    subpath: "/cancel",
    allowStream: false,
  }),
);

// Delete a stored response.
router.delete("/v1/responses/:id", (req: Request, res: Response) =>
  proxyResponsesSubresource(req, res, {
    method: "DELETE",
    subpath: "",
    allowStream: false,
  }),
);

export default router;
