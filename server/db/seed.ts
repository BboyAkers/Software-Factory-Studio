import type { DatabaseSync } from 'node:sqlite';
import {
  PROVIDER_META,
  isBuiltInProvider,
} from '../../src/domain/providerModels';
import type { Store } from '../../src/mocks/backend/store';
import { seedWorld } from '../../src/mocks/seeds';
import { getProviderGatewayView, listConfiguredProviders } from '../llm/vault';
import { loadProjectFromDb, saveProject } from './sync';

function syncProviderIntegrationsFromVault(db: DatabaseSync, store: Store): void {
  for (const ps of store.projects.values()) {
    const configured = listConfiguredProviders(db, ps.project.id);
    const configuredMap = new Map(configured.map((c) => [c.providerId, c.updatedAt]));
    const gateway = getProviderGatewayView(db, ps.project.id);

    for (const integration of ps.integrations) {
      if (!isBuiltInProvider(integration.id)) continue;
      const providerId = integration.id;
      const savedAt = configuredMap.get(providerId);
      const liveModels = gateway.modelsByProvider[providerId] ?? [];

      if (savedAt) {
        integration.status = 'connected';
        integration.enabled = true;
        integration.lastVerifiedAt = savedAt;
        integration.details = `${liveModels.map((m) => m.shortLabel).join(', ')} · verified API key stored server-side`;
      } else {
        integration.status = 'disconnected';
        integration.enabled = false;
        integration.lastVerifiedAt = null;
        integration.details = `Add a ${PROVIDER_META[providerId].name} API key to connect live ${PROVIDER_META[providerId].modelLabel} models.`;
      }
    }

    // Hydrate custom model providers saved in SQLite into the project's integrations list
    for (const custom of gateway.customProviders) {
      const savedAt = configuredMap.get(custom.id) ?? null;
      const liveModels = gateway.modelsByProvider[custom.id] ?? [];
      const connected = Boolean(savedAt) || !custom.requiresApiKey;
      const details = `${custom.baseUrl} · ${liveModels.map((m) => m.shortLabel).join(', ')}`;
      const existing = ps.integrations.find((i) => i.id === custom.id);
      if (existing) {
        existing.name = custom.name;
        existing.status = connected ? 'connected' : 'disconnected';
        existing.enabled = connected;
        existing.lastVerifiedAt = savedAt;
        existing.details = details;
      } else {
        ps.integrations.push({
          id: custom.id,
          name: custom.name,
          category: 'Model provider',
          status: connected ? 'connected' : 'disconnected',
          enabled: connected,
          details,
          lastVerifiedAt: savedAt,
          webhookUrl: null,
        });
      }
    }

    // Sync active provider routing onto agents if a live provider is connected
    if (gateway.liveConnected) {
      for (const agent of ps.agents) {
        const active = agent.versions.find((v) => v.status === 'active') ?? agent.versions[agent.versions.length - 1];
        if (!active) continue;
        const boundOptionId = gateway.agentModels[agent.id];
        const lineup = gateway.modelsByProvider[gateway.activeProvider] ?? [];
        const boundOption = lineup.find((m) => m.id === boundOptionId) ?? lineup[0];
        if (boundOption) {
          active.config.model.primary = boundOption.catalogModelId;
          active.config.model.fallbacks = active.config.model.fallbacks.filter(
            (f) => f !== boundOption.catalogModelId,
          );
        }
      }
    }
  }
}

export async function initAndSeedDatabase(db: DatabaseSync, store: Store): Promise<void> {
  const row = db.prepare('SELECT COUNT(*) as count FROM projects').get() as { count: number };

  if (row.count === 0) {
    console.log('[SQLite] Empty database detected. Seeding initial projects...');
    await seedWorld(store, 'healthy');
    syncProviderIntegrationsFromVault(db, store);
    for (const ps of store.projects.values()) {
      saveProject(db, ps);
    }
    console.log(`[SQLite] Seed complete. Projects stored in SQLite: ${[...store.projects.keys()].join(', ')}`);
  } else {
    console.log(`[SQLite] Existing database detected with ${row.count} project(s). Populating store...`);
    // Seed in-memory world structure first
    await seedWorld(store, 'healthy');

    // Read projects from SQLite to update in-memory store
    const projects = db.prepare('SELECT * FROM projects').all() as {
      id: string;
      name: string;
      repo: string;
      defaultBranch: string;
      createdAt: string;
    }[];

    for (const p of projects) {
      const ps = store.projects.get(p.id);
      if (ps) {
        ps.project.name = p.name;
        ps.project.repo = p.repo;
        ps.project.defaultBranch = p.defaultBranch;
        loadProjectFromDb(db, ps);
      }
    }

    syncProviderIntegrationsFromVault(db, store);
  }
}
