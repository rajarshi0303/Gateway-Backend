import { Router, Request, Response, NextFunction } from "express";
import { requireGatewayAuth } from "../middleware/gateway-auth";
import { getDecryptedProviderKey } from "../services/provider-keys.service";
import { logRequest } from "../logging/request-log";
import { selectAdapter } from "../providers/registry";
import { PASSTHROUGH_OPENAI_HEADERS } from "../providers/openai.adapter";
import { fetchWithRetry } from "../lib/fetch-retry";
import { ProviderValidationError } from "../providers/types";
import type { NormalizedUsage, OpenAIShapedRequest, ProviderId } from "../providers/types";

// Rate-limit and retry-timing headers that SDKs rely on for adaptive
// concurrency. Forward them verbatim from any upstream that emits them.
//   * retry-after — universal, used by both OpenAI and Anthropic
//   * x-ratelimit-*           — OpenAI family
//   * anthropic-ratelimit-*   — Anthropic family (requests / tokens /
//                               input-tokens / output-tokens)
const RATE_LIMIT_HEADERS = [
  "retry-after",
  // OpenAI
  "x-ratelimit-limit-requests",
  "x-ratelimit-limit-tokens",
  "x-ratelimit-remaining-requests",
  "x-ratelimit-remaining-tokens",
  "x-ratelimit-reset-requests",
  "x-ratelimit-reset-tokens",
  // Anthropic
  "anthropic-ratelimit-requests-limit",
  "anthropic-ratelimit-requests-remaining",
  "anthropic-ratelimit-requests-reset",
  "anthropic-ratelimit-tokens-limit",
  "anthropic-ratelimit-tokens-remaining",
  "anthropic-ratelimit-tokens-reset",
  "anthropic-ratelimit-input-tokens-limit",
  "anthropic-ratelimit-input-tokens-remaining",
  "anthropic-ratelimit-input-tokens-reset",
  "anthropic-ratelimit-output-tokens-limit",
  "anthropic-ratelimit-output-tokens-remaining",
  "anthropic-ratelimit-output-tokens-reset",
];

function forwardObservabilityHeaders(
  upstream: globalThis.Response,
  res: Response,
): string | undefined {
  const requestId = upstream.headers.get("x-request-id") ?? undefined;
  if (requestId) res.setHeader("X-Request-ID", requestId);
  for (const name of RATE_LIMIT_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) res.setHeader(name, value);
  }
  return requestId;
}

const router = Router();
// 5 minutes. Reasoning models (o1/o3/o4-mini) regularly take 30–120s+ to
// produce a first token; 60s would cut long reasoning calls off mid-stream.
// o3-pro is expected to use OpenAI's background mode rather than this path.
const UPSTREAM_TIMEOUT_MS = 300_000;

router.use(requireGatewayAuth);

function pickForwardedHeaders(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of PASSTHROUGH_OPENAI_HEADERS) {
    const value = req.headers[name];
    if (typeof value === "string" && value.length > 0) {
      // Express lowercases header names. Forward with canonical casing.
      out[name.replace(/(^|-)([a-z])/g, (_m, sep, c) => sep + c.toUpperCase())] = value;
    }
  }
  return out;
}

function pickProviderOverride(body: OpenAIShapedRequest): ProviderId | undefined {
  // If the caller specified a provider_options block, use its sole key as the
  // explicit provider override. This is the escape hatch for routing.
  const opts = body.provider_options;
  if (!opts) return undefined;
  const keys = Object.keys(opts) as ProviderId[];
  return keys.length === 1 ? keys[0] : undefined;
}

// Limits mirror OpenAI's own `metadata` constraints (16 pairs / 64-char keys /
// 512-char values). Extra pairs are dropped silently rather than rejecting the
// request — metadata is observability, not business logic.
const MAX_METADATA_KEYS = 16;
const MAX_METADATA_KEY_LEN = 64;
const MAX_METADATA_VALUE_LEN = 512;

function pickMetadata(body: OpenAIShapedRequest): Record<string, string> | undefined {
  const raw = body.metadata;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;

  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_METADATA_KEYS) break;
    if (typeof k !== "string" || k.length === 0 || k.length > MAX_METADATA_KEY_LEN) continue;
    // Coerce primitives to string; drop objects/arrays/null/undefined.
    if (v == null) continue;
    let str: string;
    if (typeof v === "string") str = v;
    else if (typeof v === "number" || typeof v === "boolean") str = String(v);
    else continue;
    if (str.length > MAX_METADATA_VALUE_LEN) str = str.slice(0, MAX_METADATA_VALUE_LEN);
    out[k] = str;
    count++;
  }
  return count > 0 ? out : undefined;
}

