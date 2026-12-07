import { normalizeCustomBaseUrl } from '../../../src/domain/providerModels';
import { failedVerifyResult, readErrorMessage } from '../http';
import { selectOpenAiModels, type OpenAiRawModel } from '../modelSelection';
import {
  INVOKE_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  type LiveInvokeRequest,
  type LiveInvokeResult,
  type ProviderVerifyResult,
} from '../types';

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';

export async function verifyOpenAiModels(
  apiKey: string,
  startMs: number,
): Promise<ProviderVerifyResult> {
  const res = await fetch(`${DEFAULT_OPENAI_BASE_URL}/models`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const latencyMs = Date.now() - startMs;
  if (!res.ok) {
    const err = await readErrorMessage(res);
    return failedVerifyResult(latencyMs, `OpenAI rejected the API key (${res.status}): ${err}`);
  }

  const data = (await res.json()) as { data?: OpenAiRawModel[] };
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

export async function invokeOpenAiModel(
  req: LiveInvokeRequest,
  startMs: number,
): Promise<LiveInvokeResult> {
  const baseUrl = req.baseUrl ? normalizeCustomBaseUrl(req.baseUrl) : DEFAULT_OPENAI_BASE_URL;
  const maxTokens = req.maxOutputTokens ?? 512;
  const temperature = req.temperature ?? 0.2;
  const trimmedKey = req.apiKey?.trim() ?? '';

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
  const latencyMs = Date.now() - startMs;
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
