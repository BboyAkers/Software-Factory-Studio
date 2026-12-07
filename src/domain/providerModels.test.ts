import { beforeEach, describe, expect, it } from 'vitest';
import {
  KNOWN_AGENT_IDS,
  PROVIDER_MODELS,
  activateProviderForProject,
  buildCustomProviderModels,
  commitSavedModelsForProject,
  defaultModelForAgent,
  getModelsForProvider,
  getProviderMeta,
  normalizeCustomBaseUrl,
  parseModelInputList,
  providerGatewayStore,
  resetProviderGatewayStore,
  resolveActiveProvider,
  selectAgentModelForProject,
  slugifyProviderId,
} from './providerModels';

describe('providerModels — dynamic fleet model loading by provider', () => {
  beforeEach(() => {
    resetProviderGatewayStore();
  });

  it('loads distinct model lineups for Anthropic, OpenAI, and Google Gemini', () => {
    expect(getModelsForProvider('anthropic').map((m) => m.shortLabel)).toEqual([
      'Opus',
      'Sonnet',
      'Sonnet 3.7',
      'Haiku',
    ]);
    expect(getModelsForProvider('openai').map((m) => m.shortLabel)).toEqual([
      'o3',
      'GPT-4.1',
      'GPT-4o',
      '4o-mini',
    ]);
    expect(getModelsForProvider('google').map((m) => m.shortLabel)).toEqual([
      '2.5 Pro',
      '2.5 Flash',
      '2.0 Flash',
      '2.5 Lite',
    ]);
  });

  it('dynamically switches available models and agent assignments when OpenAI key is saved', () => {
    activateProviderForProject('proj-1', 'openai');
    const state = providerGatewayStore.get();

    expect(resolveActiveProvider('proj-1', undefined, undefined, state)).toBe('openai');
    const selected = state.selectedModelByProject['proj-1']!;
    expect(selected['architect-prime']).toBe('openai/o3');
    expect(selected['codecraft']).toBe('openai/gpt-4.1');
    expect(selected['gatekeeper']).toBe('openai/gpt-4o');
    expect(selected['secops-vanguard']).toBe('openai/o3');
    expect(selected['docuforge']).toBe('openai/gpt-4o-mini');
    expect(selected['sentrywatch']).toBe('openai/gpt-4o');

    for (const id of KNOWN_AGENT_IDS) {
      expect(PROVIDER_MODELS.openai.some((m) => m.id === selected[id])).toBe(true);
    }
  });

  it('dynamically switches available models and agent assignments when Google Gemini key is saved', () => {
    activateProviderForProject('proj-1', 'google');
    const state = providerGatewayStore.get();

    expect(resolveActiveProvider('proj-1', undefined, undefined, state)).toBe('google');
    const selected = state.selectedModelByProject['proj-1']!;
    expect(selected['architect-prime']).toBe('google/gemini-2.5-pro');
    expect(selected['codecraft']).toBe('google/gemini-2.5-flash');
    expect(selected['gatekeeper']).toBe('google/gemini-2.5-flash');
    expect(selected['secops-vanguard']).toBe('google/gemini-2.5-pro');
    expect(selected['docuforge']).toBe('google/gemini-2.5-flash-lite');
    expect(selected['sentrywatch']).toBe('google/gemini-2.5-flash');

    for (const id of KNOWN_AGENT_IDS) {
      expect(PROVIDER_MODELS.google.some((m) => m.id === selected[id])).toBe(true);
    }
  });

  it('dynamically switches available models and agent assignments when Anthropic key is saved', () => {
    activateProviderForProject('proj-1', 'openai');
    activateProviderForProject('proj-1', 'anthropic');
    const state = providerGatewayStore.get();

    expect(resolveActiveProvider('proj-1', undefined, undefined, state)).toBe('anthropic');
    const selected = state.selectedModelByProject['proj-1']!;
    expect(selected['architect-prime']).toBe('anthropic/claude-opus');
    expect(selected['codecraft']).toBe('anthropic/claude-sonnet');
    expect(selected['docuforge']).toBe('anthropic/claude-haiku');
  });

  it('allows selecting and committing per-agent models within the active provider', () => {
    activateProviderForProject('proj-1', 'openai');
    selectAgentModelForProject('proj-1', 'codecraft', 'openai/o3');

    expect(providerGatewayStore.get().selectedModelByProject['proj-1']?.['codecraft']).toBe('openai/o3');
    expect(providerGatewayStore.get().savedModelByProject['proj-1']?.['codecraft']).toBe('openai/gpt-4.1');

    commitSavedModelsForProject('proj-1', { codecraft: 'openai/o3' });
    expect(providerGatewayStore.get().savedModelByProject['proj-1']?.['codecraft']).toBe('openai/o3');
  });

  it('resolves active provider from integration lastVerifiedAt when store is empty', () => {
    const integrations = [
      {
        id: 'anthropic' as const,
        name: 'Anthropic',
        category: 'Model provider' as const,
        status: 'connected' as const,
        enabled: true,
        details: '',
        lastVerifiedAt: '2026-11-06T10:00:00.000Z',
        webhookUrl: null,
      },
      {
        id: 'openai' as const,
        name: 'OpenAI',
        category: 'Model provider' as const,
        status: 'connected' as const,
        enabled: true,
        details: '',
        lastVerifiedAt: '2026-11-06T12:00:00.000Z',
        webhookUrl: null,
      },
    ];

    expect(resolveActiveProvider('proj-2', integrations)).toBe('openai');
    expect(defaultModelForAgent('architect-prime', 'openai').pinnedModel).toBe('o3-2025-04-16');
  });

  it('normalizes URLs, parses model lists, and generates unique safe slugs for custom providers', () => {
    expect(normalizeCustomBaseUrl('https://openrouter.ai/api/v1/chat/completions/')).toBe(
      'https://openrouter.ai/api/v1',
    );
    expect(normalizeCustomBaseUrl('http://localhost:11434/v1/')).toBe('http://localhost:11434/v1');
    expect(parseModelInputList('a/model-1, b/model-2\na/model-1\n c/model-3 ')).toEqual([
      'a/model-1',
      'b/model-2',
      'c/model-3',
    ]);
    expect(slugifyProviderId('OpenRouter', ['anthropic', 'openai'])).toBe('openrouter');
    expect(slugifyProviderId('OpenAI', ['anthropic', 'openai'])).toBe('custom-openai');
    expect(slugifyProviderId('OpenRouter', ['openrouter'])).toBe('openrouter-2');
  });

  it('builds custom provider models and resolves custom active providers dynamically', () => {
    const models = buildCustomProviderModels('openrouter', 'openai-compatible', [
      'anthropic/claude-sonnet-4',
      'openai/gpt-4.1',
      'deepseek/deepseek-r1',
    ]);
    expect(models.map((m) => m.tier)).toEqual(['flagship', 'balanced', 'fast']);
    expect(models.map((m) => m.catalogModelId)).toEqual([
      'openai/gpt-4o',
      'openai/gpt-4o',
      'openai/gpt-4o',
    ]);

    const customProviders = [
      {
        id: 'openrouter',
        name: 'OpenRouter',
        apiFormat: 'openai-compatible' as const,
        baseUrl: 'https://openrouter.ai/api/v1',
        modelLabel: 'claude-sonnet-4 & gpt-4.1',
        requiresApiKey: true,
        keyHint: 'sk-o••••1234',
        createdAt: '2026-11-06T12:00:00.000Z',
      },
    ];

    activateProviderForProject('proj-custom', 'openrouter', KNOWN_AGENT_IDS, models);
    const state = providerGatewayStore.get();
    expect(resolveActiveProvider('proj-custom', undefined, undefined, state, customProviders)).toBe(
      'openrouter',
    );
    expect(getProviderMeta('openrouter', customProviders)).toMatchObject({
      name: 'OpenRouter',
      isCustom: true,
      baseUrl: 'https://openrouter.ai/api/v1',
    });
    expect(state.selectedModelByProject['proj-custom']?.['architect-prime']).toBe(
      'openrouter/anthropic/claude-sonnet-4',
    );
    expect(state.selectedModelByProject['proj-custom']?.['docuforge']).toBe(
      'openrouter/deepseek/deepseek-r1',
    );
  });
});

