import {
  ProviderValidationError,
  type NormalizedUsage,
  type OpenAIShapedRequest,
  type ProviderAdapter,
  type StreamTranslator,
  type UpstreamRequest,
} from "./types";

// Anthropic Messages API. Auth via `x-api-key`; `anthropic-version` is required.
// Docs: https://docs.anthropic.com/en/api/messages
const ANTHROPIC_BASE = "https://api.anthropic.com/v1";
const ANTHROPIC_VERSION = "2023-06-01";

// Anthropic requires max_tokens; OpenAI does not. Pick a sane default that
// won't truncate normal completions but doesn't blow past per-model caps.
const DEFAULT_MAX_TOKENS = 4096;

// Resolve the caller's requested output-token cap. Anthropic's Messages API only
// understands `max_tokens`, but OpenAI-shaped clients may send EITHER `max_tokens`
// (legacy) or `max_completion_tokens` (the current Chat Completions field) — so we
// accept both and fall back to the default. Precedence (max_tokens first, then
// max_completion_tokens) mirrors requestedMaxOutputTokens in src/lib/cost-estimate.ts
// so the cost guardrail's estimate and the request we actually send never diverge.
function resolveMaxTokens(req: OpenAIShapedRequest): number {
  const explicit = req.max_tokens;
  if (typeof explicit === "number" && explicit > 0) return explicit;
  const completion = req.max_completion_tokens;
  if (typeof completion === "number" && completion > 0) return completion;
  return DEFAULT_MAX_TOKENS;
}

// ---------------------------------------------------------------------------
// Type shapes (loosely typed — we trust the upstream JSON at runtime)
// ---------------------------------------------------------------------------

interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  // Per-TTL breakdown of cache_creation_input_tokens. Present when the request
  // used prompt caching; 5m writes bill at 1.25x input, 1h writes at 2x.
  cache_creation?: {
    ephemeral_5m_input_tokens?: number;
    ephemeral_1h_input_tokens?: number;
  };
}

// Split cache-write tokens into the 5m / 1h TTL buckets pricing needs. Prefer
// the detailed `cache_creation` breakdown; if only the aggregate
// cache_creation_input_tokens is present, attribute it to the 5m bucket (the
// default TTL), so the common case is exact and the fallback never overcharges.
function splitCacheCreation(u: AnthropicUsage | undefined): {
  fiveMin: number;
  oneHour: number;
} {
  const detailed = u?.cache_creation;
  if (detailed) {
    return {
      fiveMin: detailed.ephemeral_5m_input_tokens ?? 0,
      oneHour: detailed.ephemeral_1h_input_tokens ?? 0,
    };
  }
  return { fiveMin: u?.cache_creation_input_tokens ?? 0, oneHour: 0 };
}

interface AnthropicContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  thinking?: string;
}

interface AnthropicMessageResponse {
  id?: string;
  model?: string;
  content?: AnthropicContentBlock[];
  stop_reason?: string | null;
  usage?: AnthropicUsage;
}

interface OpenAIToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: unknown;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
  name?: string;
}

// ---------------------------------------------------------------------------
// Request translation: OpenAI → Anthropic
// ---------------------------------------------------------------------------

function translateContentPart(part: unknown): unknown | null {
  if (typeof part === "string") {
    return { type: "text", text: part };
  }
  if (!part || typeof part !== "object") return null;
  const p = part as Record<string, unknown>;
  const type = p.type;

  if (type === "text" && typeof p.text === "string") {
    return { type: "text", text: p.text };
  }

  if (type === "image_url") {
    const imageUrl = p.image_url as { url?: string } | string | undefined;
    const url = typeof imageUrl === "string" ? imageUrl : imageUrl?.url;
    if (typeof url !== "string") return null;

    // data:image/png;base64,iVBOR...
    const dataMatch = /^data:([^;]+);base64,(.+)$/i.exec(url);
    if (dataMatch) {
      return {
        type: "image",
        source: { type: "base64", media_type: dataMatch[1], data: dataMatch[2] },
      };
    }
    // http(s) URL — Anthropic supports url-sourced images.
    if (/^https?:\/\//i.test(url)) {
      return { type: "image", source: { type: "url", url } };
    }
    return null;
  }

  // Unknown content part — drop silently.
  return null;
}

