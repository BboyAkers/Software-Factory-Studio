import { createStore, useStore } from '../api/state';
import type {
  Agent,
  BuiltInModelProviderId,
  CustomProviderApiFormat,
  CustomProviderConfig,
  Integration,
  ModelId,
} from '../contracts';

export type { BuiltInModelProviderId, CustomProviderApiFormat, CustomProviderConfig };

export type ModelProviderId = BuiltInModelProviderId | (string & {});

export const PROVIDER_ORDER: readonly BuiltInModelProviderId[] = ['anthropic', 'openai', 'google'];

const RESERVED_INTEGRATION_IDS = new Set([
  'anthropic',
  'openai',
  'google',
  'github',
  'slack',
  'semgrep',
  'sentry',
  'datadog',
]);

export function isBuiltInProvider(id: string): id is BuiltInModelProviderId {
  return id === 'anthropic' || id === 'openai' || id === 'google';
}

export const API_FORMAT_META: Record<
  CustomProviderApiFormat,
  {
    label: string;
    shortLabel: string;
    defaultPlaceholderUrl: string;
    endpointHint: string;
  }
> = {
  'openai-compatible': {
    label: 'OpenAI-compatible (/chat/completions)',
    shortLabel: 'OpenAI-compatible',
    defaultPlaceholderUrl: 'https://openrouter.ai/api/v1',
    endpointHint: 'Calls GET {baseUrl}/models and POST {baseUrl}/chat/completions.',
  },
  'anthropic-compatible': {
    label: 'Anthropic-compatible (/messages)',
    shortLabel: 'Anthropic-compatible',
    defaultPlaceholderUrl: 'https://api.anthropic.com/v1',
    endpointHint: 'Calls GET {baseUrl}/models and POST {baseUrl}/messages.',
  },
  'google-compatible': {
    label: 'Google Gemini-compatible (:generateContent)',
    shortLabel: 'Gemini-compatible',
    defaultPlaceholderUrl: 'https://generativelanguage.googleapis.com/v1beta',
    endpointHint: 'Calls GET {baseUrl}/models and POST {baseUrl}/models/{model}:generateContent.',
  },
};

export interface ProviderMeta {
  id: ModelProviderId;
  name: string;
  modelLabel: string;
  keyPrefix: string;
  placeholder: string;
  isCustom?: boolean;
  apiFormat?: CustomProviderApiFormat;
  baseUrl?: string;
  requiresApiKey?: boolean;
}

export const PROVIDER_META: Record<BuiltInModelProviderId, ProviderMeta> = {
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic',
    modelLabel: 'Claude',
    keyPrefix: 'sk-ant-',
    placeholder: 'sk-ant-...',
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    modelLabel: 'GPT-4o & o3',
    keyPrefix: 'sk-proj-',
    placeholder: 'sk-proj-...',
  },
  google: {
    id: 'google',
    name: 'Google Gemini',
    modelLabel: 'Gemini 2.5',
    keyPrefix: 'AIza',
    placeholder: 'AIza...',
  },
};

export function getProviderMeta(
  id: ModelProviderId,
  customProviders?: readonly CustomProviderConfig[],
): ProviderMeta {
  if (isBuiltInProvider(id)) {
    return PROVIDER_META[id];
  }
  const custom = customProviders?.find((c) => c.id === id);
  if (custom) {
    return {
      id: custom.id,
      name: custom.name,
      modelLabel: custom.modelLabel,
      keyPrefix: '',
      placeholder: custom.requiresApiKey ? 'Paste API key...' : 'Optional API key (leave blank if local)',
      isCustom: true,
      apiFormat: custom.apiFormat,
      baseUrl: custom.baseUrl,
      requiresApiKey: custom.requiresApiKey,
    };
  }
  return {
    id,
    name: id,
    modelLabel: 'Custom models',
    keyPrefix: '',
    placeholder: 'Paste API key...',
    isCustom: true,
  };
}

