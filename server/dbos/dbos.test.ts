import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStore, type Actor, type Store } from '../../src/mocks/backend/store';
import { createWorkpack } from '../../src/mocks/backend/workpacks';
import { seedWorld, DOGFOOD_PROJECT_ID } from '../../src/mocks/seeds';
import { createSchema } from '../db/schema';
import { saveProject } from '../db/sync';
import {
  cancelProjectWorkflow,
  forkProjectWorkflow,
  getDbosHealth,
  getProjectWorkflowDetail,
  initDbosRuntime,
  listProjectWorkflows,
  resumeProjectWorkflow,
  runAgentWorkflow,
  shutdownDbosRuntime,
  startEpicWorkflow,
  startWorkpackWorkflow,
} from './runtime';
import {
  isSafeRepoRelativePath,
  parseSynthesizedFiles,
  scanGeneratedFilesForSecrets,
} from '../git/pr';
import { DBOS_QUEUE_DEFINITIONS, dbosPriorityFor, queueForAgent } from './queues';

const ADMIN_ACTOR: Actor = {
  id: 'u-austin',
  name: 'Austin Akers',
  role: 'admin',
  type: 'user',
};

async function waitUntil(
  predicate: () => Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for DBOS workflow state.');
}

describe('server/dbos — durable agent workflows, queues, checkpoints, and fork/resume', () => {
  let dir: string;
  let db: DatabaseSync;
  let store: Store;
  const prevDbosUrl = process.env.DBOS_SYSTEM_DATABASE_URL;

  beforeEach(async () => {
    delete process.env.DBOS_SYSTEM_DATABASE_URL;
    dir = mkdtempSync(join(tmpdir(), 'sf-dbos-test-'));
    db = new DatabaseSync(join(dir, 'factory.db'));
    db.exec('PRAGMA foreign_keys = ON;');
    createSchema(db);

    store = createStore({ gateFailureRate: 0 });
    await seedWorld(store, 'healthy');
    // Force deterministic 0% gate failure rate so workpack workflows succeed reliably in unit tests
    store.sim.gateFailureRate = 0;
    for (const ps of store.projects.values()) {
      saveProject(db, ps);
    }

    await initDbosRuntime(store, db);
  });

  afterEach(async () => {
    await shutdownDbosRuntime();
    db.close();
    rmSync(dir, { recursive: true, force: true });
    if (prevDbosUrl !== undefined) process.env.DBOS_SYSTEM_DATABASE_URL = prevDbosUrl;
  });

  it('reports DBOS health, fallback mode when Postgres URL is unset, and all 7 specialist queues', async () => {
    const health = await getDbosHealth(DOGFOOD_PROJECT_ID);
    expect(health.mode).toBe('sqlite-fallback');
    expect(health.appName).toBe('software-factory-studio');
    expect(health.queues.map((q) => q.name)).toEqual(DBOS_QUEUE_DEFINITIONS.map((q) => q.name));
    expect(queueForAgent('codecraft')).toBe('q.codecraft');
    expect(queueForAgent('architect-prime')).toBe('q.architect');
    expect(dbosPriorityFor('P0 Blocker')).toBe(1);
    expect(dbosPriorityFor('P1 High')).toBe(10);
    expect(dbosPriorityFor('P2 Normal')).toBe(100);
    expect(dbosPriorityFor('P2 Normal', '2026-12-07T12:00:00.000Z')).toBe(1);
  });

  it('runs AgentRunWorkflow durably on the specialist queue and records checkpoints', async () => {
    const result = await runAgentWorkflow(DOGFOOD_PROJECT_ID, 'architect-prime', ADMIN_ACTOR);
    expect(result.agentId).toBe('architect-prime');
    expect(result.workflowID).toMatch(/^agent-architect-prime-/);

    const detail = await getProjectWorkflowDetail(DOGFOOD_PROJECT_ID, result.workflowID!);
    expect(detail.status).toBe('SUCCESS');
    expect(detail.queueName).toBe('q.architect');
    expect(detail.steps.map((s) => s.name)).toEqual([
      'resolveProviderAndModel',
      'runSimulatedIntakeCycle',
    ]);
    expect(detail.steps.every((s) => s.status === 'completed')).toBe(true);
  });

  it('executes WorkpackWorkflow end-to-end from queued → planning → in-progress → verification → awaiting-review with checkpoints', async () => {
    const ps = store.projects.get(DOGFOOD_PROJECT_ID)!;
    const activeEpic = ps.epics.find((e) => e.status === 'executing')!;
    const wp = createWorkpack(
      ps,
      {
        epicId: activeEpic.id,
        title: 'Add DBOS durable retry test target',
        description: 'Verify durable step execution',
        priority: 'P1 High',
        category: 'backend',
        targetFiles: ['src/domain/dbosDemo.ts'],
      },
      ADMIN_ACTOR,
    );
    saveProject(db, ps);

    const started = await startWorkpackWorkflow(DOGFOOD_PROJECT_ID, wp.id, ADMIN_ACTOR);
    expect(started.kind).toBe('workpack');
    expect(started.queueName).toBe('q.workpacks');
    expect(started.priority).toBe(10);

    await waitUntil(async () => {
      const d = await getProjectWorkflowDetail(DOGFOOD_PROJECT_ID, started.workflowID);
      return d.status === 'SUCCESS' || d.status === 'ERROR';
    });

    const finished = await getProjectWorkflowDetail(DOGFOOD_PROJECT_ID, started.workflowID);
    expect(finished.status).toBe('SUCCESS');
    expect(finished.steps.map((s) => s.name)).toEqual(
      expect.arrayContaining([
        'admitAndPlanWorkpack',
        'startSynthesisAttempt:1',
        'executeCodecraftSynthesis:1',
        'runVerificationGates:1',
        'runSecOpsReview:1',
        'docuforgePublishPr',
        'sentrywatchTelemetryCheck',
        'finalizeWorkpack',
      ]),
    );
    const wfOutput = finished.output as { agentsTested?: string[]; prUrl?: string | null };
    expect(wfOutput.agentsTested).toEqual([
      'architect-prime',
      'codecraft',
      'gatekeeper',
      'secops-vanguard',
      'docuforge',
      'sentrywatch',
    ]);
    expect(wfOutput.prUrl).toMatch(/^https:\/\/github\.com\/.+\/pull\/\d+$/);

    const updatedWp = ps.workpacks.find((w) => w.id === wp.id)!;
    expect(updatedWp.status).toBe('awaiting-review');
    expect(updatedWp.completeness).toBe(100);
    expect(updatedWp.commitSha).toBeTruthy();
    expect(updatedWp.prNumber).toBeTruthy();

    // Every one of the 6 specialists should have a recorded Run for this workpack
    const runAgents = new Set(ps.runs.filter((r) => r.workpackId === wp.id).map((r) => r.agentId));
    expect(runAgents).toEqual(
      new Set([
        'architect-prime',
        'codecraft',
        'gatekeeper',
        'secops-vanguard',
        'docuforge',
        'sentrywatch',
      ]),
    );

    // Forking from step 3 preserves steps 1..2 and creates a new workflow ID
    const forked = await forkProjectWorkflow(DOGFOOD_PROJECT_ID, started.workflowID, 3, ADMIN_ACTOR);
    expect(forked.forkedFrom).toBe(started.workflowID);
    expect(forked.workflowID).not.toBe(started.workflowID);

    const list = await listProjectWorkflows(DOGFOOD_PROJECT_ID, { workpackId: wp.id });
    expect(list.length).toBeGreaterThanOrEqual(2);
  });

  it('supports cancelling and resuming paused/cancelled workflows and fanning out EpicWorkflow children', async () => {
    const ps = store.projects.get(DOGFOOD_PROJECT_ID)!;
    const epic = ps.epics.find((e) => e.status === 'executing')!;

    const epicWf = await startEpicWorkflow(DOGFOOD_PROJECT_ID, epic.id, ADMIN_ACTOR);
    await waitUntil(async () => {
      const d = await getProjectWorkflowDetail(DOGFOOD_PROJECT_ID, epicWf.workflowID);
      return d.status === 'SUCCESS' || d.status === 'ERROR';
    });
    const epicDetail = await getProjectWorkflowDetail(DOGFOOD_PROJECT_ID, epicWf.workflowID);
    expect(epicDetail.status).toBe('SUCCESS');
    expect(epicDetail.steps.some((s) => s.name === 'authorEpicContracts')).toBe(true);
    expect(epicDetail.steps.some((s) => s.name === 'decomposeEpicDag')).toBe(true);

    // Cancel & resume lifecycle on a paused workpack workflow
    const wp = createWorkpack(
      ps,
      {
        epicId: epic.id,
        title: 'Paused DBOS cancel/resume check',
        priority: 'P2 Normal',
        category: 'backend',
        targetFiles: ['src/domain/pausedDemo.ts'],
      },
      ADMIN_ACTOR,
    );
    wp.paused = true;
    wp.pausedReasons = ['manual-workpack'];
    saveProject(db, ps);

    const pausedWf = await startWorkpackWorkflow(DOGFOOD_PROJECT_ID, wp.id, ADMIN_ACTOR);
    const cancelled = await cancelProjectWorkflow(DOGFOOD_PROJECT_ID, pausedWf.workflowID, ADMIN_ACTOR);
    expect(cancelled.status).toBe('CANCELLED');

    wp.paused = false;
    wp.pausedReasons = [];
    const resumed = await resumeProjectWorkflow(DOGFOOD_PROJECT_ID, pausedWf.workflowID, ADMIN_ACTOR);
    expect(resumed.recoveryAttempts).toBe(1);
    expect(['ENQUEUED', 'PENDING', 'SUCCESS']).toContain(resumed.status);
  });

  it('parses synthesized <file> blocks, validates safe repo paths, and detects leaked secret patterns', () => {
    expect(isSafeRepoRelativePath('docs/AGENT_FLEET_VERIFICATION.md')).toBe(true);
    expect(isSafeRepoRelativePath('../outside.ts')).toBe(false);
    expect(isSafeRepoRelativePath('/etc/passwd')).toBe(false);
    expect(isSafeRepoRelativePath('.git/config')).toBe(false);

    const llmOutput = [
      'Here are the generated files:',
      '<file path="src/domain/agentFleetSmoke.ts">',
      '```ts',
      'export const FLEET_SIZE = 6;',
      '```',
      '</file>',
      '<file path="./docs/AGENT_FLEET_VERIFICATION.md">',
      '# Verification',
      '</file>',
    ].join('\n');

    const parsed = parseSynthesizedFiles(llmOutput, [
      'src/domain/agentFleetSmoke.ts',
      'docs/AGENT_FLEET_VERIFICATION.md',
    ]);
    expect(parsed['src/domain/agentFleetSmoke.ts']).toBe('export const FLEET_SIZE = 6;\n');
    expect(parsed['docs/AGENT_FLEET_VERIFICATION.md']).toBe('# Verification\n');

    expect(
      scanGeneratedFilesForSecrets([
        { path: 'src/clean.ts', content: 'export const ok = true;\n' },
      ]),
    ).toEqual([]);
    expect(
      scanGeneratedFilesForSecrets([
        { path: 'src/leak.ts', content: 'const k = "AKIA1234567890ABCDEF";\n' },
      ]),
    ).toEqual([{ path: 'src/leak.ts', finding: 'AWS Access Key ID' }]);
  });
});
