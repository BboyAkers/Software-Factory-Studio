import type {
  ConnectivityResult,
  CreateCustomProviderRequest,
  CustomProviderConfig,
  CustomProviderMutationResponse,
  FieldError,
  GateId,
  Integration,
  Policies,
  ProjectToken,
  ProviderGatewayView,
  RotateTokenResponse,
  SlackSettings,
  UpdateCustomProviderRequest,
  UpdatePoliciesRequest,
  UpdateSlackRequest,
  VaultKey,
} from '../../contracts';
import { sha256Hex } from '../../domain/auditChain';
import {
  API_FORMAT_META,
  KNOWN_AGENT_IDS,
  PROVIDER_MODELS,
  buildCustomProviderModels,
  catalogModelForApiFormat,
  defaultModelForAgent,
  isBuiltInProvider,
  normalizeCustomBaseUrl,
  slugifyProviderId,
  type ProviderModelOption,
} from '../../domain/providerModels';
import { conflict, invalid, notFound } from '../http';
import { hash32 } from './codegen';
import { emit, nowIso, nowMs, recordAudit, rngOf } from './runtime';
import type { Actor, ProjectState } from './store';
import { holdAll, refreshQueue, releaseAll } from './workpacks';

type Change = { from: unknown; to: unknown };

// ---------------------------------------------------------------------------
// Integrations (spec §10.2, §13)
// ---------------------------------------------------------------------------

export function integrationById(ps: ProjectState, id: string): Integration {
  const integration = ps.integrations.find((i) => i.id === id);
  if (!integration) throw notFound('Integration', id);
  return integration;
}

/** What a paused connector goes back to when it is enabled again. */
const restingStatus = new WeakMap<Integration, Integration['status']>();

function announce(ps: ProjectState, integration: Integration): void {
  emit(ps, { type: 'integration.updated', integrationId: integration.id, enabled: integration.enabled, status: integration.status });
}

/**
 * Enable or disable a connector. Disabling GitHub pauses every open workpack (`integration-disabled`);
 * enabling it resumes them in priority order and lets the queue move again (spec §13.1).
 */
export function setIntegrationEnabled(ps: ProjectState, id: string, enabled: boolean, actor: Actor): Integration {
  const integration = integrationById(ps, id);
  if (integration.enabled === enabled) return integration;

  integration.enabled = enabled;
  if (!enabled && (integration.status === 'connected' || integration.status === 'degraded')) {
    restingStatus.set(integration, integration.status);
    integration.status = 'paused';
  } else if (enabled && integration.status === 'paused') {
    integration.status = restingStatus.get(integration) ?? 'connected';
  }

  const effect: Record<string, number> = {};
  if (id === 'github') {
    if (enabled) effect.resumedWorkpacks = releaseAll(ps, 'integration-disabled', actor);
    else effect.pausedWorkpacks = holdAll(ps, 'integration-disabled', actor);
    refreshQueue(ps);
  }
  recordAudit(ps, actor, 'integration.updated', { integrationId: id, enabled, status: integration.status, ...effect });
  announce(ps, integration);
  return integration;
}

function successMessage(ps: ProjectState, integration: Integration, latencyMs: number): string {
  switch (integration.category) {
    case 'Source control':
      return `Reached api.github.com and read ${ps.repository?.fullName ?? ps.project.repo} in ${latencyMs} ms.`;
    case 'Notifications':
      return `Delivered a test message to ${ps.slack.channel} in ${latencyMs} ms.`;
    case 'Model provider':
      return `${integration.name} answered a one-token probe in ${latencyMs} ms with the stored key.`;
    case 'Security scanner':
      return `${integration.name} rule pack v1.88.0 loaded in ${latencyMs} ms.`;
    case 'Alert source':
      return `Test alert delivered to the webhook in ${latencyMs} ms. SentryWatch will dedupe it by fingerprint.`;
  }
}

