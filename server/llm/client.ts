import type { BuiltInModelProviderId } from '../../src/domain/providerModels';
import { failedVerifyResult, resolveApiFormat } from './http';
import { invokeAnthropicModel, verifyAnthropicModels } from './providers/anthropic';
import { verifyCustomProviderModels } from './providers/custom';
import { invokeGoogleModel, verifyGoogleModels } from './providers/google';
import { invokeOpenAiModel, verifyOpenAiModels } from './providers/openai';
import type {
  CustomProviderVerifyRequest,
  LiveInvokeRequest,
  LiveInvokeResult,
  ProviderVerifyResult,
} from './types';

export type {
  CustomProviderVerifyRequest,
  LiveInvokeRequest,
  LiveInvokeResult,
  ProviderVerifyResult,
} from './types';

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
      return await verifyAnthropicModels(trimmed, start);
    }
    if (providerId === 'openai') {
      return await verifyOpenAiModels(trimmed, start);
    }
    return await verifyGoogleModels(trimmed, start);
  } catch (err) {
    const latencyMs = Date.now() - start;
    const msg = err instanceof Error ? err.message : 'Network error';
    return failedVerifyResult(latencyMs, `Could not reach ${providerId} API: ${msg}`);
  }
}

/**
 * Verifies connectivity (and optional API key) for a custom OpenAI/Anthropic/Gemini-compatible
 * provider endpoint and returns either user-configured or auto-discovered models.
 */
export async function verifyAndFetchCustomProviderModels(
  req: CustomProviderVerifyRequest,
): Promise<ProviderVerifyResult> {
  return verifyCustomProviderModels(req);
}

/**
 * Invokes the actual configured LLM provider API with the agent's system prompt,
 * selected model, and temperature.
 */
export async function invokeLiveModel(req: LiveInvokeRequest): Promise<LiveInvokeResult> {
  const start = Date.now();
  const apiFormat = resolveApiFormat(req.provider, req.apiFormat);

  if (apiFormat === 'anthropic-compatible') {
    return invokeAnthropicModel(req, start);
  }
  if (apiFormat === 'openai-compatible') {
    return invokeOpenAiModel(req, start);
  }
  return invokeGoogleModel(req, start);
}
