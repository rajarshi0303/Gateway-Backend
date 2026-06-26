# 04 — Providers & Adapters

## Purpose
Abstract each upstream provider behind a uniform `ProviderAdapter` so the route
code is provider-agnostic. An adapter owns: which models it claims, how to build
the upstream request, how to reshape the response into OpenAI form, and how to
handle streaming.

## Key files
- [src/providers/types.ts](../src/providers/types.ts) — the `ProviderAdapter` contract + shared types
- [src/providers/registry.ts](../src/providers/registry.ts) — `selectAdapter()`
- [src/providers/openai.adapter.ts](../src/providers/openai.adapter.ts) — passthrough adapter (+ Responses/Models helpers)
- [src/providers/anthropic.adapter.ts](../src/providers/anthropic.adapter.ts) — translate adapter

## The contract (`ProviderAdapter`)
```ts
id: ProviderId                                   // "openai" | "anthropic" | "google"
resolveModel(canonical): string | null          // claim a model name, or null
buildUpstream(req, apiKey): UpstreamRequest      // {url, headers, body} for fetch
parseResponse(json): { openaiJson, usage }       // non-streaming reshape + usage
streamHandling: { mode: "passthrough" | "translate", … }
```
`NormalizedUsage` carries `inputTokens`, `outputTokens`, `totalTokens`, optional
`cachedInputTokens` (prompt-cache hits, a **subset** of inputTokens),
`reasoningTokens` (hidden reasoning, a subset of outputTokens), and optional
`cacheCreation5mInputTokens` / `cacheCreation1hInputTokens` (Anthropic cache
*writes* by TTL — **not** part of inputTokens; billed at a premium). Pricing depends
on these (see [08-billing.md](08-billing.md)).

## Routing — `selectAdapter(model, override)`
Resolution order (registry.ts):
1. **Explicit `provider/model` prefix** in the model field (e.g.
   `anthropic/claude-...`). Wins over everything. If an `override` disagrees with
   the prefix, returns `null` (prefix is most specific).
2. **`provider_options` override** — a sole-key envelope (`{ anthropic: {…} }`)
   picks the provider; the adapter's `resolveModel` maps the name.
3. **First adapter whose `resolveModel(name)` claims it** — OpenAI claims
   `gpt-*`, `o\d*`, `chatgpt-*`, `davinci-*`, `babbage-*`; Anthropic claims
   `claude-*`.
Returns `{ adapter, providerModel }` or `null` (unknown model / unsupported
provider). `null` on the primary → preflight **400**; on a fallback target →
skip+log.

> `model: "auto"` is resolved to a concrete model **before** `selectAdapter` by
> the routing engine ([14-routing.md](14-routing.md)), which uses the model
> catalog (`src/routing/catalog.ts`) — a separate, routing-only metadata source.
> `selectAdapter` itself never sees `"auto"`.

## OpenAI adapter (passthrough)
- `buildUpstream`: strips the gateway-only `provider_options` envelope; for
  streaming requests injects `stream_options.include_usage: true` (unless the
  caller set it) so the final chunk carries usage. Auth via `Authorization:
  Bearer`.
- `parseResponse`: identity reshape; `toNormalizedUsage` reads
  `prompt_tokens`/`completion_tokens`/`*_details`.
- `streamHandling: passthrough` — `observe(data)` parses each event only to grab
  usage; raw bytes go to the client.
- Also exports `buildResponsesUpstream` + `normalizeResponsesUsage` (Responses
  API uses `input_tokens`/`output_tokens`) and `buildModelsUpstream`.

## Anthropic adapter (translate)
Translates OpenAI Chat Completions ⇄ Anthropic Messages API in both directions.
Auth via `x-api-key` + required `anthropic-version: 2023-06-01`.

### Request translation (OpenAI → Anthropic)
- **System messages** extracted out of `messages` into the top-level `system`
  string (Anthropic requires this; multiple system parts joined with `\n\n`).
- **Content parts**: text passes through; `image_url` → Anthropic `image` block
  (base64 data URLs and http(s) URLs both supported); unknown parts dropped.