function translateContent(content: unknown): unknown[] | string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return [];
  const out: unknown[] = [];
  for (const part of content) {
    const block = translateContentPart(part);
    if (block) out.push(block);
  }
  return out;
}

function translateAssistantMessage(msg: OpenAIMessage): unknown {
  const blocks: unknown[] = [];

  // Text content first (when present).
  if (typeof msg.content === "string" && msg.content.length > 0) {
    blocks.push({ type: "text", text: msg.content });
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      const b = translateContentPart(part);
      if (b) blocks.push(b);
    }
  }

  // Then tool_use blocks reconstructed from OpenAI tool_calls.
  if (Array.isArray(msg.tool_calls)) {
    for (const call of msg.tool_calls) {
      if (call?.type !== "function" || !call.function) continue;
      // Anthropic rejects tool_use blocks with empty id or name. Drop
      // malformed entries rather than forwarding empty strings that would
      // produce a confusing 400 from the upstream.
      if (!call.id || !call.function.name) continue;
      let input: unknown = {};
      try {
        input = call.function.arguments ? JSON.parse(call.function.arguments) : {};
      } catch {
        // Anthropic requires `input` to be an object; if the model emitted
        // unparseable JSON, wrap it so the round-trip doesn't 400.
        input = { _raw: call.function.arguments };
      }
      blocks.push({
        type: "tool_use",
        id: call.id,
        name: call.function.name,
        input,
      });
    }
  }

  return { role: "assistant", content: blocks };
}

function translateToolResultMessage(msg: OpenAIMessage): unknown | null {
  // OpenAI `tool` messages map to Anthropic user-role messages carrying a
  // tool_result block. Content can be a string or an array of content parts.
  // Array parts MUST be translated to Anthropic shapes (text → {type:"text"},
  // image_url → {type:"image", source}) — forwarding raw OpenAI `image_url`
  // parts inside tool_result.content makes Anthropic 400. Strings pass through.
  // Anthropic requires a non-empty tool_use_id; skip the message if absent
  // rather than forwarding "" and getting an opaque upstream 400.
  if (!msg.tool_call_id) return null;
  const content =
    typeof msg.content === "string"
      ? msg.content
      : Array.isArray(msg.content)
      ? translateContent(msg.content)
      : "";
  return {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: msg.tool_call_id, content },
    ],
  };
}

function extractSystemAndMessages(rawMessages: unknown): {
  system: string | undefined;
  messages: unknown[];
} {
  if (!Array.isArray(rawMessages)) return { system: undefined, messages: [] };

  const systemParts: string[] = [];
  const messages: unknown[] = [];

  for (const raw of rawMessages) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as OpenAIMessage;

    if (m.role === "system") {
      if (typeof m.content === "string") {
        systemParts.push(m.content);
      } else if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if (p && typeof p === "object" && (p as { type?: string }).type === "text") {
            const t = (p as { text?: string }).text;
            if (typeof t === "string") systemParts.push(t);
          }
        }
      }
      continue;
    }

    if (m.role === "tool") {
      const toolMsg = translateToolResultMessage(m);
      if (toolMsg) messages.push(toolMsg);
      continue;
    }

    if (m.role === "assistant") {
      messages.push(translateAssistantMessage(m));
      continue;
    }

    // user
    messages.push({ role: "user", content: translateContent(m.content) });
  }

  return {
    system: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    messages,
  };
}

