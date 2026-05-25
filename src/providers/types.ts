export type ProviderId = "openai" | "anthropic" | "google";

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
  translate(eventData: string): { chunks: string[]; usage?: NormalizedUsage };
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
