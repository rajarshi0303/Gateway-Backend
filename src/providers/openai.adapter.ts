import type {
  NormalizedUsage,
  OpenAIShapedRequest,
  ProviderAdapter,
  UpstreamRequest,
} from "./types";

const OPENAI_BASE = "https://api.openai.com/v1";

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
    if (/^(gpt-|o\d|chatgpt-|davinci-|babbage-)/i.test(canonical)) return canonical;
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
