import type { ModelId } from '../../src/contracts';
import {
  PROVIDER_MODELS,
  type ModelProviderId,
  type ProviderModelOption,
} from '../../src/domain/providerModels';

export interface AnthropicRawModel {
  id: string;
  display_name?: string;
}

export interface OpenAiRawModel {
  id: string;
}

export interface GoogleRawModel {
  name: string;
  displayName?: string;
  supportedGenerationMethods?: string[];
}

export type CustomModelsPayload =
  | {
      data?: { id?: string }[];
      models?: { id?: string; name?: string; supportedGenerationMethods?: string[] }[];
    }
  | { id?: string }[];

const NON_CHAT_MODEL_PATTERN =
  /embedding|whisper|tts|dall-e|moderation|imagen|veo|audio|realtime|rerank/i;

function buildOption(
  provider: ModelProviderId,
  catalogModelId: ModelId,
  rawId: string,
  shortLabel: string,
  displayName: string,
  tier: ProviderModelOption['tier'],
): ProviderModelOption {
  return {
    id: `${provider}/${rawId}`,
    catalogModelId,
    provider,
    shortLabel,
    displayName,
    pinnedModel: rawId,
    tier,
  };
}

function pickFirstMatching(ids: readonly string[], patterns: readonly RegExp[]): string | undefined {
  for (const re of patterns) {
    const matches = ids.filter((id) => re.test(id)).sort().reverse();
    if (matches[0]) return matches[0];
  }
  return undefined;
}

export function selectAnthropicModels(rawModels: readonly AnthropicRawModel[]): ProviderModelOption[] {
  const ids = rawModels.map((m) => m.id);
  const byId = new Map(rawModels.map((m) => [m.id, m.display_name ?? m.id]));
  const picked: ProviderModelOption[] = [];
  const used = new Set<string>();

  const add = (
    rawId: string | undefined,
    catalogModelId: ModelId,
    shortLabel: string,
    tier: ProviderModelOption['tier'],
  ) => {
    if (!rawId || used.has(rawId)) return;
    used.add(rawId);
    picked.push(buildOption('anthropic', catalogModelId, rawId, shortLabel, byId.get(rawId) ?? rawId, tier));
  };

  add(
    pickFirstMatching(ids, [/^claude-opus-4/, /^claude-3-opus/]),
    'anthropic/claude-opus',
    'Opus',
    'flagship',
  );
  add(
    pickFirstMatching(ids, [/^claude-sonnet-4/, /^claude-3-7-sonnet/]),
    'anthropic/claude-sonnet',
    'Sonnet',
    'balanced',
  );
  add(
    pickFirstMatching(
      ids.filter((id) => !used.has(id)),
      [/^claude-3-7-sonnet/, /^claude-3-5-sonnet/, /^claude-sonnet-/],
    ),
    'anthropic/claude-sonnet',
    'Sonnet 3.7',
    'specialized',
  );
  add(
    pickFirstMatching(ids, [/^claude-haiku-4/, /^claude-3-5-haiku/, /^claude-3-haiku/]),
    'anthropic/claude-haiku',
    'Haiku',
    'fast',
  );

  return picked.length >= 2 ? picked : [...PROVIDER_MODELS.anthropic];
}

export function selectOpenAiModels(rawModels: readonly OpenAiRawModel[]): ProviderModelOption[] {
  const ids = rawModels.map((m) => m.id);
  const picked: ProviderModelOption[] = [];
  const used = new Set<string>();

  const add = (
    rawId: string | undefined,
    shortLabel: string,
    displayName: string,
    tier: ProviderModelOption['tier'],
  ) => {
    if (!rawId || used.has(rawId)) return;
    used.add(rawId);
    picked.push(buildOption('openai', 'openai/gpt-4o', rawId, shortLabel, displayName, tier));
  };

  const flagship = pickFirstMatching(ids, [/^gpt-5$/, /^o3$/, /^o3-2025/, /^o1$/, /^gpt-4\.1$/]);
  add(
    flagship,
    flagship?.startsWith('gpt-5') ? 'GPT-5' : flagship?.startsWith('o3') ? 'o3' : flagship ?? 'o3',
    flagship?.startsWith('gpt-5')
      ? 'OpenAI GPT-5'
      : flagship?.startsWith('o3')
        ? 'OpenAI o3'
        : flagship ?? 'OpenAI Flagship',
    'flagship',
  );

  const balanced = pickFirstMatching(
    ids.filter((id) => !used.has(id)),
    [/^gpt-4\.1$/, /^gpt-4\.1-2025/, /^gpt-4o$/, /^gpt-4o-2024/],
  );
  add(
    balanced,
    balanced?.startsWith('gpt-4.1') ? 'GPT-4.1' : 'GPT-4o',
    balanced?.startsWith('gpt-4.1') ? 'GPT-4.1' : 'GPT-4o',
    'balanced',
  );

  const specialized = pickFirstMatching(
    ids.filter((id) => !used.has(id)),
    [/^gpt-4o$/, /^o4-mini$/, /^gpt-4\.1-mini$/, /^gpt-4o-2024/],
  );
  add(
    specialized,
    specialized?.startsWith('o4-mini')
      ? 'o4-mini'
      : specialized?.startsWith('gpt-4.1-mini')
        ? '4.1-mini'
        : 'GPT-4o',
    specialized ?? 'GPT-4o',
    'specialized',
  );

  const fast = pickFirstMatching(
    ids.filter((id) => !used.has(id)),
    [/^gpt-4o-mini$/, /^gpt-4\.1-nano$/, /^gpt-4\.1-mini$/, /^gpt-4o-mini-2024/],
  );
  add(
    fast,
    fast?.includes('nano') ? '4.1-nano' : '4o-mini',
    fast ?? 'GPT-4o mini',
    'fast',
  );

  return picked.length >= 2 ? picked : [...PROVIDER_MODELS.openai];
}

