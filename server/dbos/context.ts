import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { DBOS, type StepConfig } from '@dbos-inc/dbos-sdk';
import type { WorkflowEngineMode } from '../../src/contracts';
import type { ProjectState, Store } from '../../src/mocks/backend/store';
import { saveProject } from '../db/sync';
import {
  getRecordedStep,
  recordWorkflowStep,
  setWorkflowRunEvent,
  updateWorkflowRun,
} from './store';

export interface DbosRuntimeBindings {
  store: Store;
  db: DatabaseSync;
  mode: WorkflowEngineMode;
  appName: string;
  appVersion: string;
  systemDatabaseConfigured: boolean;
  postgresConnected: boolean;
  fallbackReason: string | null;
}

let runtimeBindings: DbosRuntimeBindings | null = null;

export function setDbosRuntimeBindings(bindings: DbosRuntimeBindings): void {
  runtimeBindings = bindings;
}

export function getDbosRuntimeBindings(): DbosRuntimeBindings {
  if (!runtimeBindings) {
    throw new Error('DBOS runtime bindings have not been initialized.');
  }
  return runtimeBindings;
}

export function getProjectStateOrThrow(projectId: string): ProjectState {
  const { store } = getDbosRuntimeBindings();
  const ps = store.projects.get(projectId);
  if (!ps) throw new Error(`Project "${projectId}" not found in store.`);
  return ps;
}

export function persistProjectQuietly(projectId: string): void {
  const { store, db } = getDbosRuntimeBindings();
  const ps = store.projects.get(projectId);
  if (!ps) return;
  try {
    saveProject(db, ps);
  } catch (err) {
    console.error(`[DBOS] Failed to persist SQLite state for ${projectId}:`, err);
  }
}

// ---------------------------------------------------------------------------
// Fallback execution context (step numbering, cancellation, durable signals)
// ---------------------------------------------------------------------------

export class WorkflowCancelledError extends Error {
  constructor(workflowID: string) {
    super(`Workflow ${workflowID} was cancelled.`);
    this.name = 'WorkflowCancelledError';
  }
}

interface FallbackExecContext {
  workflowID: string;
  nextStepID: number;
}

const fallbackContext = new AsyncLocalStorage<FallbackExecContext>();
const cancelledWorkflows = new Set<string>();
const signalMailboxes = new Map<string, Map<string, unknown[]>>();
const signalWaiters = new Map<string, Map<string, Array<(msg: unknown) => void>>>();

export function currentWorkflowID(fallback?: string): string {
  if (DBOS.isWithinWorkflow() && DBOS.workflowID) {
    return DBOS.workflowID;
  }
  return fallbackContext.getStore()?.workflowID ?? fallback ?? 'wf-unknown';
}

export function runInFallbackContext<T>(workflowID: string, fn: () => Promise<T>): Promise<T> {
  cancelledWorkflows.delete(workflowID);
  return fallbackContext.run({ workflowID, nextStepID: 1 }, fn);
}

export function markFallbackCancelled(workflowID: string): void {
  cancelledWorkflows.add(workflowID);
  // Wake any waiters on 'control' topic so paused workflows terminate promptly
  deliverFallbackSignal(workflowID, { type: 'cancel' }, 'control');
}

export function isFallbackCancelled(workflowID: string): boolean {
  return cancelledWorkflows.has(workflowID);
}

function deliverFallbackSignal(workflowID: string, message: unknown, topic = 'default'): void {
  const topicWaiters = signalWaiters.get(workflowID)?.get(topic);
  if (topicWaiters && topicWaiters.length > 0) {
    const waiter = topicWaiters.shift()!;
    waiter(message);
    return;
  }
  let wfBox = signalMailboxes.get(workflowID);
  if (!wfBox) {
    wfBox = new Map();
    signalMailboxes.set(workflowID, wfBox);
  }
  const queue = wfBox.get(topic) ?? [];
  queue.push(message);
  wfBox.set(topic, queue);
}

export async function sendWorkflowSignal<T>(
  workflowID: string,
  message: T,
  topic = 'control',
  idempotencyKey?: string,
): Promise<void> {
  const { mode } = getDbosRuntimeBindings();
  if (mode === 'dbos-postgres' && DBOS.isInitialized()) {
    try {
      await DBOS.send(workflowID, message, topic, idempotencyKey);
      return;
    } catch {
      // Workflow may be terminal or not found in DBOS; fall through safely
    }
  }
  deliverFallbackSignal(workflowID, message, topic);
}

export async function recvWorkflowSignal<T>(
  topic = 'control',
  timeoutSeconds = 2,
): Promise<T | null> {
  if (DBOS.isWithinWorkflow()) {
    return await DBOS.recv<T>(topic, { timeoutSeconds, pollingIntervalMs: 250 });
  }

  const ctx = fallbackContext.getStore();
  if (!ctx) return null;
  if (isFallbackCancelled(ctx.workflowID)) {
    throw new WorkflowCancelledError(ctx.workflowID);
  }

  const wfBox = signalMailboxes.get(ctx.workflowID);
  const queue = wfBox?.get(topic);
  if (queue && queue.length > 0) {
    return queue.shift() as T;
  }

  return await new Promise<T | null>((resolve) => {
    let wfWaiters = signalWaiters.get(ctx.workflowID);
    if (!wfWaiters) {
      wfWaiters = new Map();
      signalWaiters.set(ctx.workflowID, wfWaiters);
    }
    const list = wfWaiters.get(topic) ?? [];
    let settled = false;

    const onMessage = (msg: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(msg as T);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const idx = list.indexOf(onMessage);
      if (idx >= 0) list.splice(idx, 1);
      resolve(null);
    }, Math.max(50, timeoutSeconds * 1000));

    list.push(onMessage);
    wfWaiters.set(topic, list);
  });
}

