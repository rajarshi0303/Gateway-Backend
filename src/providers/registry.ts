import { anthropicAdapter } from "./anthropic.adapter";
import { openaiAdapter } from "./openai.adapter";
import type { ProviderAdapter, ProviderId } from "./types";

const ADAPTERS: ProviderAdapter[] = [openaiAdapter, anthropicAdapter];

export interface AdapterSelection {
  adapter: ProviderAdapter;
  providerModel: string;
}

export function selectAdapter(
  canonicalModel: string,
  override?: ProviderId,
): AdapterSelection | null {
  if (override) {
    const adapter = ADAPTERS.find((a) => a.id === override);
    if (!adapter) return null;
    const providerModel = adapter.resolveModel(canonicalModel) ?? canonicalModel;
    return { adapter, providerModel };
  }

  for (const adapter of ADAPTERS) {
    const providerModel = adapter.resolveModel(canonicalModel);
    if (providerModel) return { adapter, providerModel };
  }
  return null;
}

export function getAdapter(id: ProviderId): ProviderAdapter | null {
  return ADAPTERS.find((a) => a.id === id) ?? null;
}