export function selectGoogleModels(rawModels: readonly GoogleRawModel[]): ProviderModelOption[] {
  const usable = rawModels
    .filter(
      (m) =>
        m.name.startsWith('models/gemini-') &&
        (m.supportedGenerationMethods ?? []).includes('generateContent') &&
        !/embedding|imagen|veo|tts|audio|live|thinking-exp/i.test(m.name),
    )
    .map((m) => ({
      id: m.name.replace(/^models\//, ''),
      displayName: m.displayName ?? m.name.replace(/^models\//, ''),
    }));

  const ids = usable.map((m) => m.id);
  const byId = new Map(usable.map((m) => [m.id, m.displayName]));
  const picked: ProviderModelOption[] = [];
  const used = new Set<string>();

  const add = (
    rawId: string | undefined,
    shortLabel: string,
    tier: ProviderModelOption['tier'],
  ) => {
    if (!rawId || used.has(rawId)) return;
    used.add(rawId);
    picked.push(buildOption('google', 'google/gemini-2.5-pro', rawId, shortLabel, byId.get(rawId) ?? rawId, tier));
  };

  const pro = pickFirstMatching(ids, [
    /^gemini-2\.5-pro$/,
    /^gemini-2\.5-pro-preview/,
    /^gemini-2\.5-pro-/,
    /^gemini-1\.5-pro$/,
    /^gemini-pro$/,
  ]);
  add(pro, pro?.includes('2.5') ? '2.5 Pro' : 'Pro', 'flagship');

  const flash25 = pickFirstMatching(
    ids.filter((id) => !used.has(id)),
    [/^gemini-2\.5-flash$/, /^gemini-2\.5-flash-preview/, /^gemini-2\.5-flash-(?!lite)/],
  );
  add(flash25, '2.5 Flash', 'balanced');

  const flash20 = pickFirstMatching(
    ids.filter((id) => !used.has(id)),
    [/^gemini-2\.0-flash$/, /^gemini-2\.0-flash-001$/, /^gemini-2\.0-flash-(?!lite)/],
  );
  add(flash20, '2.0 Flash', 'specialized');

  const lite = pickFirstMatching(
    ids.filter((id) => !used.has(id)),
    [
      /^gemini-2\.5-flash-lite$/,
      /^gemini-2\.5-flash-lite-/,
      /^gemini-2\.0-flash-lite$/,
      /^gemini-2\.0-flash-lite-/,
      /^gemini-1\.5-flash$/,
    ],
  );
  add(lite, lite?.includes('2.5') ? '2.5 Lite' : 'Lite', 'fast');

  return picked.length >= 2 ? picked : [...PROVIDER_MODELS.google];
}

export function extractDiscoveredModelIds(payload: CustomModelsPayload): string[] {
  const discovered: string[] = [];
  if (Array.isArray(payload)) {
    for (const item of payload) {
      if (typeof item?.id === 'string' && item.id.trim()) discovered.push(item.id.trim());
    }
    return discovered;
  }
  if (Array.isArray(payload?.data)) {
    for (const item of payload.data) {
      if (typeof item?.id === 'string' && item.id.trim()) discovered.push(item.id.trim());
    }
    return discovered;
  }
  if (Array.isArray(payload?.models)) {
    for (const item of payload.models) {
      const id = (item.id ?? item.name ?? '').replace(/^models\//, '').trim();
      if (id) discovered.push(id);
    }
  }
  return discovered;
}

export function selectCustomChatModels(discoveredRaw: readonly string[], limit = 4): string[] {
  const chatCandidates = discoveredRaw.filter((id) => !NON_CHAT_MODEL_PATTERN.test(id));
  return (chatCandidates.length > 0 ? chatCandidates : discoveredRaw).slice(0, limit);
}
