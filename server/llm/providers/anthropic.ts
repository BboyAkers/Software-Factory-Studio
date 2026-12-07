import { normalizeCustomBaseUrl } from '../../../src/domain/providerModels';
import { failedVerifyResult, readErrorMessage } from '../http';
import { selectAnthropicModels, type AnthropicRawModel } from '../modelSelection';
import {
  INVOKE_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  type LiveInvokeRequest,
  type LiveInvokeResult,
  type ProviderVerifyResult,
} from '../types';

const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1';
const ANTHROPIC_API_VERSION = '2023-06-01';

export async function verifyAnthropicModels(
  apiKey: string,
  startMs: number,
): Promise<ProviderVerifyResult> {
  const res = await fetch(`${DEFAULT_ANTHROPIC_BASE_URL}/models?limit=100`, {
    method: 'GET',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_API_VERSION,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const latencyMs = Date.now() - startMs;
  if (!res.ok) {
    const err = await readErrorMessage(res);
    return failedVerifyResult(latencyMs, `Anthropic rejected the API key (${res.status}): ${err}`);
  }

  const data = (await res.json()) as { data?: AnthropicRawModel[] };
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

export async function invokeAnthropicModel(
  req: LiveInvokeRequest,
  startMs: number,
): Promise<LiveInvokeResult> {
  const baseUrl = req.baseUrl ? normalizeCustomBaseUrl(req.baseUrl) : DEFAULT_ANTHROPIC_BASE_URL;
  const maxTokens = req.maxOutputTokens ?? 512;
  const temperature = req.temperature ?? 0.2;
  const trimmedKey = req.apiKey?.trim() ?? '';

  const headers: Record<string, string> = {
    'anthropic-version': ANTHROPIC_API_VERSION,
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
  const latencyMs = Date.now() - startMs;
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