function translateTools(tools: unknown): unknown[] | undefined {
  if (!Array.isArray(tools)) return undefined;
  const out: unknown[] = [];
  for (const t of tools) {
    if (!t || typeof t !== "object") continue;
    const tt = t as { type?: string; function?: { name?: string; description?: string; parameters?: unknown } };
    if (tt.type !== "function" || !tt.function?.name) continue;
    out.push({
      name: tt.function.name,
      description: tt.function.description,
      input_schema: tt.function.parameters ?? { type: "object", properties: {} },
    });
  }
  return out.length > 0 ? out : undefined;
}

function translateToolChoice(choice: unknown): unknown | undefined {
  if (choice == null) return undefined;
  if (choice === "auto") return { type: "auto" };
  if (choice === "required") return { type: "any" };
  if (choice === "none") return { type: "none" };
  if (typeof choice === "object") {
    const c = choice as { type?: string; function?: { name?: string } };
    if (c.type === "function" && c.function?.name) {
      return { type: "tool", name: c.function.name };
    }
  }
  return undefined;
}

function normalizeStopSequences(stop: unknown): string[] | undefined {
  if (typeof stop === "string") return [stop];
  if (Array.isArray(stop)) {
    const filtered = stop.filter((s): s is string => typeof s === "string");
    return filtered.length > 0 ? filtered : undefined;
  }
  return undefined;
}

function translateRequest(req: OpenAIShapedRequest): Record<string, unknown> {
  const { system, messages } = extractSystemAndMessages(req.messages);

  // Anthropic requires at least one user or assistant message — system-only
  // requests are rejected. Catch this at the gateway with a clear message
  // instead of forwarding and surfacing Anthropic's terse 400.
  if (messages.length === 0) {
    throw new ProviderValidationError(
      "At least one user or assistant message is required (system-only messages are not supported by Anthropic).",
    );
  }

  // response_format: {type:"json_object"} has no direct Anthropic equivalent.
  // Best-effort: append an instruction to the system prompt.
  let finalSystem = system;
  const rf = req.response_format as { type?: string } | undefined;
  if (rf?.type === "json_object" || rf?.type === "json_schema") {
    const hint = "Respond with valid JSON only. Do not include any text outside the JSON.";
    finalSystem = finalSystem ? `${finalSystem}\n\n${hint}` : hint;
  }

  const tools = translateTools(req.tools);
  const toolChoice = tools ? translateToolChoice(req.tool_choice) : undefined;

  const anthropicReq: Record<string, unknown> = {
    model: req.model,
    messages,
    max_tokens: resolveMaxTokens(req),
  };

  if (finalSystem) anthropicReq.system = finalSystem;
  // OpenAI's temperature range is [0, 2]; Anthropic's is [0, 1]. Clamp so that
  // an OpenAI-shaped client doesn't get a confusing 400 from the upstream.
  // Drop non-finite values silently rather than forwarding NaN/Infinity.
  if (typeof req.temperature === "number" && Number.isFinite(req.temperature)) {
    anthropicReq.temperature = Math.min(Math.max(req.temperature, 0), 1);
  }
  if (typeof req.top_p === "number") anthropicReq.top_p = req.top_p;
  const stopSequences = normalizeStopSequences(req.stop);
  if (stopSequences) anthropicReq.stop_sequences = stopSequences;
  if (req.stream === true) anthropicReq.stream = true;
  if (tools) anthropicReq.tools = tools;
  if (toolChoice) anthropicReq.tool_choice = toolChoice;

  // Pass-through for Anthropic-specific extensions only — keys that don't
  // exist in the OpenAI Chat Completions shape but are valid on the Messages
  // API. Blocking everything else prevents callers from accidentally (or
  // deliberately) clobbering gateway-translated fields like model / messages /
  // max_tokens / system / tools via provider_options.
  const anthropicOpts = req.provider_options?.anthropic;
  if (anthropicOpts && typeof anthropicOpts === "object") {
    for (const [k, v] of Object.entries(anthropicOpts)) {
      if (v === undefined) continue;
      if (!ANTHROPIC_PASSTHROUGH_KEYS.has(k)) continue;
      anthropicReq[k] = v;
    }
  }

  return anthropicReq;
}

