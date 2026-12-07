import type { CustomProviderApiFormat, ModelId } from '../../src/contracts';
import {
  PROVIDER_MODELS,
  buildCustomProviderModels,
  normalizeCustomBaseUrl,
  type BuiltInModelProviderId,
  type ModelProviderId,
  type ProviderModelOption,
} from '../../src/domain/providerModels';

export interface ProviderVerifyResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  models: ProviderModelOption[];
  rawCount: number;
}

export interface CustomProviderVerifyRequest {
  id: ModelProviderId;
  name: string;
  apiFormat: CustomProviderApiFormat;
  baseUrl: string;
  apiKey?: string | null;
  manualModels?: readonly string[];
}

export interface LiveInvokeRequest {
  provider: ModelProviderId;
  apiKey?: string | null;
  apiFormat?: CustomProviderApiFormat;
  baseUrl?: string;
  /** Exact provider model ID (e.g. `gpt-4o`, `gemini-2.5-flash`, `claude-sonnet-4-20250514`) */
  model: string;
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxOutputTokens?: number;
}

export interface LiveInvokeResult {
  provider: ModelProviderId;
  model: string;
  text: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  latencyMs: number;
}

const REQUEST_TIMEOUT_MS = 15_000;
const INVOKE_TIMEOUT_MS = 45_000;

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return `HTTP ${res.status} ${res.statusText}`;
    try {
      const json = JSON.parse(text) as {
        error?: { message?: string; type?: string; status?: string } | string;
        message?: string;
      };
      if (typeof json.error === 'string') return json.error;
      if (json.error?.message) return json.error.message;
      if (json.message) return json.message;
    } catch {
      // plain text error
    }
    return text.slice(0, 200);
  } catch {
    return `HTTP ${res.status} ${res.statusText}`;
  }
}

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