export async function publishWorkflowEvent<T>(
  workflowID: string,
  key: string,
  value: T,
): Promise<void> {
  const { db } = getDbosRuntimeBindings();
  setWorkflowRunEvent(db, workflowID, key, value);
  if (key === 'phase' && typeof value === 'string') {
    updateWorkflowRun(db, workflowID, { phase: value });
  }
  if (DBOS.isWithinWorkflow()) {
    await DBOS.setEvent(key, value);
  }
}

export async function durableSleepMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  if (DBOS.isWithinWorkflow()) {
    await DBOS.sleepms(ms);
    return;
  }
  const ctx = fallbackContext.getStore();
  if (ctx && isFallbackCancelled(ctx.workflowID)) {
    throw new WorkflowCancelledError(ctx.workflowID);
  }
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
  if (ctx && isFallbackCancelled(ctx.workflowID)) {
    throw new WorkflowCancelledError(ctx.workflowID);
  }
}

/**
 * Executes a durable workflow step:
 * - Inside a Postgres-backed DBOS workflow: wraps with `DBOS.runStep` (automatic Postgres checkpointing & retries)
 *   and mirrors step metadata to SQLite `workflow_steps`.
 * - In `sqlite-fallback` mode: checks SQLite for a previously checkpointed output (enabling true resume & fork!),
 *   runs retries with backoff, checks cancellation, and records the checkpoint in SQLite `workflow_steps`.
 */
export async function runDurableStep<T>(
  stepName: string,
  fn: () => Promise<T>,
  config: StepConfig = {},
): Promise<T> {
  const { db } = getDbosRuntimeBindings();

  if (DBOS.isWithinWorkflow()) {
    const wfId = DBOS.workflowID ?? 'wf-unknown';
    const startedAt = new Date().toISOString();
    let recordedStepId = 0;

    try {
      const result = await DBOS.runStep(
        async () => {
          recordedStepId = DBOS.stepID ?? recordedStepId;
          if (recordedStepId > 0) {
            recordWorkflowStep(db, wfId, {
              functionID: recordedStepId,
              name: stepName,
              status: 'running',
              startedAt,
            });
          }
          return await fn();
        },
        { ...config, name: stepName },
      );

      if (recordedStepId > 0) {
        recordWorkflowStep(db, wfId, {
          functionID: recordedStepId,
          name: stepName,
          status: 'completed',
          output: result,
          startedAt,
          completedAt: new Date().toISOString(),
        });
      }
      return result;
    } catch (err) {
      if (recordedStepId > 0) {
        recordWorkflowStep(db, wfId, {
          functionID: recordedStepId,
          name: stepName,
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
          startedAt,
          completedAt: new Date().toISOString(),
        });
      }
      throw err;
    }
  }

  // Fallback durable runner with SQLite step replay & retry
  const ctx = fallbackContext.getStore();
  if (!ctx) {
    return await fn();
  }

  if (isFallbackCancelled(ctx.workflowID)) {
    throw new WorkflowCancelledError(ctx.workflowID);
  }

  const functionID = ctx.nextStepID;
  ctx.nextStepID += 1;

  // Replay previously checkpointed step output on resume / fork
  const prior = getRecordedStep(db, ctx.workflowID, functionID);
  if (prior && prior.status === 'completed' && prior.name === stepName) {
    return prior.output as T;
  }

  const startedAt = new Date().toISOString();
  recordWorkflowStep(db, ctx.workflowID, {
    functionID,
    name: stepName,
    status: 'running',
    startedAt,
  });

  const maxAttempts = config.retriesAllowed ? Math.max(1, config.maxAttempts ?? 3) : 1;
  const baseIntervalMs = (config.intervalSeconds ?? 1) * 1000;
  const backoffRate = config.backoffRate ?? 2;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (isFallbackCancelled(ctx.workflowID)) {
      throw new WorkflowCancelledError(ctx.workflowID);
    }
    try {
      const output = await fn();
      recordWorkflowStep(db, ctx.workflowID, {
        functionID,
        name: stepName,
        status: 'completed',
        output,
        startedAt,
        completedAt: new Date().toISOString(),
      });
      return output;
    } catch (err) {
      lastError = err;
      const shouldRetry =
        attempt < maxAttempts &&
        (config.shouldRetry ? await config.shouldRetry(err) : true);
      if (!shouldRetry) break;
      const delayMs = Math.round(baseIntervalMs * Math.pow(backoffRate, attempt - 1));
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(delayMs, 10_000)));
    }
  }

  recordWorkflowStep(db, ctx.workflowID, {
    functionID,
    name: stepName,
    status: 'failed',
    error: lastError instanceof Error ? lastError.message : String(lastError),
    startedAt,
    completedAt: new Date().toISOString(),
  });
  throw lastError;
}