// Anthropic-only request fields users can set via provider_options.anthropic.
// Add a key here only after confirming it's a valid top-level Messages API
// field that has no OpenAI-shape equivalent. Keys that overlap with the
// translated body (model, messages, max_tokens, system, tools, etc.) are
// deliberately excluded.
const ANTHROPIC_PASSTHROUGH_KEYS = new Set<string>([
  "thinking",
  "top_k",
  "metadata",
  "service_tier",
  "container",
  "inference_geo",
  "output_config",
  "cache_control",
]);

// ---------------------------------------------------------------------------
// Response translation: Anthropic → OpenAI
// ---------------------------------------------------------------------------

// Anthropic stop_reason values (docs): end_turn, max_tokens, stop_sequence,
// tool_use, pause_turn, refusal. Unknown/null also folds to "stop" so OpenAI
// clients always see a non-null finish_reason.
//   - refusal → content_filter: streaming classifier intervened for a policy
//     violation. OpenAI's content_filter is the semantic equivalent.
//   - pause_turn → stop: long-running turn paused. OpenAI shape has no resume
//     concept; the caller would need to issue a new request to continue.
function mapStopReason(reason: string | null | undefined): string {
  switch (reason) {
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    case "end_turn":
    case "stop_sequence":
    case "pause_turn":
    default:
      return "stop";
  }
}

function toNormalizedUsage(u: AnthropicUsage | undefined): NormalizedUsage {
  // Anthropic reports cache_read_input_tokens SEPARATELY from input_tokens
  // (input_tokens is the fresh, non-cached portion). The NormalizedUsage
  // contract — matching OpenAI — is that cachedInputTokens is a SUBSET of
  // inputTokens. So fold the cache reads into inputTokens here; pricing splits
  // them back out at the cache-read rate. This keeps input_tokens comparable
  // across providers ("total input, cached included") so SUM(input_tokens)
  // means the same thing for OpenAI and Anthropic rows.
  const cacheRead = u?.cache_read_input_tokens ?? 0;
  const inputTokens = (u?.input_tokens ?? 0) + cacheRead;
  const outputTokens = u?.output_tokens ?? 0;
  const { fiveMin, oneHour } = splitCacheCreation(u);
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    // Only cache *reads* are the billable subset folded into inputTokens (at the
    // discount rate); cache *creation* is premium-priced and tracked separately.
    cachedInputTokens: cacheRead,
    // Anthropic doesn't separately report thinking tokens in usage today;
    // they're billed within output_tokens.
    reasoningTokens: 0,
    // Cache-write tokens by TTL — billed at a premium over input (see pricing.ts).
    cacheCreation5mInputTokens: fiveMin,
    cacheCreation1hInputTokens: oneHour,
  };
}

