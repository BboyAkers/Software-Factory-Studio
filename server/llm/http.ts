import type { CustomProviderApiFormat } from '../../src/contracts';
import type { ModelProviderId } from '../../src/domain/providerModels';
import type { ProviderVerifyResult } from './types';

export async function readErrorMessage(res: Response): Promise<string> {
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

export function resolveApiFormat(
  provider: ModelProviderId,
  apiFormat?: CustomProviderApiFormat,
): CustomProviderApiFormat {
  if (apiFormat) return apiFormat;
  if (provider === 'anthropic') return 'anthropic-compatible';
  if (provider === 'google') return 'google-compatible';
  return 'openai-compatible';
}

export function failedVerifyResult(latencyMs: number, message: string): ProviderVerifyResult {
  return {
    ok: false,
    latencyMs,
    message,
    models: [],
    rawCount: 0,
  };
}