export function testIntegration(ps: ProjectState, id: string, actor: Actor): ConnectivityResult {
  const integration = integrationById(ps, id);
  let result: ConnectivityResult;
  if (integration.status === 'disconnected') {
    // Checked first: enabling a connector that was never connected would not make the test pass.
    result = { ok: false, latencyMs: 0, message: `${integration.name} is not connected yet.` };
  } else if (!integration.enabled) {
    result = { ok: false, latencyMs: 0, message: `${integration.name} is disabled. Enable it to run a connectivity test.` };
  } else {
    const latencyMs = 90 + (hash32(`${id}:${Math.floor(nowMs(ps.store) / 60_000)}`) % 260);
    integration.lastVerifiedAt = nowIso(ps.store);
    result = { ok: true, latencyMs, message: successMessage(ps, integration, latencyMs) };
  }
  recordAudit(ps, actor, 'integration.tested', { integrationId: id, ok: result.ok });
  return result;
}

function maskSecretHint(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length <= 8) return '••••';
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

function syncFleetProviderModels(ps: ProjectState, providerId: string): void {
  const custom = ps.customProviders.find((c) => c.id === providerId);
  for (const agent of ps.agents) {
    const active = agent.versions.find((v) => v.status === 'active') ?? agent.versions[agent.versions.length - 1];
    if (!active) continue;
    if (providerId === 'openai') {
      active.config.model.primary = 'openai/gpt-4o';
      active.config.model.fallbacks = ['anthropic/claude-sonnet', 'google/gemini-2.5-pro'];
    } else if (providerId === 'google') {
      active.config.model.primary = 'google/gemini-2.5-pro';
      active.config.model.fallbacks = ['anthropic/claude-sonnet', 'openai/gpt-4o'];
    } else if (providerId === 'anthropic') {
      const primary =
        agent.id === 'architect-prime'
          ? 'anthropic/claude-opus'
          : agent.id === 'docuforge'
            ? 'anthropic/claude-haiku'
            : 'anthropic/claude-sonnet';
      active.config.model.primary = primary;
      active.config.model.fallbacks =
        primary === 'anthropic/claude-sonnet'
          ? ['anthropic/claude-haiku', 'openai/gpt-4o']
          : ['anthropic/claude-sonnet', 'openai/gpt-4o'];
    } else if (custom) {
      const primary = catalogModelForApiFormat(custom.apiFormat);
      active.config.model.primary = primary;
      active.config.model.fallbacks = active.config.model.fallbacks.filter((f) => f !== primary);
    }
  }
}

/** Provider keys are write-only: the mock keeps no copy at all, only the time it was last verified. */
export function rotateProviderKey(ps: ProjectState, id: string, actor: Actor): void {
  const integration = integrationById(ps, id);
  if (!isBuiltInProvider(id) && integration.category !== 'Model provider') {
    throw invalid([{ path: 'id', message: `${integration.name} does not take a model-provider key.`, code: 'not_a_provider' }]);
  }
  integration.lastVerifiedAt = nowIso(ps.store);
  ps.providerGateway.activeProvider = id;
  syncFleetProviderModels(ps, id);
  recordAudit(ps, actor, 'integration.key_rotated', { integrationId: id });
  announce(ps, integration);
}

export function providerGatewayView(ps: ProjectState): ProviderGatewayView {
  const configuredProviders = ps.integrations
    .filter((i) => (isBuiltInProvider(i.id) || i.category === 'Model provider') && i.enabled && i.status === 'connected')
    .map((i) => i.id);

  const modelsByProvider: Record<string, ProviderModelOption[]> = {
    anthropic: [...PROVIDER_MODELS.anthropic],
    openai: [...PROVIDER_MODELS.openai],
    google: [...PROVIDER_MODELS.google],
  };

  for (const custom of ps.customProviders) {
    const stored = ps.providerGateway.modelsByProvider[custom.id];
    modelsByProvider[custom.id] =
      stored && stored.length > 0
        ? [...stored]
        : buildCustomProviderModels(custom.id, custom.apiFormat, ['default-model']);
  }

  const validProviders = new Set<string>(['anthropic', 'openai', 'google', ...ps.customProviders.map((c) => c.id)]);
  let activeProvider = ps.providerGateway.activeProvider;
  if (!activeProvider || !validProviders.has(activeProvider)) {
    const leadPrimary = ps.agents[0]?.versions.find((v) => v.status === 'active')?.config.model.primary ?? 'anthropic/claude-opus';
    activeProvider = leadPrimary.startsWith('openai/')
      ? 'openai'
      : leadPrimary.startsWith('google/')
        ? 'google'
        : 'anthropic';
  }

  return {
    activeProvider,
    configuredProviders,
    customProviders: ps.customProviders.map((c) => ({ ...c })),
    modelsByProvider,
    agentModels: { ...ps.providerGateway.agentModels },
    liveConnected: false,
  };
}