router.post(
  "/v1/chat/completions",
  async (req: Request, res: Response, _next: NextFunction) => {
    const orgId = req.gateway!.orgId;
    const userId = req.gateway!.userId;
    const t0 = Date.now();

    const body = (req.body ?? {}) as OpenAIShapedRequest;
    const canonicalModel = typeof body.model === "string" ? body.model : "unknown";
    const isStreaming = body.stream === true;
    // Caller tags for cost-attribution / tracing. Stripped from the upstream
    // body — this is gateway-level observability, not a provider param.
    const metadata = pickMetadata(body);

    // Single AbortController governs the upstream fetch + stream reader.
    // Trips on either: timeout, or the client disconnecting. `timedOut` is
    // set authoritatively by the timer so the catch block can distinguish
    // timeout from client-disconnect without inspecting req.destroyed
    // (which races with the close handler).
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, UPSTREAM_TIMEOUT_MS);
    const onClientClose = () => controller.abort();
    req.on("close", onClientClose);

    // Resolved before the try so we can use them in the outer catch's logRequest.
    let resolvedProvider: ProviderId = "openai";
    let resolvedModel = canonicalModel;

    try {
      const selection = selectAdapter(canonicalModel, pickProviderOverride(body));
      if (!selection) {
        res.status(400).json({
          error: {
            message: `Unknown model: ${canonicalModel}`,
            type: "invalid_request_error",
            code: "unknown_model",
          },
        });
        return;
      }
      const { adapter, providerModel } = selection;
      resolvedProvider = adapter.id;
      // Log the actual upstream model name (without any `provider/` prefix)
      // so analytics don't fragment by routing-syntax variation.
      resolvedModel = providerModel;

      const apiKey = await getDecryptedProviderKey({ orgId, provider: adapter.id });
      if (!apiKey) {
        res.status(400).json({
          error: {
            message: `No ${adapter.id} API key configured for this organization.`,
            type: "configuration_error",
            code: "missing_provider_key",
          },
        });
        return;
      }

      // OpenAI natively supports a top-level `metadata` field (used in its
      // dashboard), so forward it for that adapter. For everyone else, strip
      // it — Anthropic rejects unknown top-level fields, and the gateway has
      // already consumed metadata for its own logging.
      let bodyForAdapter: OpenAIShapedRequest = body;
      if (adapter.id !== "openai") {
        const { metadata: _md, ...rest } = body;
        bodyForAdapter = rest as OpenAIShapedRequest;
      }
      const requestForAdapter: OpenAIShapedRequest = {
        ...bodyForAdapter,
        model: providerModel,
      };

      const upstreamReq = adapter.buildUpstream(requestForAdapter, apiKey);
      // OpenAI passthrough headers are only relevant for the OpenAI adapter.
      if (adapter.id === "openai") {
        Object.assign(upstreamReq.headers, pickForwardedHeaders(req));
      }

      const upstream = await fetchWithRetry(upstreamReq.url, {
        method: "POST",
        headers: upstreamReq.headers,
        body: upstreamReq.body,
        signal: controller.signal,
      });

      // Forward observability + rate-limit headers from upstream to client
      // before res.status (which doesn't flush, but kept consistent for
      // readability). Capture the request id for logging in both branches.
      const providerRequestId = forwardObservabilityHeaders(upstream, res);
      res.status(upstream.status);
      const upstreamContentType = upstream.headers.get("content-type");

      // Error path — log and forward. For streaming clients, wrap the error
      // as a synthetic SSE event so their SSE parser doesn't choke on JSON.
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
        await logRequest({
          orgId,
          userId,
          provider: adapter.id,
          model: providerModel,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          providerRequestId,
          metadata,
          latencyMs: Date.now() - t0,
          status: "error",
          errorMessage: `${adapter.id} ${upstream.status}: ${errorText.slice(0, 500)}`,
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
        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let lastUsage: NormalizedUsage | null = null;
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

            buffer += decoder.decode(value, { stream: true });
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
          if (!res.writableEnded) res.end();
        }

        await logRequest({
          orgId,
          userId,
          provider: adapter.id,
          model: providerModel,
          inputTokens: lastUsage?.inputTokens ?? 0,
          outputTokens: lastUsage?.outputTokens ?? 0,
          totalTokens: lastUsage?.totalTokens ?? 0,
          cachedInputTokens: lastUsage?.cachedInputTokens ?? 0,
          reasoningTokens: lastUsage?.reasoningTokens ?? 0,
          providerRequestId,
          metadata,
          latencyMs: Date.now() - t0,
          status: clientGone || streamError ? "error" : "ok",
          errorMessage: clientGone
            ? "client_disconnected"
            : streamError
            ? `${streamError.type}: ${streamError.message}`
            : undefined,
        });
        return;
      }

      // Non-streaming path — adapter reshapes response into OpenAI form and surfaces usage.
      const providerJson = (await upstream.json()) as Record<string, unknown>;
      const { openaiJson, usage } = adapter.parseResponse(providerJson);
      res.json(openaiJson);

      await logRequest({
        orgId,
        userId,
        provider: adapter.id,
        model: providerModel,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        cachedInputTokens: usage.cachedInputTokens ?? 0,
        reasoningTokens: usage.reasoningTokens ?? 0,
        providerRequestId,
        metadata,
        latencyMs: Date.now() - t0,
        status: "ok",
      });
    } catch (err) {
      const aborted = controller.signal.aborted;
      // Validation errors thrown by an adapter are 4xx client errors, not
      // upstream failures — surface them as such with the adapter's message.
      const validationErr =
        err instanceof ProviderValidationError ? err : null;
      const message = timedOut
        ? `Upstream timeout after ${UPSTREAM_TIMEOUT_MS}ms`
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
          : aborted
          ? 499
          : 502;
        res.status(status).json({
          error: {
            message: validationErr
              ? message
              : timedOut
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
      await logRequest({
        orgId,
        userId,
        provider: resolvedProvider,
        model: resolvedModel,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        metadata,
        latencyMs: Date.now() - t0,
        status: "error",
        errorMessage: message,
      });
    } finally {
      clearTimeout(timeout);
      req.off("close", onClientClose);
    }
  },
);

export default router;
