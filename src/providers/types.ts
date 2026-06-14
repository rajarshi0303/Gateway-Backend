export type ProviderId = "openai" | "anthropic" | "google";

// Thrown from an adapter's buildUpstream when the caller's OpenAI-shaped
// request can't be translated into a valid provider request (e.g. Anthropic
// rejects an empty messages array). The route catches this and returns 400
// to the client rather than the catch-all 502 used for upstream failures.
export class ProviderValidationError extends Error {
  readonly code: string;
  constructor(message: string, code = "invalid_request_error") {
    super(message);
    this.name = "ProviderValidationError";
    this.code = code;
  }
}

export interface NormalizedUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  // Subset of inputTokens that were served from the provider's prompt cache.
  // OpenAI bills these at ~50% of the standard input rate (>=1024-token
  // prefixes only); other providers may bill differently or not at all.
  // Always <= inputTokens. 0 when the provider doesn't report cache hits.
  cachedInputTokens?: number;
  // Subset of outputTokens that were "thinking" tokens on reasoning models
  // (o-series, GPT-5 reasoning). Billed at the standard output rate but
  // invisible in the message content. Always <= outputTokens.
  reasoningTokens?: number;
  // Prompt tokens WRITTEN to the cache this request (Anthropic prompt caching).
  // Unlike cachedInputTokens (cache *reads*), these are NOT folded into
  // inputTokens — the provider reports and bills them as a separate bucket at a
  // premium over the base input rate (5m TTL = 1.25x, 1h TTL = 2x). Split by TTL
  // so each is billed at the correct multiplier. OpenAI has no cache-write
  // charge (writes are free), so both stay 0/undefined for OpenAI.
  cacheCreation5mInputTokens?: number;
  cacheCreation1hInputTokens?: number;
}

export interface UpstreamRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

// Streaming has two flavors:
//   - "passthrough": adapter only observes events to extract usage.
//     The route writes raw upstream bytes to the client. Used when the
//     provider's SSE format is already what the client expects (OpenAI).
//   - "translate": adapter rewrites each event into OpenAI-shaped SSE
//     chunks. The route writes the adapter's chunks instead of raw bytes.
//     Used for non-OpenAI providers. `createTranslator()` returns a fresh
//     per-request translator since translation is stateful (carries the
//     message id, block-index → tool-call-index mapping, usage so far, etc).
export interface StreamTranslator {
  translate(eventData: string): {
    chunks: string[];
    usage?: NormalizedUsage;
    // Set when the upstream sent a structured mid-stream error event. The
    // translator emits the synthetic SSE error chunks itself; this field
    // exists so the route can flip the request_logs row to status="error".
    error?: { message: string; type: string };
  };
}

export type StreamHandling =
  | {
      mode: "passthrough";
      observe(eventData: string): NormalizedUsage | null;
    }
  | {
      mode: "translate";
      createTranslator(): StreamTranslator;
    };

export interface OpenAIShapedRequest {
  model: string;
  messages?: unknown;
  stream?: boolean;
  stream_options?: Record<string, unknown>;
  provider_options?: Partial<Record<ProviderId, Record<string, unknown>>>;
  // Gateway-only reliability layer (src/lib/fallback.ts). Stripped from the body
  // before it's forwarded upstream — providers never see these. Documented here
  // for typing; the strip in extractReliabilityConfig is what enforces removal.
  fallback?: {
    enabled?: boolean;
    targets?: { provider: ProviderId; model: string }[];
  };
  retry?: { maxAttempts?: number };
  // Gateway-only intelligent-routing envelope (src/routing/). Drives `model:
  // "auto"` resolution; stripped from the body before it's forwarded upstream
  // (extractRoutingConfig enforces removal). `goal` is one of the routing goals;
  // `task` is a caller-supplied label used only to match org routing rules.
  routing?: {
    goal?: "cheapest" | "fastest" | "best_quality" | "balanced";
    task?: string;
  };
  // Gateway-only upstream timeouts (src/routes/proxy-shared.ts).
  //   totalMs      — whole-request ceiling (primary + all fallbacks + retries).
  //   perAttemptMs — per-provider budget (connection + time-to-headers +
  //                  internal retries), clamped to <= totalMs.
  // Both defaulted + clamped in resolveTotalTimeoutMs / resolvePerAttemptTimeoutMs.
  timeout?: { perAttemptMs?: number; totalMs?: number };
  [key: string]: unknown;
}

export interface ProviderAdapter {
  id: ProviderId;

  // Returns the upstream model name if this adapter owns the canonical name,
  // or null otherwise. Allows each provider to own its own naming rules.
  resolveModel(canonical: string): string | null;

  // Build the upstream HTTP request from an OpenAI-shaped request body.
  // Adapters should strip the `provider_options` envelope before forwarding.
  buildUpstream(req: OpenAIShapedRequest, apiKey: string): UpstreamRequest;

  // Non-streaming: take the provider's JSON response, return:
  //   - openaiJson: response reshaped into OpenAI chat-completion form
  //     (for the OpenAI adapter this is identity).
  //   - usage: normalized token counts for logging/cost.
  parseResponse(providerJson: Record<string, unknown>): {
    openaiJson: Record<string, unknown>;
    usage: NormalizedUsage;
  };

  streamHandling: StreamHandling;
}
