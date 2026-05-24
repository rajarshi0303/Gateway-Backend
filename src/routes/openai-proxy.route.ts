import { Router, Request, Response, NextFunction } from "express";
import { requireGatewayAuth } from "../middleware/gateway-auth";
import { getDecryptedProviderKey } from "../services/provider-keys.service";
import { logRequest } from "../logging/request-log";
import { selectAdapter } from "../providers/registry";
import { PASSTHROUGH_OPENAI_HEADERS } from "../providers/openai.adapter";
import type { NormalizedUsage, OpenAIShapedRequest, ProviderId } from "../providers/types";

const router = Router();
const UPSTREAM_TIMEOUT_MS = 60_000;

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

router.post(
  "/v1/chat/completions",
  async (req: Request, res: Response, _next: NextFunction) => {
    const orgId = req.gateway!.orgId;
    const userId = req.gateway!.userId;
    const t0 = Date.now();

    const body = (req.body ?? {}) as OpenAIShapedRequest;
    const canonicalModel = typeof body.model === "string" ? body.model : "unknown";
    const isStreaming = body.stream === true;

    // Single AbortController governs the upstream fetch + stream reader.
    // Trips on either: timeout, or the client disconnecting.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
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
      resolvedModel = canonicalModel;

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

      // For streamed requests, default include_usage to true so we can log tokens,
      // but never override an explicit value the caller passed.
      // (OpenAI-specific knob — the adapter ignores fields it doesn't understand.)
      const existingStreamOptions =
        typeof body.stream_options === "object" && body.stream_options !== null
          ? body.stream_options
          : {};
      const callerSetIncludeUsage = Object.prototype.hasOwnProperty.call(
        existingStreamOptions,
        "include_usage",
      );
      const requestForAdapter: OpenAIShapedRequest = {
        ...body,
        model: providerModel,
        ...(isStreaming
          ? {
              stream_options: callerSetIncludeUsage
                ? existingStreamOptions
                : { ...existingStreamOptions, include_usage: true },
            }
          : {}),
      };

      const upstreamReq = adapter.buildUpstream(requestForAdapter, apiKey);
      // OpenAI passthrough headers are only relevant for the OpenAI adapter.
      if (adapter.id === "openai") {
        Object.assign(upstreamReq.headers, pickForwardedHeaders(req));
      }

      const upstream = await fetch(upstreamReq.url, {
        method: "POST",
        headers: upstreamReq.headers,
        body: upstreamReq.body,
        signal: controller.signal,
      });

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
          model: canonicalModel,
          feature: null,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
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
        const handling = adapter.streamHandling;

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
                const { chunks, usage } = handling.translate(data);
                for (const chunk of chunks) {
                  if (!res.write(chunk)) {
                    clientGone = true;
                    controller.abort();
                    await reader.cancel().catch(() => {});
                    break;
                  }
                }
                if (usage) lastUsage = usage;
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
          model: canonicalModel,
          feature: null,
          inputTokens: lastUsage?.inputTokens ?? 0,
          outputTokens: lastUsage?.outputTokens ?? 0,
          totalTokens: lastUsage?.totalTokens ?? 0,
          latencyMs: Date.now() - t0,
          status: clientGone ? "error" : "ok",
          errorMessage: clientGone ? "client_disconnected" : undefined,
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
        model: canonicalModel,
        feature: null,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        latencyMs: Date.now() - t0,
        status: "ok",
      });
    } catch (err) {
      const aborted = controller.signal.aborted;
      const timedOut = aborted && !req.destroyed;
      const message = aborted
        ? timedOut
          ? `Upstream timeout after ${UPSTREAM_TIMEOUT_MS}ms`
          : "client_disconnected"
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
      await logRequest({
        orgId,
        userId,
        provider: resolvedProvider,
        model: resolvedModel,
        feature: null,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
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