export function updateProviderGateway(
  ps: ProjectState,
  patch: { activeProvider?: string; agentModels?: Record<string, string> },
): ProviderGatewayView {
  if (patch.activeProvider) {
    const valid = isBuiltInProvider(patch.activeProvider) || ps.customProviders.some((c) => c.id === patch.activeProvider);
    if (!valid) {
      throw invalid([{ path: 'activeProvider', message: `Unknown model provider "${patch.activeProvider}".`, code: 'not_found' }]);
    }
    ps.providerGateway.activeProvider = patch.activeProvider;
    syncFleetProviderModels(ps, patch.activeProvider);
  }
  if (patch.agentModels) {
    ps.providerGateway.agentModels = { ...ps.providerGateway.agentModels, ...patch.agentModels };
  }
  return providerGatewayView(ps);
}

export function createCustomProvider(
  ps: ProjectState,
  input: CreateCustomProviderRequest,
  actor: Actor,
): CustomProviderMutationResponse {
  const existingIds = [...ps.integrations.map((i) => i.id), ...ps.customProviders.map((c) => c.id)];
  const id = slugifyProviderId(input.name, existingIds);
  const baseUrl = normalizeCustomBaseUrl(input.baseUrl);
  const rawKey = input.apiKey?.trim() ?? '';
  const rawModels =
    input.models && input.models.length > 0
      ? input.models
      : [`${id}-pro`, `${id}-balanced`, `${id}-fast`];
  const models = buildCustomProviderModels(id, input.apiFormat, rawModels);
  const now = nowIso(ps.store);

  const provider: CustomProviderConfig = {
    id,
    name: input.name.trim(),
    apiFormat: input.apiFormat,
    baseUrl,
    modelLabel:
      models.length > 0
        ? models
            .slice(0, 2)
            .map((m) => m.shortLabel)
            .join(' & ')
        : API_FORMAT_META[input.apiFormat].shortLabel,
    requiresApiKey: rawKey.length > 0,
    keyHint: rawKey.length > 0 ? maskSecretHint(rawKey) : null,
    createdAt: now,
  };

  ps.customProviders.push(provider);
  ps.providerGateway.modelsByProvider[id] = models;
  ps.providerGateway.activeProvider = id;

  const agentModels: Record<string, string> = {};
  for (const agentId of KNOWN_AGENT_IDS) {
    agentModels[agentId] = defaultModelForAgent(agentId, id, models).id;
  }
  ps.providerGateway.agentModels = agentModels;
  syncFleetProviderModels(ps, id);

  const integration: Integration = {
    id,
    name: provider.name,
    category: 'Model provider',
    status: 'connected',
    enabled: true,
    details: `${provider.baseUrl} · ${models.map((m) => m.shortLabel).join(', ')}`,
    lastVerifiedAt: now,
    webhookUrl: null,
  };
  ps.integrations.push(integration);

  recordAudit(ps, actor, 'integration.custom_provider_added', {
    integrationId: id,
    name: provider.name,
    apiFormat: provider.apiFormat,
    baseUrl: provider.baseUrl,
    modelsCount: models.length,
  });
  announce(ps, integration);

  return { provider: { ...provider }, gateway: providerGatewayView(ps) };
}

