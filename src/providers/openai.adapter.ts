import type {
  NormalizedUsage,
  OpenAIShapedRequest,
  ProviderAdapter,
  UpstreamRequest,
} from "./types";

export const OPENAI_BASE = "https://api.openai.com/v1";

// Pass-through headers callers may set when using the OpenAI SDK.
const PASSTHROUGH_HEADERS = ["openai-organization", "openai-project", "openai-beta"];

interface OpenAIRawUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  // Present on all chat completions; cached_tokens is 0 when no cache hit
  // or when the prompt is shorter than the cache-eligible prefix (1024 tok).
  prompt_tokens_details?: {
    cached_tokens?: number;
    audio_tokens?: number;
  };
  // Present on reasoning-model responses (o-series, GPT-5 reasoning).
  // reasoning_tokens are already included in completion_tokens.
  completion_tokens_details?: {
    reasoning_tokens?: number;
    accepted_prediction_tokens?: number;
    rejected_prediction_tokens?: number;
    audio_tokens?: number;
  };
}

function toNormalizedUsage(u: OpenAIRawUsage): NormalizedUsage {
  return {
    inputTokens: u.prompt_tokens ?? 0,
    outputTokens: u.completion_tokens ?? 0,
    totalTokens: u.total_tokens ?? 0,
    cachedInputTokens: u.prompt_tokens_details?.cached_tokens ?? 0,
    reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? 0,
  };
}

export function buildOpenAIUpstream(
  req: OpenAIShapedRequest,
  apiKey: string,
  forwardedHeaders: Record<string, string> = {},
): UpstreamRequest {
  // Strip gateway-only envelope before forwarding.
  const { provider_options: _drop, ...rest } = req;

  // For streamed requests, ensure include_usage is set so the gateway can log
  // tokens from the final chunk. Never override an explicit caller value.
  let payload: Record<string, unknown> = rest;
  if (rest.stream === true) {
    const existing =
      typeof rest.stream_options === "object" && rest.stream_options !== null
        ? (rest.stream_options as Record<string, unknown>)
        : {};
    if (!Object.prototype.hasOwnProperty.call(existing, "include_usage")) {
      payload = { ...rest, stream_options: { ...existing, include_usage: true } };
    }
  }

  return {
    url: `${OPENAI_BASE}/chat/completions`,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...forwardedHeaders,
    },
    body: JSON.stringify(payload),
  };
}

export const PASSTHROUGH_OPENAI_HEADERS = PASSTHROUGH_HEADERS;

export const openaiAdapter: ProviderAdapter = {
  id: "openai",

  resolveModel(canonical) {
    // OpenAI owns gpt-*, o-series reasoning models (o1/o3/o4/…), chatgpt-*,
    // and the legacy davinci-/babbage- fine-tunes. The o\d match covers
    // current (o1, o3, o4-mini) and future o-series releases.
    // Anything else: null (so the registry tries the next adapter).
    if (/^(gpt-|o\d|chatgpt-|davinci-|babbage-|ft:)/i.test(canonical)) return canonical;
    return null;
  },

  buildUpstream(req, apiKey) {
    return buildOpenAIUpstream(req, apiKey);
  },

  parseResponse(providerJson) {
    const usage = (providerJson.usage ?? {}) as OpenAIRawUsage;
    return {
      openaiJson: providerJson,
      usage: toNormalizedUsage(usage),
    };
  },

  streamHandling: {
    mode: "passthrough",
    observe(eventData) {
      if (eventData === "[DONE]") return null;
      try {
        const parsed = JSON.parse(eventData) as { usage?: OpenAIRawUsage };
        return parsed.usage ? toNormalizedUsage(parsed.usage) : null;
      } catch {
        return null;
      }
    },
  },
};

// ---------------------------------------------------------------------------
// Responses API (POST /v1/responses)
//
// OpenAI-only passthrough surface used by the dedicated responses route. The
// Responses API is NOT a superset of Chat Completions: its usage object uses
// input_tokens/output_tokens/total_tokens (not prompt_/completion_tokens) with
// nested *_details, so it needs its own normalizer. Streaming usage arrives
// only in the `response.completed` event (`event.response.usage`).
// ---------------------------------------------------------------------------

interface OpenAIResponsesUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  input_tokens_details?: {
    cached_tokens?: number;
  };
  output_tokens_details?: {
    reasoning_tokens?: number;
  };
}

export function normalizeResponsesUsage(u: OpenAIResponsesUsage): NormalizedUsage {
  const inputTokens = u.input_tokens ?? 0;
  const outputTokens = u.output_tokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    totalTokens: u.total_tokens ?? inputTokens + outputTokens,
    cachedInputTokens: u.input_tokens_details?.cached_tokens ?? 0,
    reasoningTokens: u.output_tokens_details?.reasoning_tokens ?? 0,
  };
}

// Build the upstream POST /v1/responses request. The body is forwarded
// verbatim (the Responses schema is the client's responsibility), minus the
// gateway-only `provider_options` envelope. No stream_options.include_usage
// injection — Responses always reports usage in the `response.completed` event.
export function buildResponsesUpstream(
  req: OpenAIShapedRequest,
  apiKey: string,
  forwardedHeaders: Record<string, string> = {},
): UpstreamRequest {
  const { provider_options: _drop, ...rest } = req;

  return {
    url: `${OPENAI_BASE}/responses`,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...forwardedHeaders,
    },
    body: JSON.stringify(rest),
  };
}

// Build an upstream request for a Responses sub-resource:
//   GET    /v1/responses/{id}            (retrieve / poll background responses)
//   POST   /v1/responses/{id}/cancel     (cancel a background response)
//   DELETE /v1/responses/{id}            (delete a stored response)
// These are stateless passthroughs with no request body; returns url + headers
// only (the shared UpstreamRequest carries a body, which doesn't apply here).
export function buildResponsesSubresourceUpstream(
  responseId: string,
  apiKey: string,
  forwardedHeaders: Record<string, string> = {},
  subpath = "",
): { url: string; headers: Record<string, string> } {
  return {
    url: `${OPENAI_BASE}/responses/${encodeURIComponent(responseId)}${subpath}`,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...forwardedHeaders,
    },
  };
}

// GET /v1/models — list available OpenAI models. No body; returns url + headers
// only (the shared UpstreamRequest type carries a body, which doesn't apply to
// a GET). The route forwards OpenAI's response verbatim.
export function buildModelsUpstream(
  apiKey: string,
  forwardedHeaders: Record<string, string> = {},
): { url: string; headers: Record<string, string> } {
  return {
    url: `${OPENAI_BASE}/models`,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...forwardedHeaders,
    },
  };
}
