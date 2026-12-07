import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { CustomProviderApiFormat, CustomProviderConfig } from '../../src/contracts';
import {
  KNOWN_AGENT_IDS,
  PROVIDER_MODELS,
  PROVIDER_ORDER,
  buildCustomProviderModels,
  defaultModelForAgent,
  isBuiltInProvider,
  type ModelProviderId,
  type ProviderModelOption,
} from '../../src/domain/providerModels';
import { getDatabasePath } from '../db/database';

const ALGORITHM = 'aes-256-gcm';

let cachedVaultKey: Buffer | null = null;

/**
 * Loads or generates a 32-byte AES-256 encryption key stored alongside the SQLite DB
 * inside `data/.vault.key` (gitignored), or derives it from `FACTORY_VAULT_SECRET`.
 */
function getVaultEncryptionKey(): Buffer {
  if (cachedVaultKey) return cachedVaultKey;

  if (process.env.FACTORY_VAULT_SECRET) {
    cachedVaultKey = createHash('sha256').update(process.env.FACTORY_VAULT_SECRET).digest();
    return cachedVaultKey;
  }

  const keyFile = resolve(dirname(getDatabasePath()), '.vault.key');
  if (existsSync(keyFile)) {
    const hex = readFileSync(keyFile, 'utf-8').trim();
    if (/^[0-9a-f]{64}$/i.test(hex)) {
      cachedVaultKey = Buffer.from(hex, 'hex');
      return cachedVaultKey;
    }
  }

  mkdirSync(dirname(keyFile), { recursive: true });
  const fresh = randomBytes(32);
  writeFileSync(keyFile, fresh.toString('hex'), { mode: 0o600 });
  cachedVaultKey = fresh;
  return cachedVaultKey;
}

export function maskHint(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length <= 8) return '••••';
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

/**
 * Encrypts and stores an LLM provider API key in SQLite. Never returns the plaintext key.
 */
export function saveProviderSecret(
  db: DatabaseSync,
  projectId: string,
  providerId: ModelProviderId,
  apiKey: string,
): { keyHint: string; updatedAt: string } {
  const key = getVaultEncryptionKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(apiKey.trim(), 'utf-8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const updatedAt = new Date().toISOString();
  const keyHint = maskHint(apiKey);

  db.prepare(`
    INSERT INTO provider_secrets (projectId, providerId, encryptedKey, iv, authTag, keyHint, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(projectId, providerId) DO UPDATE SET
      encryptedKey = excluded.encryptedKey,
      iv = excluded.iv,
      authTag = excluded.authTag,
      keyHint = excluded.keyHint,
      updatedAt = excluded.updatedAt;
  `).run(
    projectId,
    providerId,
    encrypted.toString('base64'),
    iv.toString('base64'),
    authTag.toString('base64'),
    keyHint,
    updatedAt,
  );

  return { keyHint, updatedAt };
}

export function deleteProviderSecret(
  db: DatabaseSync,
  projectId: string,
  providerId: ModelProviderId,
): void {
  db.prepare('DELETE FROM provider_secrets WHERE projectId = ? AND providerId = ?').run(
    projectId,
    providerId,
  );
}

/**
 * Decrypts a stored provider API key strictly for server-side outbound LLM calls.
 */
export function getProviderSecret(
  db: DatabaseSync,
  projectId: string,
  providerId: ModelProviderId,
): string | null {
  const row = db
    .prepare('SELECT encryptedKey, iv, authTag FROM provider_secrets WHERE projectId = ? AND providerId = ?')
    .get(projectId, providerId) as
    | { encryptedKey: string; iv: string; authTag: string }
    | undefined;

  if (!row) return null;

  try {
    const key = getVaultEncryptionKey();
    const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(row.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(row.authTag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(row.encryptedKey, 'base64')),
      decipher.final(),
    ]);
    return decrypted.toString('utf-8');
  } catch (err) {
    console.error(`[Vault] Failed to decrypt key for ${projectId}/${providerId}:`, err);
    return null;
  }
}

interface CustomProviderRow {
  id: string;
  name: string;
  apiFormat: string;
  baseUrl: string;
  modelLabel: string;
  requiresApiKey: number;
  createdAt: string;
  updatedAt: string;
  keyHint: string | null;
}

function mapCustomProviderRow(row: CustomProviderRow): CustomProviderConfig {
  return {
    id: row.id,
    name: row.name,
    apiFormat: row.apiFormat as CustomProviderApiFormat,
    baseUrl: row.baseUrl,
    modelLabel: row.modelLabel,
    requiresApiKey: row.requiresApiKey !== 0,
    keyHint: row.keyHint ?? null,
    createdAt: row.createdAt,
  };
}

