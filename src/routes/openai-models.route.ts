import { Router, Request, Response, NextFunction } from "express";
import { getDecryptedProviderKey } from "../services/provider-keys.service";
import { buildModelsUpstream } from "../providers/openai.adapter";
import { fetchWithRetry } from "../lib/fetch-retry";
import {
  UPSTREAM_TIMEOUT_MS,
  forwardObservabilityHeaders,
  pickForwardedHeaders,
} from "./proxy-shared";
import { randomUUID } from "crypto";
import { createRequestLogger } from "../lib/logger";

// OpenAI-only passthrough for GET /openai/v1/models. Lets clients call
// openai.models.list() against the gateway unchanged. Only OpenAI has a native
// /v1/models endpoint, so this forwards the org's OpenAI key to OpenAI's live
// list and returns the body verbatim — which also validates the stored key.
// No streaming, no request body, and no request_logs write: a models call is a
// control-plane read with no tokens, model, or cost to record.
const router = Router();

router.get(
  "/v1/models",
  async (req: Request, res: Response, _next: NextFunction) => {
    const orgId = req.gateway!.orgId;
    const t0 = Date.now();

    // Gateway request id: returned as x-gateway-request-id + threaded into logs.
    // This control-plane read writes no request_logs row, so logs are the only
    // trace. See documentation/18-logging.md.
    const requestId = `req_${randomUUID()}`;
    res.setHeader("x-gateway-request-id", requestId);
    const log = createRequestLogger({ org: orgId, req: requestId, route: "models" });
    log.info("auth", "Authenticated", { authType: req.gateway!.authType });
    log.info("request", "Request received", { endpoint: "GET /v1/models" });

    // Single AbortController governs the upstream fetch. Trips on either timeout
    // or client disconnect. `timedOut` is set by the timer so the catch block
    // can distinguish 504 from 499.
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, UPSTREAM_TIMEOUT_MS);
    const onClientClose = () => controller.abort();
    req.on("close", onClientClose);

    try {
      const apiKey = await getDecryptedProviderKey({ orgId, provider: "openai" });
      if (!apiKey) {
        log.error("provider", "Preflight failed", { reason: "missing_provider_key", provider: "openai", http: 400 });
        res.status(400).json({
          error: {
            message: "No openai API key configured for this organization.",
            type: "configuration_error",
            code: "missing_provider_key",
          },
        });
        log.error("request", "Request failed", {
          status: "error", http: 400, errorType: "missing_provider_key", totalMs: Date.now() - t0,
        });
        return;
      }

      const { url, headers } = buildModelsUpstream(apiKey, pickForwardedHeaders(req));

      log.info("upstream", "Calling provider", { provider: "openai", endpoint: "models" });
      const upstream = await fetchWithRetry(url, {
        method: "GET",
        headers,
        signal: controller.signal,
      });

      forwardObservabilityHeaders(upstream, res);
      res.status(upstream.status);

      // Pure passthrough — forward upstream's Content-Type and raw body verbatim
      // for both ok and error responses (a bad key surfaces as OpenAI's 401).
      const upstreamContentType = upstream.headers.get("content-type");
      if (upstreamContentType) res.setHeader("Content-Type", upstreamContentType);
      res.send(await upstream.text());
      if (upstream.ok) {
        log.info("request", "Request completed", {
          status: "ok", http: upstream.status, totalMs: Date.now() - t0,
        });
      } else {
        log.warn("upstream", "Upstream returned error", { status: upstream.status });
        log.error("request", "Request failed", {
          status: "error", http: upstream.status, errorType: "upstream_error", totalMs: Date.now() - t0,
        });
      }
    } catch (err) {
      const aborted = controller.signal.aborted;
      const message = timedOut
        ? `Upstream timeout after ${UPSTREAM_TIMEOUT_MS}ms`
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
      log.error("request", "Request failed", {
        status: "error",
        http: timedOut ? 504 : aborted ? 499 : 502,
        errorType: timedOut ? "timeout" : aborted ? "client_disconnect" : "network_error",
        totalMs: Date.now() - t0,
        message,
      });
    } finally {
      clearTimeout(timeout);
      req.off("close", onClientClose);
    }
  },
);

export default router;
