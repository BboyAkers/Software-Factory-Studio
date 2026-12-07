import { normalizeCustomBaseUrl } from '../../../src/domain/providerModels';
import { failedVerifyResult, readErrorMessage } from '../http';
import { selectGoogleModels, type GoogleRawModel } from '../modelSelection';
import {
  INVOKE_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  type LiveInvokeRequest,
  type LiveInvokeResult,
  type ProviderVerifyResult,
} from '../types';

const DEFAULT_GOOGLE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

export async function verifyGoogleModels(
  apiKey: string,
  startMs: number,
): Promise<ProviderVerifyResult> {
  const res = await fetch(`${DEFAULT_GOOGLE_BASE_URL}/models?pageSize=100`, {
    method: 'GET',
    headers: {
      'x-goog-api-key': apiKey,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const latencyMs = Date.now() - startMs;
  if (!res.ok) {
    const err = await readErrorMessage(res);
    return failedVerifyResult(latencyMs, `Google Gemini rejected the API key (${res.status}): ${err}`);
  }

  const data = (await res.json()) as { models?: GoogleRawModel[] };
  const raw = data.models ?? [];
  const models = selectGoogleModels(raw);
  return {
    ok: true,
    latencyMs,
    message: `Connected to Google Gemini (${latencyMs} ms) — loaded ${models.length} live Gemini models from ${raw.length} available.`,
    models,
    rawCount: raw.length,
  };
}

export async function invokeGoogleModel(
  req: LiveInvokeRequest,
  startMs: number,
): Promise<LiveInvokeResult> {
  const baseUrl = req.baseUrl ? normalizeCustomBaseUrl(req.baseUrl) : DEFAULT_GOOGLE_BASE_URL;
  const maxTokens = req.maxOutputTokens ?? 512;
  const temperature = req.temperature ?? 0.2;
  const trimmedKey = req.apiKey?.trim() ?? '';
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
  const latencyMs = Date.now() - startMs;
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