export function listCustomProviders(
  db: DatabaseSync,
  projectId: string,
): CustomProviderConfig[] {
  const rows = db
    .prepare(`
      SELECT
        cp.id,
        cp.name,
        cp.apiFormat,
        cp.baseUrl,
        cp.modelLabel,
        cp.requiresApiKey,
        cp.createdAt,
        cp.updatedAt,
        ps.keyHint
      FROM custom_providers cp
      LEFT JOIN provider_secrets ps
        ON ps.projectId = cp.projectId AND ps.providerId = cp.id
      WHERE cp.projectId = ?
      ORDER BY cp.createdAt ASC, cp.id ASC
    `)
    .all(projectId) as unknown as CustomProviderRow[];

  return rows.map(mapCustomProviderRow);
}

export function getCustomProvider(
  db: DatabaseSync,
  projectId: string,
  providerId: string,
): CustomProviderConfig | null {
  const row = db
    .prepare(`
      SELECT
        cp.id,
        cp.name,
        cp.apiFormat,
        cp.baseUrl,
        cp.modelLabel,
        cp.requiresApiKey,
        cp.createdAt,
        cp.updatedAt,
        ps.keyHint
      FROM custom_providers cp
      LEFT JOIN provider_secrets ps
        ON ps.projectId = cp.projectId AND ps.providerId = cp.id
      WHERE cp.projectId = ? AND cp.id = ?
    `)
    .get(projectId, providerId) as unknown as CustomProviderRow | undefined;

  return row ? mapCustomProviderRow(row) : null;
}

export function upsertCustomProvider(
  db: DatabaseSync,
  projectId: string,
  config: CustomProviderConfig,
): CustomProviderConfig {
  const updatedAt = new Date().toISOString();
  db.prepare(`
    INSERT INTO custom_providers (projectId, id, name, apiFormat, baseUrl, modelLabel, requiresApiKey, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(projectId, id) DO UPDATE SET
      name = excluded.name,
      apiFormat = excluded.apiFormat,
      baseUrl = excluded.baseUrl,
      modelLabel = excluded.modelLabel,
      requiresApiKey = excluded.requiresApiKey,
      updatedAt = excluded.updatedAt;
  `).run(
    projectId,
    config.id,
    config.name,
    config.apiFormat,
    config.baseUrl,
    config.modelLabel,
    config.requiresApiKey ? 1 : 0,
    config.createdAt,
    updatedAt,
  );

  return getCustomProvider(db, projectId, config.id) ?? config;
}

export function deleteCustomProvider(
  db: DatabaseSync,
  projectId: string,
  providerId: string,
): boolean {
  deleteProviderSecret(db, projectId, providerId);
  const res = db
    .prepare('DELETE FROM custom_providers WHERE projectId = ? AND id = ?')
    .run(projectId, providerId);
  return Number(res.changes) > 0;
}

export function listConfiguredProviders(
  db: DatabaseSync,
  projectId: string,
): { providerId: ModelProviderId; updatedAt: string }[] {
  const secretRows = db
    .prepare('SELECT providerId, updatedAt FROM provider_secrets WHERE projectId = ?')
    .all(projectId) as { providerId: string; updatedAt: string }[];

  const customRows = db
    .prepare('SELECT id, requiresApiKey, updatedAt FROM custom_providers WHERE projectId = ?')
    .all(projectId) as { id: string; requiresApiKey: number; updatedAt: string }[];

  const customIds = new Set(customRows.map((c) => c.id));
  const byId = new Map<string, string>();

  for (const row of secretRows) {
    if (isBuiltInProvider(row.providerId) || customIds.has(row.providerId)) {
      byId.set(row.providerId, row.updatedAt);
    }
  }

  for (const custom of customRows) {
    if (custom.requiresApiKey === 0 && !byId.has(custom.id)) {
      byId.set(custom.id, custom.updatedAt);
    }
  }

  return [...byId.entries()].map(([providerId, updatedAt]) => ({ providerId, updatedAt }));
}

export interface ServerProviderGatewayView {
  activeProvider: ModelProviderId;
  configuredProviders: ModelProviderId[];
  customProviders: CustomProviderConfig[];
  modelsByProvider: Record<string, ProviderModelOption[]>;
  agentModels: Record<string, string>;
  liveConnected: boolean;
}

function defaultModelsByProvider(): Record<string, ProviderModelOption[]> {
  return {
    anthropic: [...PROVIDER_MODELS.anthropic],
    openai: [...PROVIDER_MODELS.openai],
    google: [...PROVIDER_MODELS.google],
  };
}