function selectAnthropicModels(rawModels: { id: string; display_name?: string }[]): ProviderModelOption[] {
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

function selectOpenAiModels(rawModels: { id: string }[]): ProviderModelOption[] {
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
    flagship?.startsWith('gpt-5') ? 'OpenAI GPT-5' : flagship?.startsWith('o3') ? 'OpenAI o3' : flagship ?? 'OpenAI Flagship',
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
    specialized?.startsWith('o4-mini') ? 'o4-mini' : specialized?.startsWith('gpt-4.1-mini') ? '4.1-mini' : 'GPT-4o',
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

function selectGoogleModels(
  rawModels: { name: string; displayName?: string; supportedGenerationMethods?: string[] }[],
): ProviderModelOption[] {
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

/**
 * Verifies an API key directly against a built-in provider's live `/models` endpoint
 * and returns the curated live models available to that account.
 */
export async function verifyAndFetchProviderModels(
  providerId: BuiltInModelProviderId,
  apiKey: string,
): Promise<ProviderVerifyResult> {
  const start = Date.now();
  const trimmed = apiKey.trim();

  try {
    if (providerId === 'anthropic') {
      const res = await fetch('https://api.anthropic.com/v1/models?limit=100', {
        method: 'GET',
        headers: {
          'x-api-key': trimmed,
          'anthropic-version': '2023-06-01',
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const latencyMs = Date.now() - start;
      if (!res.ok) {
        const err = await readErrorMessage(res);
        return {
          ok: false,
          latencyMs,
          message: `Anthropic rejected the API key (${res.status}): ${err}`,
          models: [],
          rawCount: 0,
        };
      }
      const data = (await res.json()) as { data?: { id: string; display_name?: string }[] };
      const raw = data.data ?? [];
      const models = selectAnthropicModels(raw);
      return {
        ok: true,
        latencyMs,
        message: `Connected to Anthropic (${latencyMs} ms) — loaded ${models.length} live Claude models from ${raw.length} available.`,
        models,
        rawCount: raw.length,
      };
    }

    if (providerId === 'openai') {
      const res = await fetch('https://api.openai.com/v1/models', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${trimmed}`,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const latencyMs = Date.now() - start;
      if (!res.ok) {
        const err = await readErrorMessage(res);
        return {
          ok: false,
          latencyMs,
          message: `OpenAI rejected the API key (${res.status}): ${err}`,
          models: [],
          rawCount: 0,
        };
      }
      const data = (await res.json()) as { data?: { id: string }[] };
      const raw = data.data ?? [];
      const models = selectOpenAiModels(raw);
      return {
        ok: true,
        latencyMs,
        message: `Connected to OpenAI (${latencyMs} ms) — loaded ${models.length} live OpenAI models from ${raw.length} available.`,
        models,
        rawCount: raw.length,
      };
    }

    // Google Gemini
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
      method: 'GET',
      headers: {
        'x-goog-api-key': trimmed,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - start;
    if (!res.ok) {
      const err = await readErrorMessage(res);
      return {
        ok: false,
        latencyMs,
        message: `Google Gemini rejected the API key (${res.status}): ${err}`,
        models: [],
        rawCount: 0,
      };
    }
    const data = (await res.json()) as {
      models?: { name: string; displayName?: string; supportedGenerationMethods?: string[] }[];
    };
    const raw = data.models ?? [];
    const models = selectGoogleModels(raw);
    return {
      ok: true,
      latencyMs,
      message: `Connected to Google Gemini (${latencyMs} ms) — loaded ${models.length} live Gemini models from ${raw.length} available.`,
      models,
      rawCount: raw.length,
    };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const msg = err instanceof Error ? err.message : 'Network error';
    return {
      ok: false,
      latencyMs,
      message: `Could not reach ${providerId} API: ${msg}`,
      models: [],
      rawCount: 0,
    };
  }
}

/**
 * Verifies connectivity (and optional API key) for a custom OpenAI/Anthropic/Gemini-compatible
 * provider endpoint and returns either user-configured or auto-discovered models.
 */
export async function verifyAndFetchCustomProviderModels(
  req: CustomProviderVerifyRequest,
): Promise<ProviderVerifyResult> {
  const start = Date.now();
  const baseUrl = normalizeCustomBaseUrl(req.baseUrl);
  const trimmedKey = req.apiKey?.trim() ?? '';
  const manualModels = (req.manualModels ?? []).map((m) => m.trim()).filter(Boolean);

  const headers: Record<string, string> = {};
  let modelsUrl = `${baseUrl}/models`;
  if (req.apiFormat === 'anthropic-compatible') {
    headers['anthropic-version'] = '2023-06-01';
    if (trimmedKey) headers['x-api-key'] = trimmedKey;
    modelsUrl = `${baseUrl}/models?limit=100`;
  } else if (req.apiFormat === 'google-compatible') {
    if (trimmedKey) headers['x-goog-api-key'] = trimmedKey;
    modelsUrl = `${baseUrl}/models?pageSize=100`;
  } else {
    if (trimmedKey) headers.Authorization = `Bearer ${trimmedKey}`;
  }

  try {
    const res = await fetch(modelsUrl, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - start;

    if (res.status === 401 || res.status === 403) {
      const err = await readErrorMessage(res);
      return {
        ok: false,
        latencyMs,
        message: `${req.name} rejected credentials (${res.status}): ${err}`,
        models: [],
        rawCount: 0,
      };
    }

    if (!res.ok) {
      // Many custom gateways/proxies disable GET /models while serving /chat/completions or /messages.
      if (manualModels.length > 0 && (res.status === 404 || res.status === 405 || res.status === 501)) {
        const models = buildCustomProviderModels(req.id, req.apiFormat, manualModels);
        return {
          ok: true,
          latencyMs,
          message: `Connected to ${req.name} (${latencyMs} ms) — loaded ${models.length} configured model${models.length === 1 ? '' : 's'}.`,
          models,
          rawCount: models.length,
        };
      }
      const err = await readErrorMessage(res);
      return {
        ok: false,
        latencyMs,
        message: `${req.name} returned HTTP ${res.status}: ${err}`,
        models: [],
        rawCount: 0,
      };
    }

    const payload = (await res.json()) as
      | {
          data?: { id?: string }[];
          models?: { id?: string; name?: string; supportedGenerationMethods?: string[] }[];
        }
      | { id?: string }[];

    const discoveredRaw: string[] = [];
    if (Array.isArray(payload)) {
      for (const item of payload) {
        if (typeof item?.id === 'string' && item.id.trim()) discoveredRaw.push(item.id.trim());
      }
    } else if (Array.isArray(payload?.data)) {
      for (const item of payload.data) {
        if (typeof item?.id === 'string' && item.id.trim()) discoveredRaw.push(item.id.trim());
      }
    } else if (Array.isArray(payload?.models)) {
      for (const item of payload.models) {
        const id = (item.id ?? item.name ?? '').replace(/^models\//, '').trim();
        if (id) discoveredRaw.push(id);
      }
    }

    if (manualModels.length > 0) {
      const models = buildCustomProviderModels(req.id, req.apiFormat, manualModels);
      return {
        ok: true,
        latencyMs,
        message: `Connected to ${req.name} (${latencyMs} ms) — loaded ${models.length} configured model${models.length === 1 ? '' : 's'}${discoveredRaw.length > 0 ? ` (${discoveredRaw.length} advertised)` : ''}.`,
        models,
        rawCount: discoveredRaw.length || models.length,
      };
    }

    const chatCandidates = discoveredRaw.filter(
      (id) => !/embedding|whisper|tts|dall-e|moderation|imagen|veo|audio|realtime|rerank/i.test(id),
    );
    const chosen = (chatCandidates.length > 0 ? chatCandidates : discoveredRaw).slice(0, 4);
    if (chosen.length === 0) {
      return {
        ok: false,
        latencyMs,
        message: `Reached ${req.name}, but /models returned no models. Enter at least one model ID explicitly.`,
        models: [],
        rawCount: 0,
      };
    }

    const models = buildCustomProviderModels(req.id, req.apiFormat, chosen);
    return {
      ok: true,
      latencyMs,
      message: `Connected to ${req.name} (${latencyMs} ms) — loaded ${models.length} live model${models.length === 1 ? '' : 's'} from ${discoveredRaw.length} available.`,
      models,
      rawCount: discoveredRaw.length,
    };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const msg = err instanceof Error ? err.message : 'Network error';
    return {
      ok: false,
      latencyMs,
      message: `Could not reach ${req.name} at ${baseUrl}: ${msg}`,
      models: [],
      rawCount: 0,
    };
  }
}

/**
 * Invokes the actual configured LLM provider API with the agent's system prompt,
 * selected model, and temperature.
 */
export async function invokeLiveModel(req: LiveInvokeRequest): Promise<LiveInvokeResult> {
  const start = Date.now();
  const maxTokens = req.maxOutputTokens ?? 512;
  const temperature = req.temperature ?? 0.2;
  const trimmedKey = req.apiKey?.trim() ?? '';

  const apiFormat: CustomProviderApiFormat =
    req.apiFormat ??
    (req.provider === 'anthropic'
      ? 'anthropic-compatible'
      : req.provider === 'google'
        ? 'google-compatible'
        : 'openai-compatible');

  if (apiFormat === 'anthropic-compatible') {
    const baseUrl = req.baseUrl ? normalizeCustomBaseUrl(req.baseUrl) : 'https://api.anthropic.com/v1';
    const headers: Record<string, string> = {
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    };
    if (trimmedKey) headers['x-api-key'] = trimmedKey;

    const res = await fetch(`${baseUrl}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: req.model,
        max_tokens: maxTokens,
        temperature,
        system: req.systemPrompt,
        messages: [{ role: 'user', content: req.userPrompt }],
      }),
      signal: AbortSignal.timeout(INVOKE_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - start;
    if (!res.ok) {
      throw new Error(`${req.provider} API error (${res.status}): ${await readErrorMessage(res)}`);
    }
    const data = (await res.json()) as {
      content?: { type: string; text?: string }[];
      usage?: { input_tokens?: number; output_tokens?: number };
      model?: string;
    };
    const text = (data.content ?? [])
      .filter((c) => c.type === 'text' && c.text)
      .map((c) => c.text)
      .join('\n')
      .trim();
    const inputTokens = data.usage?.input_tokens ?? 0;
    const outputTokens = data.usage?.output_tokens ?? 0;
    return {
      provider: req.provider,
      model: data.model ?? req.model,
      text: text || '(Empty response)',
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      latencyMs,
    };
  }

  if (apiFormat === 'openai-compatible') {
    const baseUrl = req.baseUrl ? normalizeCustomBaseUrl(req.baseUrl) : 'https://api.openai.com/v1';
    const isOpenAiReasoningModel =
      req.provider === 'openai' && /^(o1|o3|o4|gpt-5)/i.test(req.model);
    const body: Record<string, unknown> = {
      model: req.model,
      messages: [
        { role: isOpenAiReasoningModel ? 'developer' : 'system', content: req.systemPrompt },
        { role: 'user', content: req.userPrompt },
      ],
    };
    if (isOpenAiReasoningModel) {
      body.max_completion_tokens = maxTokens;
    } else {
      body.max_tokens = maxTokens;
      body.temperature = temperature;
    }

    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (trimmedKey) headers.Authorization = `Bearer ${trimmedKey}`;

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(INVOKE_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - start;
    if (!res.ok) {
      throw new Error(`${req.provider} API error (${res.status}): ${await readErrorMessage(res)}`);
    }
    const data = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      model?: string;
    };
    const text = data.choices?.[0]?.message?.content?.trim() ?? '';
    const inputTokens = data.usage?.prompt_tokens ?? 0;
    const outputTokens = data.usage?.completion_tokens ?? 0;
    return {
      provider: req.provider,
      model: data.model ?? req.model,
      text: text || '(Empty response)',
      inputTokens,
      outputTokens,
      totalTokens: data.usage?.total_tokens ?? inputTokens + outputTokens,
      latencyMs,
    };
  }

  // Google Gemini-compatible
  const baseUrl = req.baseUrl
    ? normalizeCustomBaseUrl(req.baseUrl)
    : 'https://generativelanguage.googleapis.com/v1beta';
  const cleanModel = req.model.replace(/^models\//, '');
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (trimmedKey) headers['x-goog-api-key'] = trimmedKey;

  const res = await fetch(
    `${baseUrl}/models/${encodeURIComponent(cleanModel)}:generateContent`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: req.systemPrompt }],
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: req.userPrompt }],
          },
        ],
        generationConfig: {
          temperature,
          maxOutputTokens: maxTokens,
        },
      }),
      signal: AbortSignal.timeout(INVOKE_TIMEOUT_MS),
    },
  );
  const latencyMs = Date.now() - start;
  if (!res.ok) {
    throw new Error(`${req.provider} API error (${res.status}): ${await readErrorMessage(res)}`);
  }
  const data = (await res.json()) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[];
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
    modelVersion?: string;
  };
  const text = (data.candidates?.[0]?.content?.parts ?? [])
    .map((p) => p.text ?? '')
    .join('\n')
    .trim();
  const inputTokens = data.usageMetadata?.promptTokenCount ?? 0;
  const outputTokens = data.usageMetadata?.candidatesTokenCount ?? 0;
  return {
    provider: req.provider,
    model: data.modelVersion ?? cleanModel,
    text: text || '(Empty response)',
    inputTokens,
    outputTokens,
    totalTokens: data.usageMetadata?.totalTokenCount ?? inputTokens + outputTokens,
    latencyMs,
  };
}
