import { anthropicAdapter } from "./anthropic.adapter";
import { openaiAdapter } from "./openai.adapter";
import type { ProviderAdapter, ProviderId } from "./types";

const ADAPTERS: ProviderAdapter[] = [openaiAdapter, anthropicAdapter];

export interface AdapterSelection {
  adapter: ProviderAdapter;
  providerModel: string;
}

// Parse an optional `provider/model` prefix. Returns the matched adapter and
// the stripped model name, or null if the prefix isn't a known provider id.
// Safe even if upstream model names contain a `/` (e.g. HuggingFace-style),
// since we only consume the prefix when it matches a registered adapter.
function parseNamespacedModel(
  model: string,
): { adapter: ProviderAdapter; providerModel: string } | null {
  const slash = model.indexOf("/");
  if (slash <= 0) return null;
  const prefix = model.slice(0, slash);
  const adapter = ADAPTERS.find((a) => a.id === prefix);
  if (!adapter) return null;
  return { adapter, providerModel: model.slice(slash + 1) };
}

export function selectAdapter(
  canonicalModel: string,
  override?: ProviderId,
): AdapterSelection | null {
  // Explicit `provider/model` prefix in the model field wins over inference.
  const namespaced = parseNamespacedModel(canonicalModel);
  if (namespaced) {
    // Honour the explicit override only if it agrees; otherwise the prefix
    // is the source of truth (it's more specific than `provider_options`).
    if (override && override !== namespaced.adapter.id) return null;
    return namespaced;
  }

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