export function getProviderGatewayView(
  db: DatabaseSync,
  projectId: string,
): ServerProviderGatewayView {
  const customProviders = listCustomProviders(db, projectId);
  const configured = listConfiguredProviders(db, projectId);
  const configuredProviders = configured.map((c) => c.providerId);
  const validProviders = new Set<string>([...PROVIDER_ORDER, ...customProviders.map((c) => c.id)]);

  const row = db
    .prepare('SELECT activeProvider, modelsByProviderJson, agentModelsJson FROM provider_gateway WHERE projectId = ?')
    .get(projectId) as
    | { activeProvider: string; modelsByProviderJson: string; agentModelsJson: string }
    | undefined;

  const modelsByProvider = defaultModelsByProvider();
  for (const custom of customProviders) {
    modelsByProvider[custom.id] = buildCustomProviderModels(custom.id, custom.apiFormat, ['default-model']);
  }

  let activeProvider: ModelProviderId = configuredProviders[0] ?? 'anthropic';
  let agentModels: Record<string, string> = {};

  if (row) {
    if (validProviders.has(row.activeProvider)) {
      activeProvider = row.activeProvider;
    }
    try {
      const parsedModels = JSON.parse(row.modelsByProviderJson) as Record<
        string,
        ProviderModelOption[]
      >;
      for (const id of validProviders) {
        const list = parsedModels[id];
        if (Array.isArray(list) && list.length > 0) {
          modelsByProvider[id] = list;
        }
      }
    } catch {
      // keep defaults
    }
    try {
      const parsedAgents = JSON.parse(row.agentModelsJson) as Record<string, string>;
      if (parsedAgents && typeof parsedAgents === 'object') {
        agentModels = parsedAgents;
      }
    } catch {
      // keep empty
    }
  }

  return {
    activeProvider,
    configuredProviders,
    customProviders,
    modelsByProvider,
    agentModels,
    liveConnected: configuredProviders.includes(activeProvider),
  };
}

export function saveProviderGateway(
  db: DatabaseSync,
  projectId: string,
  patch: {
    activeProvider?: ModelProviderId;
    providerModels?: { provider: ModelProviderId; models: ProviderModelOption[] };
    removeProvider?: ModelProviderId;
    agentModels?: Record<string, string>;
    replaceAgentModels?: boolean;
  },
): ServerProviderGatewayView {
  const current = getProviderGatewayView(db, projectId);
  const nextModelsByProvider: Record<string, ProviderModelOption[]> = {};
  for (const [key, list] of Object.entries(current.modelsByProvider)) {
    if (patch.removeProvider && key === patch.removeProvider) continue;
    nextModelsByProvider[key] = [...list];
  }

  if (patch.providerModels && patch.providerModels.models.length > 0) {
    nextModelsByProvider[patch.providerModels.provider] = patch.providerModels.models;
  }

  let nextActive: ModelProviderId = patch.activeProvider ?? current.activeProvider;
  if (patch.removeProvider && nextActive === patch.removeProvider) {
    const remainingConfigured = current.configuredProviders.filter(
      (id) => id !== patch.removeProvider,
    );
    nextActive = remainingConfigured[0] ?? 'anthropic';
  }

  let nextAgentModels: Record<string, string> = patch.replaceAgentModels
    ? { ...(patch.agentModels ?? {}) }
    : { ...current.agentModels, ...(patch.agentModels ?? {}) };

  const activeLineup = nextModelsByProvider[nextActive] ?? [];
  const shouldRebindAgents =
    Boolean(patch.activeProvider) ||
    Boolean(patch.replaceAgentModels) ||
    (Boolean(patch.removeProvider) && current.activeProvider === patch.removeProvider) ||
    (patch.providerModels?.provider === nextActive);

  if (shouldRebindAgents && activeLineup.length > 0) {
    const resolved: Record<string, string> = {};
    for (const agentId of KNOWN_AGENT_IDS) {
      const existing = nextAgentModels[agentId];
      if (!patch.replaceAgentModels && existing && activeLineup.some((m) => m.id === existing)) {
        resolved[agentId] = existing;
      } else {
        const tier = defaultModelForAgent(agentId, nextActive, activeLineup).tier;
        const match = activeLineup.find((m) => m.tier === tier) ?? activeLineup[0]!;
        resolved[agentId] = match.id;
      }
    }
    nextAgentModels = { ...resolved, ...(patch.agentModels ?? {}) };
  }

  db.prepare(`
    INSERT INTO provider_gateway (projectId, activeProvider, modelsByProviderJson, agentModelsJson, updatedAt)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(projectId) DO UPDATE SET
      activeProvider = excluded.activeProvider,
      modelsByProviderJson = excluded.modelsByProviderJson,
      agentModelsJson = excluded.agentModelsJson,
      updatedAt = excluded.updatedAt;
  `).run(
    projectId,
    nextActive,
    JSON.stringify(nextModelsByProvider),
    JSON.stringify(nextAgentModels),
    new Date().toISOString(),
  );

  return getProviderGatewayView(db, projectId);
}