export function catalogModelForApiFormat(apiFormat: CustomProviderApiFormat): ModelId {
  switch (apiFormat) {
    case 'anthropic-compatible':
      return 'anthropic/claude-sonnet';
    case 'google-compatible':
      return 'google/gemini-2.5-pro';
    case 'openai-compatible':
    default:
      return 'openai/gpt-4o';
  }
}

export function normalizeCustomBaseUrl(rawUrl: string): string {
  let cleaned = rawUrl.trim().replace(/\/+$/, '');
  cleaned = cleaned.replace(/\/chat\/completions$/i, '');
  cleaned = cleaned.replace(/\/messages$/i, '');
  cleaned = cleaned.replace(/\/models$/i, '');
  return cleaned.replace(/\/+$/, '');
}

export function slugifyProviderId(name: string, existingIds: readonly string[] = []): string {
  const baseSlug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36)
    .replace(/-+$/, '');

  let candidate = baseSlug.length >= 2 ? baseSlug : `custom-${baseSlug || 'provider'}`;
  if (RESERVED_INTEGRATION_IDS.has(candidate)) {
    candidate = `custom-${candidate}`;
  }

  const taken = new Set([...RESERVED_INTEGRATION_IDS, ...existingIds]);
  if (!taken.has(candidate)) return candidate;

  let suffix = 2;
  while (taken.has(`${candidate}-${suffix}`)) {
    suffix += 1;
  }
  return `${candidate}-${suffix}`;
}

export function shortLabelForModel(rawModelId: string): string {
  const trimmed = rawModelId.trim().replace(/^models\//, '');
  const leaf = trimmed.includes('/') ? trimmed.slice(trimmed.lastIndexOf('/') + 1) : trimmed;
  const compact = leaf.replace(/-(instruct|preview|latest|chat)$/i, '');
  if (compact.length <= 16) return compact;
  return `${compact.slice(0, 15)}…`;
}

export function parseModelInputList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\n,]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 12) break;
  }
  return out;
}

export interface ProviderModelOption {
  /** Unique option identifier within the provider catalog */
  id: string;
  /** Underlying v1 contract ModelId used when persisting to AgentConfigSchema */
  catalogModelId: ModelId;
  /** Provider that serves this model */
  provider: ModelProviderId;
  /** Concise label shown in the segmented pill control on AgentCard */
  shortLabel: string;
  /** Full human-readable model name */
  displayName: string;
  /** Pinned release version string displayed under the model selector */
  pinnedModel: string;
  /** Capability tier for automatic specialist role assignment */
  tier: 'flagship' | 'balanced' | 'specialized' | 'fast';
}

const TIER_SEQUENCE: readonly ProviderModelOption['tier'][] = [
  'flagship',
  'balanced',
  'specialized',
  'fast',
];

export function buildCustomProviderModels(
  providerId: string,
  apiFormat: CustomProviderApiFormat,
  rawModels: readonly string[],
): ProviderModelOption[] {
  const cleaned = rawModels
    .map((m) => m.trim())
    .filter((m, idx, arr) => m.length > 0 && arr.indexOf(m) === idx)
    .slice(0, 12);

  const effective = cleaned.length > 0 ? cleaned : ['default-model'];
  const catalogModelId = catalogModelForApiFormat(apiFormat);

  return effective.map((rawId, idx): ProviderModelOption => {
    const tier: ProviderModelOption['tier'] =
      effective.length === 1
        ? 'balanced'
        : idx === effective.length - 1 && effective.length >= 2
          ? 'fast'
          : (TIER_SEQUENCE[idx] ?? 'balanced');
    return {
      id: `${providerId}/${rawId}`,
      catalogModelId,
      provider: providerId,
      shortLabel: shortLabelForModel(rawId),
      displayName: rawId,
      pinnedModel: rawId,
      tier,
    };
  });
}