export function updateCustomProvider(
  ps: ProjectState,
  id: string,
  input: UpdateCustomProviderRequest,
  actor: Actor,
): CustomProviderMutationResponse {
  const existing = ps.customProviders.find((c) => c.id === id);
  if (!existing) throw notFound('Custom provider', id);

  const nextName = input.name?.trim() || existing.name;
  const nextFormat = input.apiFormat ?? existing.apiFormat;
  const nextBaseUrl = input.baseUrl ? normalizeCustomBaseUrl(input.baseUrl) : existing.baseUrl;
  const incomingKey = input.apiKey?.trim();
  const currentModels = (ps.providerGateway.modelsByProvider[id] ?? []).map((m) => m.pinnedModel);
  const nextRawModels =
    input.models !== undefined
      ? input.models.length > 0
        ? input.models
        : [`${id}-pro`, `${id}-balanced`, `${id}-fast`]
      : currentModels;
  const models = buildCustomProviderModels(id, nextFormat, nextRawModels);

  existing.name = nextName;
  existing.apiFormat = nextFormat;
  existing.baseUrl = nextBaseUrl;
  existing.modelLabel =
    models.length > 0
      ? models
          .slice(0, 2)
          .map((m) => m.shortLabel)
          .join(' & ')
      : API_FORMAT_META[nextFormat].shortLabel;
  if (incomingKey && incomingKey.length > 0) {
    existing.requiresApiKey = true;
    existing.keyHint = maskSecretHint(incomingKey);
  }

  ps.providerGateway.modelsByProvider[id] = models;
  if (ps.providerGateway.activeProvider === id) {
    for (const agentId of KNOWN_AGENT_IDS) {
      const bound = ps.providerGateway.agentModels[agentId];
      if (!bound || !models.some((m) => m.id === bound)) {
        ps.providerGateway.agentModels[agentId] = defaultModelForAgent(agentId, id, models).id;
      }
    }
    syncFleetProviderModels(ps, id);
  }

  const integration = ps.integrations.find((i) => i.id === id);
  if (integration) {
    integration.name = existing.name;
    integration.lastVerifiedAt = nowIso(ps.store);
    integration.details = `${existing.baseUrl} · ${models.map((m) => m.shortLabel).join(', ')}`;
    announce(ps, integration);
  }

  recordAudit(ps, actor, 'integration.custom_provider_updated', {
    integrationId: id,
    name: existing.name,
    apiFormat: existing.apiFormat,
    baseUrl: existing.baseUrl,
    modelsCount: models.length,
  });

  return { provider: { ...existing }, gateway: providerGatewayView(ps) };
}

export function deleteCustomProvider(
  ps: ProjectState,
  id: string,
  actor: Actor,
): ProviderGatewayView {
  if (isBuiltInProvider(id)) {
    throw invalid([{ path: 'id', message: `Built-in provider "${id}" cannot be deleted.`, code: 'cannot_delete_builtin' }]);
  }
  const idx = ps.customProviders.findIndex((c) => c.id === id);
  if (idx === -1) throw notFound('Custom provider', id);

  const [removed] = ps.customProviders.splice(idx, 1);
  ps.integrations = ps.integrations.filter((i) => i.id !== id);
  delete ps.providerGateway.modelsByProvider[id];

  if (ps.providerGateway.activeProvider === id) {
    const nextConfigured = ps.integrations.find(
      (i) => (isBuiltInProvider(i.id) || i.category === 'Model provider') && i.enabled && i.status === 'connected',
    );
    const fallback = nextConfigured?.id ?? 'anthropic';
    ps.providerGateway.activeProvider = fallback;
    const lineup =
      ps.providerGateway.modelsByProvider[fallback] ??
      (isBuiltInProvider(fallback) ? PROVIDER_MODELS[fallback] : PROVIDER_MODELS.anthropic);
    const agentModels: Record<string, string> = {};
    for (const agentId of KNOWN_AGENT_IDS) {
      agentModels[agentId] = defaultModelForAgent(agentId, fallback, lineup).id;
    }
    ps.providerGateway.agentModels = agentModels;
    syncFleetProviderModels(ps, fallback);
  }

  recordAudit(ps, actor, 'integration.custom_provider_removed', {
    integrationId: id,
    name: removed!.name,
  });

  return providerGatewayView(ps);
}

// ---------------------------------------------------------------------------
// Governance policies (spec §11.3)
// ---------------------------------------------------------------------------