function translateResponse(json: AnthropicMessageResponse): {
  openaiJson: Record<string, unknown>;
  usage: NormalizedUsage;
} {
  const blocks = Array.isArray(json.content) ? json.content : [];

  // Concatenate all text blocks into the single OpenAI `content` string.
  const textParts: string[] = [];
  const toolCalls: OpenAIToolCall[] = [];
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else if (block.type === "tool_use") {
      // Anthropic always populates id/name on tool_use blocks; if a malformed
      // response somehow omits them, skip rather than emit an empty tool_call
      // that the OpenAI SDK would surface as a corrupt completion.
      if (!block.id || !block.name) continue;
      toolCalls.push({
        id: block.id,
        type: "function",
        function: {
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
    // `thinking` blocks are intentionally dropped from the OpenAI view.
  }

  const message: Record<string, unknown> = {
    role: "assistant",
    content: textParts.length > 0 ? textParts.join("") : null,
  };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  const usage = toNormalizedUsage(json.usage);

  const openaiJson: Record<string, unknown> = {
    id: json.id ?? "",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: json.model ?? "",
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapStopReason(json.stop_reason ?? null),
      },
    ],
    usage: {
      prompt_tokens: usage.inputTokens,
      completion_tokens: usage.outputTokens,
      total_tokens: usage.totalTokens,
      prompt_tokens_details: { cached_tokens: usage.cachedInputTokens ?? 0 },
    },
  };

  return { openaiJson, usage };
}

// ---------------------------------------------------------------------------
// Streaming translation: Anthropic SSE → OpenAI SSE
// ---------------------------------------------------------------------------

interface BlockState {
  type: "text" | "tool_use" | "thinking" | "other";
  openaiToolIndex?: number;
}

function sseChunk(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function createAnthropicStreamTranslator(): StreamTranslator {
  let id = "";
  let model = "";
  let created = 0;
  let roleEmitted = false;
  const blocks = new Map<number, BlockState>();
  let nextToolIndex = 0;
  let promptTokens = 0;
  let cachedTokens = 0;
  let completionTokens = 0;
  let cacheCreate5m = 0;
  let cacheCreate1h = 0;

  function baseChunk(delta: Record<string, unknown>, finish: string | null): Record<string, unknown> {
    return {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    };
  }

  return {
    translate(eventData) {
      if (eventData === "[DONE]") return { chunks: [] };

      let event: Record<string, unknown>;
      try {
        event = JSON.parse(eventData) as Record<string, unknown>;
      } catch {
        return { chunks: [] };
      }

      const type = event.type as string | undefined;
      const chunks: string[] = [];

      switch (type) {
        case "message_start": {
          const msg = (event.message ?? {}) as AnthropicMessageResponse;
          id = msg.id ?? id;
          model = msg.model ?? model;
          created = Math.floor(Date.now() / 1000);
          const u = msg.usage;
          if (u) {
            promptTokens = u.input_tokens ?? promptTokens;
            cachedTokens = u.cache_read_input_tokens ?? cachedTokens;
            // Cache writes are fixed at prompt-processing time (message_start);
            // capture the per-TTL split for premium-rate billing.
            const { fiveMin, oneHour } = splitCacheCreation(u);
            cacheCreate5m = fiveMin;
            cacheCreate1h = oneHour;
            // message_start carries an initial output_tokens (usually 1-ish);
            // overwrite from message_delta later.
            completionTokens = u.output_tokens ?? completionTokens;
          }
          if (!roleEmitted) {
            chunks.push(sseChunk(baseChunk({ role: "assistant" }, null)));
            roleEmitted = true;
          }
          return { chunks };
        }

        case "content_block_start": {
          const index = typeof event.index === "number" ? event.index : -1;
          const block = (event.content_block ?? {}) as AnthropicContentBlock;
          if (block.type === "tool_use") {
            // Anthropic always populates id/name on tool_use; drop the block
            // (and any subsequent input_json_delta — see the delta handler's
            // openaiToolIndex check) if either is missing rather than emitting
            // a corrupt tool_call with empty fields.
            if (!block.id || !block.name) {
              blocks.set(index, { type: "other" });
            } else {
              const toolIndex = nextToolIndex++;
              blocks.set(index, { type: "tool_use", openaiToolIndex: toolIndex });
              chunks.push(
                sseChunk(
                  baseChunk(
                    {
                      tool_calls: [
                        {
                          index: toolIndex,
                          id: block.id,
                          type: "function",
                          function: { name: block.name, arguments: "" },
                        },
                      ],
                    },
                    null,
                  ),
                ),
              );
            }
          } else if (block.type === "text") {
            blocks.set(index, { type: "text" });
          } else if (block.type === "thinking") {
            blocks.set(index, { type: "thinking" });
          } else {
            blocks.set(index, { type: "other" });
          }
          return { chunks };
        }

        case "content_block_delta": {
          const index = typeof event.index === "number" ? event.index : -1;
          const delta = (event.delta ?? {}) as { type?: string; text?: string; partial_json?: string };
          const state = blocks.get(index);

          if (delta.type === "text_delta" && typeof delta.text === "string") {
            chunks.push(sseChunk(baseChunk({ content: delta.text }, null)));
          } else if (
            delta.type === "input_json_delta" &&
            typeof delta.partial_json === "string" &&
            state?.openaiToolIndex !== undefined
          ) {
            chunks.push(
              sseChunk(
                baseChunk(
                  {
                    tool_calls: [
                      {
                        index: state.openaiToolIndex,
                        function: { arguments: delta.partial_json },
                      },
                    ],
                  },
                  null,
                ),
              ),
            );
          }
          // thinking_delta and unknown deltas drop silently.
          return { chunks };
        }

        case "content_block_stop":
          return { chunks: [] };

        case "message_delta": {
          const delta = (event.delta ?? {}) as { stop_reason?: string | null };
          const u = (event.usage ?? {}) as AnthropicUsage;
          // usage on message_delta is cumulative per the streaming spec.
          if (typeof u.output_tokens === "number") completionTokens = u.output_tokens;
          // The spec permits "one or more message_delta events". Only the one
          // that carries a non-null stop_reason terminates the choice — earlier
          // ones (usage-only) must not emit a finish_reason chunk, otherwise an
          // OpenAI SDK consumer may close the stream early.
          if (delta.stop_reason != null) {
            chunks.push(sseChunk(baseChunk({}, mapStopReason(delta.stop_reason))));
          }
          return { chunks };
        }

        case "message_stop": {
          // Emit a final usage-only chunk (mirrors OpenAI's `include_usage` shape),
          // then the terminal [DONE]. Clients SDKs (incl. OpenAI's) rely on the
          // [DONE] sentinel to close the stream.
          // promptTokens is Anthropic's fresh input; cachedTokens is the
          // separately-reported cache read. OpenAI's contract is that
          // prompt_tokens INCLUDES the cached subset, so report the total and
          // expose cached_tokens as the subset — matching toNormalizedUsage.
          const totalInput = promptTokens + cachedTokens;
          const usagePayload = {
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [],
            usage: {
              prompt_tokens: totalInput,
              completion_tokens: completionTokens,
              total_tokens: totalInput + completionTokens,
              prompt_tokens_details: { cached_tokens: cachedTokens },
            },
          };
          chunks.push(sseChunk(usagePayload));
          chunks.push(`data: [DONE]\n\n`);
          const usage: NormalizedUsage = {
            inputTokens: totalInput,
            outputTokens: completionTokens,
            totalTokens: totalInput + completionTokens,
            cachedInputTokens: cachedTokens,
            reasoningTokens: 0,
            cacheCreation5mInputTokens: cacheCreate5m,
            cacheCreation1hInputTokens: cacheCreate1h,
          };
          return { chunks, usage };
        }

        case "error": {
          // Anthropic mid-stream error. Surface as a synthetic SSE error event
          // so the OpenAI SDK can fail loudly rather than silently truncating,
          // AND return the error to the route so the request_logs row is
          // marked status="error" instead of being silently counted as ok.
          const err = (event.error ?? {}) as { type?: string; message?: string };
          const message = err.message ?? "anthropic stream error";
          const type = err.type ?? "upstream_error";
          chunks.push(
            `event: error\ndata: ${JSON.stringify({ error: { message, type } })}\n\n`,
          );
          chunks.push(`data: [DONE]\n\n`);
          return { chunks, error: { message, type } };
        }

        case "ping":
        default:
          return { chunks: [] };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Adapter export
// ---------------------------------------------------------------------------

export const anthropicAdapter: ProviderAdapter = {
  id: "anthropic",

  resolveModel(canonical) {
    return /^claude-/i.test(canonical) ? canonical : null;
  },

  buildUpstream(req: OpenAIShapedRequest, apiKey: string): UpstreamRequest {
    const body = translateRequest(req);
    return {
      url: `${ANTHROPIC_BASE}/messages`,
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    };
  },

  parseResponse(providerJson) {
    return translateResponse(providerJson as AnthropicMessageResponse);
  },

  streamHandling: {
    mode: "translate",
    createTranslator: createAnthropicStreamTranslator,
  },
};