export const PROVIDER_MODELS: Record<BuiltInModelProviderId, readonly ProviderModelOption[]> = {
  anthropic: [
    {
      id: 'anthropic/claude-opus',
      catalogModelId: 'anthropic/claude-opus',
      provider: 'anthropic',
      shortLabel: 'Opus',
      displayName: 'Claude Opus 4.1',
      pinnedModel: 'claude-opus-4-1-20250805',
      tier: 'flagship',
    },
    {
      id: 'anthropic/claude-sonnet',
      catalogModelId: 'anthropic/claude-sonnet',
      provider: 'anthropic',
      shortLabel: 'Sonnet',
      displayName: 'Claude Sonnet 4',
      pinnedModel: 'claude-sonnet-4-20250514',
      tier: 'balanced',
    },
    {
      id: 'anthropic/claude-sonnet-3-7',
      catalogModelId: 'anthropic/claude-sonnet',
      provider: 'anthropic',
      shortLabel: 'Sonnet 3.7',
      displayName: 'Claude 3.7 Sonnet',
      pinnedModel: 'claude-3-7-sonnet-20250219',
      tier: 'specialized',
    },
    {
      id: 'anthropic/claude-haiku',
      catalogModelId: 'anthropic/claude-haiku',
      provider: 'anthropic',
      shortLabel: 'Haiku',
      displayName: 'Claude 3.5 Haiku',
      pinnedModel: 'claude-3-5-haiku-20241022',
      tier: 'fast',
    },
  ],
  openai: [
    {
      id: 'openai/o3',
      catalogModelId: 'openai/gpt-4o',
      provider: 'openai',
      shortLabel: 'o3',
      displayName: 'OpenAI o3',
      pinnedModel: 'o3-2025-04-16',
      tier: 'flagship',
    },
    {
      id: 'openai/gpt-4.1',
      catalogModelId: 'openai/gpt-4o',
      provider: 'openai',
      shortLabel: 'GPT-4.1',
      displayName: 'GPT-4.1',
      pinnedModel: 'gpt-4.1-2025-04-14',
      tier: 'balanced',
    },
    {
      id: 'openai/gpt-4o',
      catalogModelId: 'openai/gpt-4o',
      provider: 'openai',
      shortLabel: 'GPT-4o',
      displayName: 'GPT-4o',
      pinnedModel: 'gpt-4o-2024-11-20',
      tier: 'specialized',
    },
    {
      id: 'openai/gpt-4o-mini',
      catalogModelId: 'openai/gpt-4o',
      provider: 'openai',
      shortLabel: '4o-mini',
      displayName: 'GPT-4o mini',
      pinnedModel: 'gpt-4o-mini-2024-07-18',
      tier: 'fast',
    },
  ],
  google: [
    {
      id: 'google/gemini-2.5-pro',
      catalogModelId: 'google/gemini-2.5-pro',
      provider: 'google',
      shortLabel: '2.5 Pro',
      displayName: 'Gemini 2.5 Pro',
      pinnedModel: 'gemini-2.5-pro-20250506',
      tier: 'flagship',
    },
    {
      id: 'google/gemini-2.5-flash',
      catalogModelId: 'google/gemini-2.5-pro',
      provider: 'google',
      shortLabel: '2.5 Flash',
      displayName: 'Gemini 2.5 Flash',
      pinnedModel: 'gemini-2.5-flash-20250520',
      tier: 'balanced',
    },
    {
      id: 'google/gemini-2.0-flash',
      catalogModelId: 'google/gemini-2.5-pro',
      provider: 'google',
      shortLabel: '2.0 Flash',
      displayName: 'Gemini 2.0 Flash',
      pinnedModel: 'gemini-2.0-flash-20250205',
      tier: 'specialized',
    },
    {
      id: 'google/gemini-2.5-flash-lite',
      catalogModelId: 'google/gemini-2.5-pro',
      provider: 'google',
      shortLabel: '2.5 Lite',
      displayName: 'Gemini 2.5 Flash-Lite',
      pinnedModel: 'gemini-2.5-flash-lite-20250617',
      tier: 'fast',
    },
  ],
};

export const KNOWN_AGENT_IDS = [
  'architect-prime',
  'codecraft',
  'gatekeeper',
  'secops-vanguard',
  'docuforge',
  'sentrywatch',
] as const;

