import type { CustomProviderApiFormat } from '../../src/contracts';
import type { ModelProviderId, ProviderModelOption } from '../../src/domain/providerModels';

export const REQUEST_TIMEOUT_MS = 15_000;
export const INVOKE_TIMEOUT_MS = 45_000;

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