const POLICY_FIELDS = ['autoMergeVerifiedPRs', 'humanSignoffP0P1Schema', 'sastStrictness', 'slaEscalation'] as const;

export function updatePolicies(ps: ProjectState, patch: UpdatePoliciesRequest, actor: Actor): Policies {
  const changes: Record<string, Change> = {};
  for (const field of POLICY_FIELDS) {
    const next = patch[field];
    if (next === undefined || next === ps.policies[field]) continue;
    changes[field] = { from: ps.policies[field], to: next };
    Object.assign(ps.policies, { [field]: next });
  }
  const changed = Object.keys(changes);
  if (changed.length > 0) recordAudit(ps, actor, 'policy.updated', { changed, ...changes });
  return ps.policies;
}

// ---------------------------------------------------------------------------
// Slack (spec §13.4)
// ---------------------------------------------------------------------------

/** `https://hooks.slack.com/services/T0…/B0…/••••••••`: enough to recognise the hook, nothing that can post to it. */
export function maskWebhook(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return '••••••••';
  }
  const parts = url.pathname.split('/').filter(Boolean);
  if (url.hostname === 'hooks.slack.com' && parts[0] === 'services' && parts.length >= 4) {
    return `${url.origin}/services/${parts[1]!.slice(0, 2)}…/${parts[2]!.slice(0, 2)}…/••••••••`;
  }
  return `${url.origin}/…/••••••••`;
}

export function slackView(ps: ProjectState): SlackSettings {
  const { webhookConfigured, webhookMasked, channel, oncallHandle, routing } = ps.slack;
  return { webhookConfigured, webhookMasked, channel, oncallHandle, routing: { ...routing } };
}

/** Keep the Integrations card in step with the notification settings. */
function syncSlackIntegration(ps: ProjectState): Integration | undefined {
  const integration = ps.integrations.find((i) => i.id === 'slack');
  if (!integration) return undefined;
  if (ps.slack.webhookConfigured && integration.status === 'disconnected') {
    integration.status = 'connected';
    integration.enabled = true;
    integration.lastVerifiedAt = nowIso(ps.store);
  }
  integration.details = ps.slack.webhookConfigured ? `Posting to ${ps.slack.channel}` : 'Add an incoming webhook under Notifications to connect.';
  return integration;
}

export function updateSlack(ps: ProjectState, patch: UpdateSlackRequest, actor: Actor): SlackSettings {
  const slack = ps.slack;
  const changed: string[] = [];
  const changes: Record<string, Change> = {};

  if (patch.webhookUrl !== undefined && patch.webhookUrl !== slack.rawWebhook) {
    slack.rawWebhook = patch.webhookUrl;
    slack.webhookConfigured = true;
    slack.webhookMasked = maskWebhook(patch.webhookUrl);
    changed.push('webhookUrl');
  }
  if (patch.channel !== undefined && patch.channel !== slack.channel) {
    changes.channel = { from: slack.channel, to: patch.channel };
    slack.channel = patch.channel;
    ps.budget.slackChannel = patch.channel;
    changed.push('channel');
  }
  if (patch.oncallHandle !== undefined && patch.oncallHandle !== slack.oncallHandle) {
    changes.oncallHandle = { from: slack.oncallHandle, to: patch.oncallHandle };
    slack.oncallHandle = patch.oncallHandle;
    changed.push('oncallHandle');
  }
  for (const key of ['budget', 'review', 'failure', 'sla'] as const) {
    const next = patch.routing?.[key];
    if (next === undefined || next === slack.routing[key]) continue;
    changes[`routing.${key}`] = { from: slack.routing[key], to: next };
    slack.routing[key] = next;
    changed.push(`routing.${key}`);
  }

  if (changed.length > 0) {
    const integration = syncSlackIntegration(ps);
    // The webhook is a secret: its change is recorded by name only.
    recordAudit(ps, actor, 'slack.updated', { changed, ...changes });
    if (integration) announce(ps, integration);
  }
  return slackView(ps);
}