- **Tools**: OpenAI `tools[].function` → Anthropic `tools[]` with `input_schema`;
  `tool_choice` mapped (`auto`/`required`→`any`/`none`/named-tool).
- **Assistant tool_calls** → `tool_use` blocks; **tool messages** → user-role
  `tool_result` blocks. A tool message's content may be a string or an **array**
  of content parts; array parts are translated to Anthropic shapes (text →
  `{type:"text"}`, `image_url` → `{type:"image", source}`) — a multimodal tool
  result is not forwarded raw. Malformed entries (empty id/name) are dropped to
  avoid opaque upstream 400s.
- `max_tokens` resolved from the caller's `max_tokens` **or** `max_completion_tokens`
  (OpenAI's current Chat Completions field), preferring `max_tokens`; **defaulted to
  4096** when neither is a positive number (Anthropic requires it; OpenAI doesn't).
  Same precedence as `requestedMaxOutputTokens` in `src/lib/cost-estimate.ts`, so the
  cost guardrail's estimate matches the cap actually sent upstream.
- `temperature` clamped to `[0,1]` (OpenAI allows `[0,2]`).
- `response_format: json_object/json_schema` has no native equivalent →
  best-effort system-prompt instruction appended.
- **Empty messages → `ProviderValidationError`** (→ 400) rather than forwarding.
- `provider_options.anthropic` allows an **allowlisted** set of Anthropic-only
  fields (`thinking`, `top_k`, `metadata`, `service_tier`, `cache_control`, …);
  keys that overlap translated fields (model/messages/system/tools…) are
  excluded so callers can't clobber them.

### Response translation (Anthropic → OpenAI)
- Text blocks concatenated into `choices[0].message.content`; `tool_use` blocks →
  OpenAI `tool_calls`; `thinking` blocks dropped from the OpenAI view.
- `stop_reason` mapped: `max_tokens`→`length`, `tool_use`→`tool_calls`,
  `refusal`→`content_filter`, others→`stop`.
- **Usage normalization**: Anthropic reports `cache_read_input_tokens`
  *separately*; the adapter **folds it into `inputTokens`** so the
  `cachedInputTokens ⊆ inputTokens` contract holds (same as OpenAI) and
  `SUM(input_tokens)` means the same across providers. `cache_creation` (cache
  *writes*) is tracked **separately** by TTL (`cacheCreation5m/1hInputTokens`) —
  not folded into inputTokens — and billed at the write premium (1.25× 5m, 2× 1h).

### Streaming translation (Anthropic SSE → OpenAI SSE)
`createAnthropicStreamTranslator()` is a stateful per-request machine:
- `message_start` → emit `{role:"assistant"}` delta, capture id/model/usage.
- `content_block_start` (tool_use) → assign an OpenAI `tool_calls[].index`
  (block-index → tool-index map); text/thinking tracked per block.
- `content_block_delta` → `text_delta`→content delta; `input_json_delta`→tool
  `arguments` delta; `thinking_delta` dropped.
- `message_delta` → emits `finish_reason` only on the event with a non-null
  `stop_reason` (avoids closing the stream early).
- `message_stop` → emits a final usage-only chunk (OpenAI `include_usage` shape)
  then `data: [DONE]`.
- `error` → synthetic `event: error` + `[DONE]`, and returns `{error}` so the log
  row flips to `status:"error"`.

## Adding a provider
1. Add the id to the `ProviderId` union in `types.ts`.
2. Implement `ProviderAdapter`; register in the `ADAPTERS` array in `registry.ts`.
3. `buildUpstream` must strip `provider_options` and any gateway-only fields
   (e.g. `metadata` for non-OpenAI).
4. Use `passthrough` if upstream SSE already matches OpenAI, else `translate`
   with stateful per-request translators.
5. Add a pricing table entry ([08-billing.md](08-billing.md)) and widen the
   `provider_keys` CHECK constraint via a new migration.

## Dependencies / gotchas
- `google` is in the `ProviderId` union but has **no adapter** — selecting it
  returns null (skip/preflight).
- The Anthropic translator is **stateful** — one per request, never shared.
- `created` timestamps in translated responses use `Date.now()` (gateway clock),
  not the provider's.
