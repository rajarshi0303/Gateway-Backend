import { Router, Request, Response, NextFunction } from "express";
import { requireGatewayAuth } from "../middleware/gateway-auth";
import { getDecryptedProviderKey } from "../services/provider-keys.service";
import { logRequest } from "../logging/request-log";

const router = Router();
const OPENAI_BASE = "https://api.openai.com/v1";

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

      // For streamed requests, ask OpenAI to include usage in the final chunk.
      const existingStreamOptions =
        typeof body.stream_options === "object" && body.stream_options !== null
          ? (body.stream_options as Record<string, unknown>)
          : {};
      const bodyToForward = isStreaming
        ? { ...body, stream_options: { ...existingStreamOptions, include_usage: true } }
        : body;

      const upstream = await fetch(`${OPENAI_BASE}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          ...pickForwardedHeaders(req),
        },
        body: JSON.stringify(bodyToForward),
      });

      res.status(upstream.status);
      const upstreamContentType = upstream.headers.get("content-type");
      if (upstreamContentType) res.setHeader("Content-Type", upstreamContentType);

      // Error path — forward upstream body verbatim and log.
      if (!upstream.ok) {
        const errorText = await upstream.text();
        res.send(errorText);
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

      // Streaming path — pipe bytes to client while parsing SSE for usage.
      if (isStreaming && upstream.body) {
        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let lastUsage: OpenAIUsage | null = null;

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(value);

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";

            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed.startsWith("data:")) continue;
              const data = trimmed.slice(5).trim();
              if (data === "" || data === "[DONE]") continue;
              try {
                const parsed = JSON.parse(data) as { usage?: OpenAIUsage };
                if (parsed.usage) lastUsage = parsed.usage;
              } catch {
                // Ignore malformed SSE chunks.
              }
            }
          }
        } finally {
          res.end();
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
          status: "ok",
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
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        res.status(502).json({
          error: {
            message: `Upstream request failed: ${message}`,
            type: "gateway_error",
          },
        });
      } else {
        // Headers already sent (mid-stream). Just end the response.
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
    }
  },
);

export default router;