export function sendSlackTest(ps: ProjectState, actor: Actor): { ok: true; channel: string; sentAt: string } {
  if (!ps.slack.webhookConfigured) throw conflict('slack_not_configured', 'Add a Slack webhook before sending a test message.');
  recordAudit(ps, actor, 'slack.test_sent', { channel: ps.slack.channel });
  return { ok: true, channel: ps.slack.channel, sentAt: nowIso(ps.store) };
}

// ---------------------------------------------------------------------------
// Project token (spec §14): one per project, its value shown once
// ---------------------------------------------------------------------------

const TOKEN_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

export const tokenView = (ps: ProjectState): ProjectToken => ({ ...ps.token.info });

/** Regenerate: a new value is returned this once, and only its last four characters and a hash are kept. */
export async function rotateToken(ps: ProjectState, actor: Actor): Promise<RotateTokenResponse> {
  const rng = rngOf(ps.store);
  const value = `fct_${Array.from({ length: 32 }, () => TOKEN_ALPHABET.charAt(rng.int(0, TOKEN_ALPHABET.length - 1))).join('')}`;
  const hash = await sha256Hex(value);
  ps.token = {
    info: {
      prefix: 'fct_',
      last4: value.slice(-4),
      createdAt: nowIso(ps.store),
      createdBy: actor.name,
      lastUsedAt: null,
      lastUsedBy: null,
      lastUsedClient: null,
      revoked: false,
    },
    hash,
  };
  recordAudit(ps, actor, 'token.rotated');
  emit(ps, { type: 'token.rotated', actor: actor.name });
  return { token: value, info: tokenView(ps) };
}

export function revokeToken(ps: ProjectState, actor: Actor): ProjectToken {
  if (!ps.token.info.revoked) {
    ps.token.info.revoked = true;
    recordAudit(ps, actor, 'token.revoked');
    emit(ps, { type: 'token.rotated', actor: actor.name });
  }
  return tokenView(ps);
}

// ---------------------------------------------------------------------------
// Test-secret vault (spec §14): names and allow-lists only, values are never kept
// ---------------------------------------------------------------------------

const VAULT_NAME = /^[A-Z][A-Z0-9_]{2,63}$/;

const vaultView = (key: VaultKey): VaultKey => ({ ...key, allowedGates: [...key.allowedGates] });

export const vaultKeys = (ps: ProjectState): VaultKey[] => ps.vault.map(vaultView);

export interface VaultWrite {
  /** Write-only; absent when only the allow-list is being edited. */
  value?: string;
  /** Absent means unchanged (and none for a new key). */
  allowedGates?: GateId[];
}

/** Create a key or rotate it. The value is accepted and dropped: there is nothing here that reads it back. */
export function putVaultKey(ps: ProjectState, name: string, write: VaultWrite, actor: Actor): VaultKey {
  const existing = ps.vault.find((k) => k.name === name);
  const errors: FieldError[] = [];
  if (!VAULT_NAME.test(name)) {
    errors.push({ path: 'name', message: 'Use 3 to 64 characters: capital letters, digits and underscores, starting with a letter.', code: 'invalid_name' });
  }
  if (!existing && write.value === undefined) errors.push({ path: 'value', message: 'Enter a value for a new key.', code: 'required' });
  if (errors.length > 0) throw invalid(errors);

  let key: VaultKey;
  let created = false;
  let rotated = false;
  if (existing) {
    key = existing;
    if (write.allowedGates !== undefined) key.allowedGates = [...write.allowedGates];
    if (write.value !== undefined) {
      key.rotatedAt = nowIso(ps.store);
      rotated = true;
    }
  } else {
    key = { name, allowedGates: [...(write.allowedGates ?? [])], createdBy: actor.name, createdAt: nowIso(ps.store), rotatedAt: null, lastUsedAt: null };
    ps.vault.push(key);
    created = true;
  }
  recordAudit(ps, actor, 'vault.key_written', { name, allowedGates: [...key.allowedGates], created, rotated });
  return vaultView(key);
}

export function deleteVaultKey(ps: ProjectState, name: string, actor: Actor): void {
  const index = ps.vault.findIndex((k) => k.name === name);
  if (index === -1) throw notFound('Vault key', name);
  ps.vault.splice(index, 1);
  recordAudit(ps, actor, 'vault.key_deleted', { name });
}
