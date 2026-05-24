import { openaiProvider } from "./openai.provider";
import type { GatewayProvider, ProviderName } from "./types";

const providers: Record<ProviderName, GatewayProvider> = {
  openai: openaiProvider,
};

export function getProvider(name: ProviderName): GatewayProvider {
  return providers[name];
}

// Route a model id to its provider. Extend with new prefixes as providers are added.
export function resolveProviderForModel(model: string): GatewayProvider {
  const id = model.toLowerCase();
  if (id.startsWith("gpt-") || id.startsWith("o1") || id.startsWith("o3") || id.startsWith("o4")) {
    return openaiProvider;
  }
  throw new UnknownModelError(model);
}

export class UnknownModelError extends Error {
  readonly model: string;
  constructor(model: string) {
    super(`Unknown model: ${model}`);
    this.name = "UnknownModelError";
    this.model = model;
  }
}
