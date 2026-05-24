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
}

function toNormalizedUsage(u: OpenAIRawUsage): NormalizedUsage {
  return {
    inputTokens: u.prompt_tokens ?? 0,
    outputTokens: u.completion_tokens ?? 0,
    totalTokens: u.total_tokens ?? 0,
  };
}

export function buildOpenAIUpstream(
  req: OpenAIShapedRequest,
  apiKey: string,
  forwardedHeaders: Record<string, string> = {},
): UpstreamRequest {
  // Strip gateway-only envelope before forwarding.
  const { provider_options: _drop, ...rest } = req;
  return {
    url: `${OPENAI_BASE}/chat/completions`,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...forwardedHeaders,
    },
    body: JSON.stringify(rest),
  };
}

export const PASSTHROUGH_OPENAI_HEADERS = PASSTHROUGH_HEADERS;

export const openaiAdapter: ProviderAdapter = {
  id: "openai",

  resolveModel(canonical) {
    // OpenAI owns gpt-*, o1*, o3*, chatgpt-*, and a handful of named models.
    // Anything else: null (so the registry tries the next adapter).
    if (/^(gpt-|o1|o3|chatgpt-|davinci-|babbage-)/i.test(canonical)) return canonical;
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
