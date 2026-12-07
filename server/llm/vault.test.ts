import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSchema } from '../db/schema';
import {
  deleteCustomProvider,
  getProviderGatewayView,
  getProviderSecret,
  listConfiguredProviders,
  listCustomProviders,
  saveProviderGateway,
  saveProviderSecret,
  upsertCustomProvider,
} from './vault';
import { buildCustomProviderModels } from '../../src/domain/providerModels';

describe('server/llm/vault — encrypted provider key storage & gateway state', () => {
  let dir: string;
  let db: DatabaseSync;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sf-vault-test-'));
    db = new DatabaseSync(join(dir, 'test.db'));
    db.exec('PRAGMA foreign_keys = ON;');
    createSchema(db);
    db.prepare(
      'INSERT INTO projects (id, name, repo, defaultBranch, createdAt, data) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('proj-1', 'Test', 'acme/app', 'main', new Date().toISOString(), '{}');
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('encrypts provider API keys at rest and decrypts them server-side only', () => {
    const rawKey = 'AIzaSyTESTKEYVALUE1234567890ABCDEF';
    const saved = saveProviderSecret(db, 'proj-1', 'google', rawKey);

    expect(saved.keyHint).toBe('AIza••••CDEF');
    expect(getProviderSecret(db, 'proj-1', 'google')).toBe(rawKey);
    expect(getProviderSecret(db, 'proj-1', 'openai')).toBeNull();

    // Ensure plaintext key is NOT stored in SQLite
    const rawRow = db
      .prepare('SELECT encryptedKey, keyHint FROM provider_secrets WHERE projectId = ? AND providerId = ?')
      .get('proj-1', 'google') as { encryptedKey: string; keyHint: string };
    expect(rawRow.encryptedKey).not.toContain('TESTKEYVALUE');
    expect(rawRow.keyHint).not.toContain('TESTKEYVALUE');

    expect(listConfiguredProviders(db, 'proj-1').map((p) => p.providerId)).toEqual(['google']);
  });

  it('persists active provider, live models, and per-agent model bindings without exposing secrets', () => {
    saveProviderSecret(db, 'proj-1', 'google', 'AIzaSySECRET1234567890');
    const view = saveProviderGateway(db, 'proj-1', {
      activeProvider: 'google',
      providerModels: {
        provider: 'google',
        models: [
          {
            id: 'google/gemini-2.5-pro',
            catalogModelId: 'google/gemini-2.5-pro',
            provider: 'google',
            shortLabel: '2.5 Pro',
            displayName: 'Gemini 2.5 Pro',
            pinnedModel: 'gemini-2.5-pro',
            tier: 'flagship',
          },
          {
            id: 'google/gemini-2.5-flash',
            catalogModelId: 'google/gemini-2.5-pro',
            provider: 'google',
            shortLabel: '2.5 Flash',
            displayName: 'Gemini 2.5 Flash',
            pinnedModel: 'gemini-2.5-flash',
            tier: 'balanced',
          },
        ],
      },
      replaceAgentModels: true,
    });

    expect(view.activeProvider).toBe('google');
    expect(view.liveConnected).toBe(true);
    expect(view.configuredProviders).toEqual(['google']);
    expect(view.agentModels['architect-prime']).toBe('google/gemini-2.5-pro');
    expect(view.agentModels['codecraft']).toBe('google/gemini-2.5-flash');
    expect(JSON.stringify(view)).not.toContain('AIzaSySECRET');

    const reloaded = getProviderGatewayView(db, 'proj-1');
    expect(reloaded.modelsByProvider.google.map((m) => m.pinnedModel)).toEqual([
      'gemini-2.5-pro',
      'gemini-2.5-flash',
    ]);
  });

  it('persists custom providers with encrypted keys, supports keyless local gateways, and cleans up on delete', () => {
    const openRouterKey = 'sk-or-v1-CUSTOMSECRETKEY99887766';
    saveProviderSecret(db, 'proj-1', 'openrouter', openRouterKey);
    upsertCustomProvider(db, 'proj-1', {
      id: 'openrouter',
      name: 'OpenRouter',
      apiFormat: 'openai-compatible',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelLabel: 'claude-sonnet-4 & gpt-4.1',
      requiresApiKey: true,
      createdAt: '2026-12-07T12:00:00.000Z',
    });

    const orModels = buildCustomProviderModels('openrouter', 'openai-compatible', [
      'anthropic/claude-sonnet-4',
      'openai/gpt-4.1',
    ]);
    const view = saveProviderGateway(db, 'proj-1', {
      activeProvider: 'openrouter',
      providerModels: { provider: 'openrouter', models: orModels },
      replaceAgentModels: true,
    });

    expect(view.activeProvider).toBe('openrouter');
    expect(view.liveConnected).toBe(true);
    expect(view.configuredProviders).toContain('openrouter');
    expect(view.customProviders).toHaveLength(1);
    expect(view.customProviders[0]).toMatchObject({
      id: 'openrouter',
      name: 'OpenRouter',
      keyHint: 'sk-o••••7766',
    });
    expect(JSON.stringify(view)).not.toContain('CUSTOMSECRETKEY');
    expect(getProviderSecret(db, 'proj-1', 'openrouter')).toBe(openRouterKey);

    // Keyless local provider (e.g. Ollama)
    upsertCustomProvider(db, 'proj-1', {
      id: 'ollama-local',
      name: 'Ollama Local',
      apiFormat: 'openai-compatible',
      baseUrl: 'http://localhost:11434/v1',
      modelLabel: 'qwen2.5-coder:32b',
      requiresApiKey: false,
      createdAt: '2026-12-07T12:05:00.000Z',
    });
    const ollamaModels = buildCustomProviderModels('ollama-local', 'openai-compatible', [
      'qwen2.5-coder:32b',
    ]);
    const withOllama = saveProviderGateway(db, 'proj-1', {
      activeProvider: 'ollama-local',
      providerModels: { provider: 'ollama-local', models: ollamaModels },
      replaceAgentModels: true,
    });
    expect(withOllama.activeProvider).toBe('ollama-local');
    expect(withOllama.liveConnected).toBe(true);
    expect(withOllama.configuredProviders).toEqual(
      expect.arrayContaining(['openrouter', 'ollama-local']),
    );

    // Deleting active custom provider removes secret and falls back cleanly
    expect(deleteCustomProvider(db, 'proj-1', 'ollama-local')).toBe(true);
    const afterDelete = saveProviderGateway(db, 'proj-1', { removeProvider: 'ollama-local' });
    expect(afterDelete.activeProvider).toBe('openrouter');
    expect(afterDelete.customProviders.map((c) => c.id)).toEqual(['openrouter']);
    expect(afterDelete.modelsByProvider['ollama-local']).toBeUndefined();

    expect(deleteCustomProvider(db, 'proj-1', 'openrouter')).toBe(true);
    expect(getProviderSecret(db, 'proj-1', 'openrouter')).toBeNull();
    expect(listCustomProviders(db, 'proj-1')).toEqual([]);
  });
});
