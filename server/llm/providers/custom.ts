import type { CustomProviderApiFormat } from '../../../src/contracts';
import {
  buildCustomProviderModels,
  normalizeCustomBaseUrl,
} from '../../../src/domain/providerModels';
import { failedVerifyResult, readErrorMessage } from '../http';
import {
  extractDiscoveredModelIds,
  selectCustomChatModels,
  type CustomModelsPayload,
} from '../modelSelection';
import {
  REQUEST_TIMEOUT_MS,
  type CustomProviderVerifyRequest,
  type ProviderVerifyResult,
} from '../types';

function buildModelsDiscoveryRequest(
  baseUrl: string,
  apiFormat: CustomProviderApiFormat,
  trimmedKey: string,
): { url: string; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  if (apiFormat === 'anthropic-compatible') {
    headers['anthropic-version'] = '2023-06-01';
    if (trimmedKey) headers['x-api-key'] = trimmedKey;
    return { url: `${baseUrl}/models?limit=100`, headers };
  }
  if (apiFormat === 'google-compatible') {
    if (trimmedKey) headers['x-goog-api-key'] = trimmedKey;
    return { url: `${baseUrl}/models?pageSize=100`, headers };
  }
  if (trimmedKey) headers.Authorization = `Bearer ${trimmedKey}`;
  return { url: `${baseUrl}/models`, headers };
}

/**
 * Verifies connectivity (and optional API key) for a custom OpenAI/Anthropic/Gemini-compatible
 * provider endpoint and returns either user-configured or auto-discovered models.
 */
export async function verifyCustomProviderModels(
  req: CustomProviderVerifyRequest,
): Promise<ProviderVerifyResult> {
  const start = Date.now();
  const baseUrl = normalizeCustomBaseUrl(req.baseUrl);
  const trimmedKey = req.apiKey?.trim() ?? '';
  const manualModels = (req.manualModels ?? []).map((m) => m.trim()).filter(Boolean);
  const { url, headers } = buildModelsDiscoveryRequest(baseUrl, req.apiFormat, trimmedKey);

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - start;

    if (res.status === 401 || res.status === 403) {
      const err = await readErrorMessage(res);
      return failedVerifyResult(latencyMs, `${req.name} rejected credentials (${res.status}): ${err}`);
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
      return failedVerifyResult(latencyMs, `${req.name} returned HTTP ${res.status}: ${err}`);
    }

    const payload = (await res.json()) as CustomModelsPayload;
    const discoveredRaw = extractDiscoveredModelIds(payload);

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

    const chosen = selectCustomChatModels(discoveredRaw, 4);
    if (chosen.length === 0) {
      return failedVerifyResult(
        latencyMs,
        `Reached ${req.name}, but /models returned no models. Enter at least one model ID explicitly.`,
      );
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
    return failedVerifyResult(latencyMs, `Could not reach ${req.name} at ${baseUrl}: ${msg}`);
  }
}
