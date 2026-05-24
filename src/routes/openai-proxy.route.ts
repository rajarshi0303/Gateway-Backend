import { Router, Request, Response, NextFunction } from "express";
import { requireGatewayAuth } from "../middleware/gateway-auth";
import { getDecryptedProviderKey } from "../services/provider-keys.service";
import { logRequest } from "../logging/request-log";

const router = Router();
const OPENAI_BASE = "https://api.openai.com/v1";
const UPSTREAM_TIMEOUT_MS = 60_000;

router.use(requireGatewayAuth);

interface OpenAIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

function pickForwardedHeaders(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  const passthrough = ["openai-organization", "openai-project", "openai-beta"];
  for (const name of passthrough) {
    const value = req.headers[name];
    if (typeof value === "string" && value.length > 0) {
      // Express lowercases header names. Forward with canonical casing.
      out[name.replace(/(^|-)([a-z])/g, (_m, sep, c) => sep + c.toUpperCase())] = value;
    }
  }
  return out;
}

router.post(
  "/v1/chat/completions",
  async (req: Request, res: Response, _next: NextFunction) => {
    const orgId = req.gateway!.orgId;
    const userId = req.gateway!.userId;
    const t0 = Date.now();

    const body = (req.body ?? {}) as Record<string, unknown>;
    const model = typeof body.model === "string" ? body.model : "unknown";
    const isStreaming = body.stream === true;

    // Single AbortController governs the upstream fetch + stream reader.
    // Trips on either: timeout, or the client disconnecting.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    const onClientClose = () => controller.abort();
    req.on("close", onClientClose);

    try {
      const apiKey = await getDecryptedProviderKey({ orgId, provider: "openai" });
      if (!apiKey) {
        res.status(400).json({
          error: {
            message: "No OpenAI API key configured for this organization.",
            type: "configuration_error",
            code: "missing_provider_key",
          },
        });
        return;
      }

      // For streamed requests, default include_usage to true so we can log tokens,
      // but never override an explicit value the caller passed.
      const existingStreamOptions =
        typeof body.stream_options === "object" && body.stream_options !== null
          ? (body.stream_options as Record<string, unknown>)
          : {};
      const callerSetIncludeUsage = Object.prototype.hasOwnProperty.call(
        existingStreamOptions,
        "include_usage",
      );
      const bodyToForward = isStreaming
        ? {
            ...body,
            stream_options: callerSetIncludeUsage
              ? existingStreamOptions
              : { ...existingStreamOptions, include_usage: true },
          }
        : body;

      const upstream = await fetch(`${OPENAI_BASE}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          ...pickForwardedHeaders(req),
        },
        body: JSON.stringify(bodyToForward),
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
          provider: "openai",
          model,
          feature: null,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          latencyMs: Date.now() - t0,
          status: "error",
          errorMessage: `OpenAI ${upstream.status}: ${errorText.slice(0, 500)}`,
        });
        return;
      }

      // Success path — forward upstream Content-Type (SSE for streaming, JSON otherwise).
      if (upstreamContentType) res.setHeader("Content-Type", upstreamContentType);

      // Streaming path — pipe bytes to client while parsing SSE for usage.
      if (isStreaming && upstream.body) {
        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let lastUsage: OpenAIUsage | null = null;
        let clientGone = false;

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
              // Backpressure or client gone — abort upstream so OpenAI stops generating.
              clientGone = true;
              controller.abort();
              await reader.cancel().catch(() => {});
              break;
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
              if (data === "[DONE]") continue;
              try {
                const parsed = JSON.parse(data) as { usage?: OpenAIUsage };
                if (parsed.usage) lastUsage = parsed.usage;
              } catch {
                // Ignore malformed SSE chunks.
              }
            }
          }
        } finally {
          if (!res.writableEnded) res.end();
        }

        await logRequest({
          orgId,
          userId,
          provider: "openai",
          model,
          feature: null,
          inputTokens: lastUsage?.prompt_tokens ?? 0,
          outputTokens: lastUsage?.completion_tokens ?? 0,
          totalTokens: lastUsage?.total_tokens ?? 0,
          latencyMs: Date.now() - t0,
          status: clientGone ? "error" : "ok",
          errorMessage: clientGone ? "client_disconnected" : undefined,
        });
        return;
      }

      // Non-streaming path — forward JSON and log usage from response.
      const responseJson = (await upstream.json()) as {
        usage?: OpenAIUsage;
      } & Record<string, unknown>;
      res.json(responseJson);

      const usage = responseJson.usage ?? {};
      await logRequest({
        orgId,
        userId,
        provider: "openai",
        model,
        feature: null,
        inputTokens: usage.prompt_tokens ?? 0,
        outputTokens: usage.completion_tokens ?? 0,
        totalTokens: usage.total_tokens ?? 0,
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
        provider: "openai",
        model,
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
