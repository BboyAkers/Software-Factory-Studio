import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  invokeLiveModel,
  verifyAndFetchCustomProviderModels,
  verifyAndFetchProviderModels,
} from './client';
import { readErrorMessage, resolveApiFormat } from './http';
import {
  extractDiscoveredModelIds,
  selectAnthropicModels,
  selectCustomChatModels,
  selectGoogleModels,
  selectOpenAiModels,
} from './modelSelection';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('server/llm/client — modular provider adapters and model selection', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('curates Anthropic, OpenAI, Google, and custom chat models cleanly', () => {
    const anthropic = selectAnthropicModels([
      { id: 'claude-opus-4-20250514', display_name: 'Claude Opus 4' },
      { id: 'claude-sonnet-4-20250514', display_name: 'Claude Sonnet 4' },
      { id: 'claude-3-5-haiku-20241022', display_name: 'Claude 3.5 Haiku' },
    ]);
    expect(anthropic.map((m) => m.tier)).toEqual(['flagship', 'balanced', 'fast']);
    expect(anthropic[0]?.pinnedModel).toBe('claude-opus-4-20250514');

    const openai = selectOpenAiModels([
      { id: 'gpt-5' },
      { id: 'gpt-4.1' },
      { id: 'o4-mini' },
      { id: 'gpt-4o-mini' },
    ]);
    expect(openai.map((m) => m.pinnedModel)).toEqual(['gpt-5', 'gpt-4.1', 'o4-mini', 'gpt-4o-mini']);

    const google = selectGoogleModels([
      { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] },
    ]);
    expect(google.map((m) => m.pinnedModel)).toEqual(['gemini-2.5-pro', 'gemini-2.5-flash']);

    const discovered = extractDiscoveredModelIds({
      data: [{ id: 'text-embedding-3-large' }, { id: 'qwen-35b' }, { id: 'deepseek-v4' }],
    });
    expect(selectCustomChatModels(discovered)).toEqual(['qwen-35b', 'deepseek-v4']);
  });

  it('resolves default API formats and parses error payloads', async () => {
    expect(resolveApiFormat('anthropic')).toBe('anthropic-compatible');
    expect(resolveApiFormat('google')).toBe('google-compatible');
    expect(resolveApiFormat('openai')).toBe('openai-compatible');
    expect(resolveApiFormat('olares-router', 'anthropic-compatible')).toBe('anthropic-compatible');

    const errRes = jsonResponse({ error: { message: 'Invalid API key' } }, 401);
    expect(await readErrorMessage(errRes)).toBe('Invalid API key');
  });

  it('verifies built-in and custom providers via composed client entry points', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            { id: 'claude-opus-4-20250514' },
            { id: 'claude-sonnet-4-20250514' },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: [{ id: 'Olares/qwen-35b' }, { id: 'Olares/inkling-2-mini' }],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const builtIn = await verifyAndFetchProviderModels('anthropic', 'sk-ant-test');
    expect(builtIn.ok).toBe(true);
    expect(builtIn.models.length).toBe(2);

    const custom = await verifyAndFetchCustomProviderModels({
      id: 'olares-router',
      name: 'Olares Router',
      apiFormat: 'openai-compatible',
      baseUrl: 'https://router.example.com/v1/',
      apiKey: 'sk-custom',
    });
    expect(custom.ok).toBe(true);
    expect(custom.models.map((m) => m.pinnedModel)).toEqual(['Olares/qwen-35b', 'Olares/inkling-2-mini']);
  });

  it('invokes Anthropic, OpenAI, and Google wire formats through invokeLiveModel', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          model: 'claude-sonnet-4-20250514',
          content: [{ type: 'text', text: 'Anthropic OK' }],
          usage: { input_tokens: 12, output_tokens: 8 },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          model: 'Olares/qwen-35b',
          choices: [{ message: { content: 'OpenAI-compatible OK' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          modelVersion: 'gemini-2.5-flash',
          candidates: [{ content: { parts: [{ text: 'Gemini OK' }] } }],
          usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 6, totalTokenCount: 15 },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const aRes = await invokeLiveModel({
      provider: 'anthropic',
      apiKey: 'sk-ant-test',
      model: 'claude-sonnet-4-20250514',
      systemPrompt: 'sys',
      userPrompt: 'hi',
    });
    expect(aRes).toMatchObject({ text: 'Anthropic OK', totalTokens: 20 });

    const oRes = await invokeLiveModel({
      provider: 'olares-router',
      apiFormat: 'openai-compatible',
      baseUrl: 'https://router.example.com/v1',
      apiKey: 'sk-custom',
      model: 'Olares/qwen-35b',
      systemPrompt: 'sys',
      userPrompt: 'hi',
    });
    expect(oRes).toMatchObject({ text: 'OpenAI-compatible OK', totalTokens: 15 });

    const gRes = await invokeLiveModel({
      provider: 'google',
      apiKey: 'AIza-test',
      model: 'gemini-2.5-flash',
      systemPrompt: 'sys',
      userPrompt: 'hi',
    });
    expect(gRes).toMatchObject({ text: 'Gemini OK', totalTokens: 15 });
  });
});
