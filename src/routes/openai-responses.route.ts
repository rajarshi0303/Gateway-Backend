import { Router, Request, Response, NextFunction } from "express";
import { getDecryptedProviderKey } from "../services/provider-keys.service";
import { logRequestInBackground } from "../logging/request-log";
import { getOrgLogPayloads } from "../services/org-settings.service";
import { selectAdapter } from "../providers/registry";
import {
  buildResponsesUpstream,
  normalizeResponsesUsage,
} from "../providers/openai.adapter";
import { fetchWithRetry } from "../lib/fetch-retry";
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
} from "./proxy-shared";
import { calculateCostUsd } from "../lib/pricing";
import type { AttemptDeadline } from "./proxy-shared";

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

    const body = (req.body ?? {}) as OpenAIShapedRequest;
    // Strip gateway-only reliability fields (fallback/retry/timeout) off the
    // body so they're never forwarded to OpenAI's Responses API (which rejects
    // unknown top-level fields). This route has no fallback chain, so only the
    // per-attempt timeout from `config` is used; cleanBody is what we forward.
    const { cleanBody, config } = extractReliabilityConfig(body);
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
    // Caller tags for cost-attribution / tracing. OpenAI's Responses API
    // natively supports `metadata`, so it's left on the forwarded body; we only
    // read it here for our own request_logs row.
    const metadata = pickMetadata(cleanBody);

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

    // Single AbortController governs the upstream fetch + stream reader. Trips
    // on either timeout or client disconnect. `timedOut` is set by the timer so
    // the catch block can distinguish 504 from 499.
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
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

    try {
      // Model guard. The Responses API is OpenAI-only; reuse the registry to
      // resolve the model (honouring an `openai/`-prefixed name) and reject
      // anything that routes to another provider before any upstream call.
      const selection = selectAdapter(canonicalModel);
      if (!selection) {
        res.status(400).json({
          error: {
            message: `Unknown model: ${canonicalModel}`,
            type: "invalid_request_error",
            code: "unknown_model",
          },
        });
        // Response already sent; resolve the payload flag only now (for logging).
        const logPayloads = await logPayloadsPromise;
        logRequestInBackground({
          orgId,
          userId,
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
        logRequestInBackground({
          orgId,
          userId,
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
        res.status(400).json({
          error: {
            message: "No openai API key configured for this organization.",
            type: "configuration_error",
            code: "missing_provider_key",
          },
        });
        logRequestInBackground({
          orgId,
          userId,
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

      const upstreamReq = buildResponsesUpstream(
        { ...cleanBody, model: providerModel },
        apiKey,
        pickForwardedHeaders(req),
      );

      upstreamStartMs = Date.now();
      deadline = createAttemptDeadline(controller.signal, perAttemptMs);
      const upstream = await fetchWithRetry(upstreamReq.url, {
        method: "POST",
        headers: upstreamReq.headers,
        body: upstreamReq.body,
        signal: deadline.signal,
      });
      // Headers received — stop the per-attempt timer so it can't fire during a
      // long streaming body read (governed only by the global deadline). Keep
      // the parent link so a global abort still tears down the streaming body.
      deadline.clearTimer();

      const providerRequestId = forwardObservabilityHeaders(upstream, res);
      res.status(upstream.status);
      const upstreamContentType = upstream.headers.get("content-type");

      // Error path — log and forward. For streaming clients, wrap the error as
      // a synthetic SSE event so their SSE parser doesn't choke on JSON.
      if (!upstream.ok) {
        const errorText = await upstream.text();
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
        logRequestInBackground({
          orgId,
          userId,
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
        // Client-facing response stream, accumulated only when payload logging
        // is on. Stored as the raw assembled SSE text (faithful & replayable),
        // capped at MAX_PAYLOAD_CAPTURE_CHARS so a long stream can't grow memory
        // or the stored jsonb row without bound. Past the cap we stop
        // accumulating and flag the payload `truncated`. (Mirrors the chat route.)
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
            if (logPayloads) capturePayload(decoded);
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
            const metaCost = calculateCostUsd({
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

        logRequestInBackground({
          orgId,
          userId,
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
      const costUsd = calculateCostUsd({
        provider,
        model: providerModel,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedInputTokens: usage.cachedInputTokens,
      });
      if (providerJson.usage && typeof providerJson.usage === "object") {
        providerJson.usage.cost_usd = costUsd;
      }

      res.json(providerJson);

      logRequestInBackground({
        orgId,
        userId,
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
        costUsd,
        requestBody,
        responseBody: logPayloads ? providerJson : undefined,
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
      logRequestInBackground({
        orgId,
        userId,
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

export default router;