export function getModelsForProvider(
  provider: ModelProviderId,
  modelsByProvider?: Record<string, readonly ProviderModelOption[]>,
): readonly ProviderModelOption[] {
  const fromMap = modelsByProvider?.[provider];
  if (fromMap && fromMap.length > 0) return fromMap;
  if (isBuiltInProvider(provider)) return PROVIDER_MODELS[provider];
  return PROVIDER_MODELS.anthropic;
}

/**
 * Maps each specialist in the Software Factory crew to its recommended model tier
 * within the active provider's model lineup.
 */
export function defaultModelForAgent(
  agentId: string,
  provider: ModelProviderId,
  customModels?: readonly ProviderModelOption[],
): ProviderModelOption {
  const models =
    customModels && customModels.length > 0 ? customModels : getModelsForProvider(provider);
  const flagship = models.find((m) => m.tier === 'flagship') ?? models[0]!;
  const balanced = models.find((m) => m.tier === 'balanced') ?? models[1] ?? models[0]!;
  const specialized = models.find((m) => m.tier === 'specialized') ?? balanced;
  const fast = models.find((m) => m.tier === 'fast') ?? models[models.length - 1]!;

  switch (agentId) {
    case 'architect-prime':
      return flagship;
    case 'codecraft':
      return balanced;
    case 'secops-vanguard':
      return provider === 'anthropic' ? balanced : flagship;
    case 'docuforge':
      return fast;
    case 'gatekeeper':
    case 'sentrywatch':
    default:
      return provider === 'openai' ? specialized : balanced;
  }
}

export function findProviderModelOption(
  provider: ModelProviderId,
  optionIdOrCatalogId: string,
  agentId?: string,
  customModels?: readonly ProviderModelOption[],
): ProviderModelOption {
  const models =
    customModels && customModels.length > 0 ? customModels : getModelsForProvider(provider);
  const exact = models.find(
    (m) => m.id === optionIdOrCatalogId || m.pinnedModel === optionIdOrCatalogId,
  );
  if (exact) return exact;
  if (agentId) return defaultModelForAgent(agentId, provider, models);
  const byCatalog = models.find((m) => m.catalogModelId === optionIdOrCatalogId);
  return byCatalog ?? models[1] ?? models[0]!;
}

// ---------------------------------------------------------------------------
// Reactive Store (synced with localStorage so Settings -> Fleet stays in sync)
// ---------------------------------------------------------------------------

export interface ProviderGatewayState {
  activeProviderByProject: Record<string, ModelProviderId>;
  selectedModelByProject: Record<string, Record<string, string>>;
  savedModelByProject: Record<string, Record<string, string>>;
}

const STORAGE_KEY = 'sf.providerGateway.v1';

function loadInitialState(): ProviderGatewayState {
  if (typeof window === 'undefined') {
    return { activeProviderByProject: {}, selectedModelByProject: {}, savedModelByProject: {} };
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { activeProviderByProject: {}, selectedModelByProject: {}, savedModelByProject: {} };
    const parsed = JSON.parse(raw) as Partial<ProviderGatewayState>;
    return {
      activeProviderByProject: parsed.activeProviderByProject ?? {},
      selectedModelByProject: parsed.selectedModelByProject ?? {},
      savedModelByProject: parsed.savedModelByProject ?? {},
    };
  } catch {
    return { activeProviderByProject: {}, selectedModelByProject: {}, savedModelByProject: {} };
  }
}

function persistState(state: ProviderGatewayState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage quota errors
  }
}

export const providerGatewayStore = createStore<ProviderGatewayState>(loadInitialState());

export function activateProviderForProject(
  projectId: string,
  provider: ModelProviderId,
  agentIds: readonly string[] = KNOWN_AGENT_IDS,
  customModels?: readonly ProviderModelOption[],
): void {
  if (!projectId) return;
  const defaults: Record<string, string> = {};
  for (const id of agentIds) {
    defaults[id] = defaultModelForAgent(id, provider, customModels).id;
  }

  providerGatewayStore.set((prev) => {
    const next: ProviderGatewayState = {
      activeProviderByProject: {
        ...prev.activeProviderByProject,
        [projectId]: provider,
      },
      selectedModelByProject: {
        ...prev.selectedModelByProject,
        [projectId]: defaults,
      },
      savedModelByProject: {
        ...prev.savedModelByProject,
        [projectId]: { ...defaults },
      },
    };
    persistState(next);
    return next;
  });
}

