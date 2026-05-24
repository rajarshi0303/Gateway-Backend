import { resolveProviderForModel } from "../providers/registry";
import type { GatewayChatRequest, GatewayChatResponse } from "../providers/types";
import { getDecryptedProviderKey } from "./provider-keys.service";
import { logRequest } from "../logging/request-log";

export class MissingProviderKeyError extends Error {
  readonly provider: string;
  constructor(provider: string) {
    super(`No ${provider} API key configured for this organization.`);
    this.name = "MissingProviderKeyError";
    this.provider = provider;
  }
}

export interface RunChatParams extends GatewayChatRequest {
  orgId: string;
  userId: string | null;
  feature?: string;
}

export async function runChat(params: RunChatParams): Promise<GatewayChatResponse> {
  const provider = resolveProviderForModel(params.model);

  const apiKey = await getDecryptedProviderKey({
    orgId: params.orgId,
    provider: provider.name,
  });
  if (!apiKey) throw new MissingProviderKeyError(provider.name);

  const chatRequest: GatewayChatRequest = {
    model: params.model,
    messages: params.messages,
    temperature: params.temperature,
    maxOutputTokens: params.maxOutputTokens,
  };

  const t0 = Date.now();
  try {
    const result = await provider.chat(chatRequest, apiKey);

    await logRequest({
      orgId: params.orgId,
      userId: params.userId,
      provider: provider.name,
      model: params.model,
      feature: params.feature ?? null,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      totalTokens: result.usage.totalTokens,
      latencyMs: result.latencyMs,
      status: "ok",
    });

    return result;
  } catch (err) {
    const latencyMs = Date.now() - t0;
    await logRequest({
      orgId: params.orgId,
      userId: params.userId,
      provider: provider.name,
      model: params.model,
      feature: params.feature ?? null,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      latencyMs,
      status: "error",
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}
