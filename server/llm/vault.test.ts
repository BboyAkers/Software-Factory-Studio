import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSchema } from '../db/schema';
import {
  getProviderGatewayView,
  getProviderSecret,
  listConfiguredProviders,
  saveProviderGateway,
  saveProviderSecret,
} from './vault';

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
});