export function selectAgentModelForProject(
  projectId: string,
  agentId: string,
  modelOptionId: string,
): void {
  if (!projectId) return;
  providerGatewayStore.set((prev) => {
    const currentProjectMap = prev.selectedModelByProject[projectId] ?? {};
    const next: ProviderGatewayState = {
      ...prev,
      selectedModelByProject: {
        ...prev.selectedModelByProject,
        [projectId]: {
          ...currentProjectMap,
          [agentId]: modelOptionId,
        },
      },
    };
    persistState(next);
    return next;
  });
}

export function commitSavedModelsForProject(
  projectId: string,
  updates: Record<string, string>,
): void {
  if (!projectId) return;
  providerGatewayStore.set((prev) => {
    const currentSelected = prev.selectedModelByProject[projectId] ?? {};
    const currentSaved = prev.savedModelByProject[projectId] ?? {};
    const next: ProviderGatewayState = {
      ...prev,
      selectedModelByProject: {
        ...prev.selectedModelByProject,
        [projectId]: { ...currentSelected, ...updates },
      },
      savedModelByProject: {
        ...prev.savedModelByProject,
        [projectId]: { ...currentSaved, ...updates },
      },
    };
    persistState(next);
    return next;
  });
}

export function resetProviderGatewayStore(): void {
  const empty: ProviderGatewayState = {
    activeProviderByProject: {},
    selectedModelByProject: {},
    savedModelByProject: {},
  };
  providerGatewayStore.set(empty);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

/**
 * Resolves which model provider is currently active for the project:
 * 1. Explicit provider saved in Settings (`providerGatewayStore`)
 * 2. Most recently verified connected model provider in `integrations` (when timestamps differ)
 * 3. Provider prefix of the lead agent's primary model in `agents`
 * 4. Defaults to `'anthropic'`
 */
export function resolveActiveProvider(
  projectId: string,
  integrations?: readonly Integration[],
  agents?: readonly Agent[],
  storeState: ProviderGatewayState = providerGatewayStore.get(),
  customProviders?: readonly CustomProviderConfig[],
): ModelProviderId {
  const knownCustomIds = new Set<string>([
    ...(customProviders?.map((c) => c.id) ?? []),
    ...(integrations?.filter((i) => i.category === 'Model provider').map((i) => i.id) ?? []),
  ]);

  const explicit = storeState.activeProviderByProject[projectId];
  if (explicit && (isBuiltInProvider(explicit) || knownCustomIds.has(explicit))) {
    return explicit;
  }

  if (integrations && integrations.length > 0) {
    const providerItems = integrations.filter(
      (i) =>
        (isBuiltInProvider(i.id) || i.category === 'Model provider') &&
        i.enabled &&
        i.status === 'connected' &&
        Boolean(i.lastVerifiedAt),
    );
    if (providerItems.length > 0) {
      const timestamps = providerItems.map((i) => Date.parse(i.lastVerifiedAt!));
      const maxTs = Math.max(...timestamps);
      const minTs = Math.min(...timestamps);
      // If one provider was verified more recently than the initial seed timestamp
      if (maxTs > minTs) {
        const newest = providerItems.find((i) => Date.parse(i.lastVerifiedAt!) === maxTs);
        if (newest) return newest.id;
      }
    }
  }

  if (agents && agents.length > 0) {
    const leadPrimary = agents[0]!.config.model.primary;
    if (leadPrimary.startsWith('openai/')) return 'openai';
    if (leadPrimary.startsWith('google/')) return 'google';
    if (leadPrimary.startsWith('anthropic/')) return 'anthropic';
  }

  return 'anthropic';
}

export function useProviderGateway() {
  return useStore(providerGatewayStore);
}
