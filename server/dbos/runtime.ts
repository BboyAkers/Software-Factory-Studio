import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DBOS, type WorkflowStatus } from '@dbos-inc/dbos-sdk';
import type {
  AgentCycleResult,
  DbosHealth,
  WorkflowDetail,
  WorkflowStatusString,
  WorkflowStepRecord,
  WorkflowSummary,
} from '../../src/contracts';
import type { Actor, Store } from '../../src/mocks/backend/store';
import { recordAudit } from '../../src/mocks/backend/runtime';
import { epicById, workpackById } from '../../src/mocks/backend/workpacks';
import { ApiProblem, invalid } from '../../src/mocks/http';
import {
  WorkflowCancelledError,
  getDbosRuntimeBindings,
  getProjectStateOrThrow,
  markFallbackCancelled,
  persistProjectQuietly,
  runInFallbackContext,
  sendWorkflowSignal,
  setDbosRuntimeBindings,
} from './context';
import {
  buildQueueStatusList,
  dbosPriorityFor,
  fallbackQueueCounts,
  queueForAgent,
  registerDbosQueues,
  withFallbackQueueSlot,
} from './queues';
import {
  copyWorkflowStepsUpTo,
  countWorkflowsByStatus,
  findActiveWorkflowsForProject,
  findLatestWorkflowForWorkpack,
  getWorkflowRunDetail,
  listWorkflowRuns,
  updateWorkflowRun,
  upsertWorkflowRun,
  type ListWorkflowFilters,
} from './store';
import {
  agentRunWorkflow,
  agentRunWorkflowImpl,
  epicWorkflow,
  epicWorkflowImpl,
  setFallbackChildDispatcher,
  workpackWorkflow,
  workpackWorkflowImpl,
  type AgentRunWorkflowInput,
  type ControlSignal,
  type EpicWorkflowInput,
  type SerializableActor,
  type WorkpackWorkflowInput,
} from './workflows';

const APP_NAME = 'software-factory-studio';
const APP_VERSION = process.env.DBOS_APP_VERSION || '0.3.0';

function serializeActor(actor: Actor): SerializableActor {
  return {
    id: actor.id,
    name: actor.name,
    role: actor.role,
    type: actor.type,
  };
}

function makeWorkflowID(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

const activeFallbackTasks = new Map<string, Promise<void>>();

function safeUpdateWorkflowRun(
  db: DatabaseSync,
  workflowID: string,
  patch: Parameters<typeof updateWorkflowRun>[2],
): void {
  try {
    updateWorkflowRun(db, workflowID, patch);
  } catch (err) {
    // Ignore benign ERR_INVALID_STATE if SQLite was closed during shutdown
    const code = (err as { code?: string })?.code;
    if (code !== 'ERR_INVALID_STATE') throw err;
  }
}

// ---------------------------------------------------------------------------
// Fallback background execution runner
// ---------------------------------------------------------------------------

function dispatchFallbackWorkpack(
  workflowID: string,
  input: WorkpackWorkflowInput,
  priority: number,
): void {
  const { db } = getDbosRuntimeBindings();
  const task = withFallbackQueueSlot('q.workpacks', priority, async () => {
    safeUpdateWorkflowRun(db, workflowID, { status: 'PENDING', phase: 'Starting workpack workflow' });
    try {
      const result = await runInFallbackContext(workflowID, () => workpackWorkflowImpl(input));
      safeUpdateWorkflowRun(db, workflowID, {
        status: result.status === 'failed' ? 'ERROR' : 'SUCCESS',
        phase: result.status,
        output: result,
        error: result.status === 'failed' ? 'Workpack failed blocking verification gates.' : null,
        completed: true,
      });
    } catch (err) {
      if (err instanceof WorkflowCancelledError) {
        safeUpdateWorkflowRun(db, workflowID, {
          status: 'CANCELLED',
          phase: 'Cancelled',
          completed: true,
        });
      } else {
        safeUpdateWorkflowRun(db, workflowID, {
          status: 'ERROR',
          phase: 'Error',
          error: err instanceof Error ? err.message : String(err),
          completed: true,
        });
      }
    }
  }).finally(() => {
    activeFallbackTasks.delete(workflowID);
  });
  activeFallbackTasks.set(workflowID, task);
}

function dispatchFallbackEpic(workflowID: string, input: EpicWorkflowInput): void {
  const { db } = getDbosRuntimeBindings();
  const task = withFallbackQueueSlot('q.architect', 10, async () => {
    safeUpdateWorkflowRun(db, workflowID, { status: 'PENDING', phase: 'Stage 1 · Authoring contracts' });
    try {
      const result = await runInFallbackContext(workflowID, () => epicWorkflowImpl(input));
      safeUpdateWorkflowRun(db, workflowID, {
        status: 'SUCCESS',
        phase: result.status,
        output: result,
        completed: true,
      });
    } catch (err) {
      if (err instanceof WorkflowCancelledError) {
        safeUpdateWorkflowRun(db, workflowID, { status: 'CANCELLED', phase: 'Cancelled', completed: true });
      } else {
        safeUpdateWorkflowRun(db, workflowID, {
          status: 'ERROR',
          phase: 'Error',
          error: err instanceof Error ? err.message : String(err),
          completed: true,
        });
      }
    }
  }).finally(() => {
    activeFallbackTasks.delete(workflowID);
  });
  activeFallbackTasks.set(workflowID, task);
}

// ---------------------------------------------------------------------------
// Lifecycle: initDbosRuntime / shutdownDbosRuntime
// ---------------------------------------------------------------------------

export async function initDbosRuntime(store: Store, db: DatabaseSync): Promise<void> {
  setFallbackChildDispatcher(dispatchFallbackWorkpack);

  const systemDatabaseUrl = process.env.DBOS_SYSTEM_DATABASE_URL?.trim() || '';
  if (!systemDatabaseUrl) {
    setDbosRuntimeBindings({
      store,
      db,
      mode: 'sqlite-fallback',
      appName: APP_NAME,
      appVersion: APP_VERSION,
      systemDatabaseConfigured: false,
      postgresConnected: false,
      fallbackReason:
        'DBOS_SYSTEM_DATABASE_URL is not set. Run `npm run dbos:pg:up` and set DBOS_SYSTEM_DATABASE_URL to enable PostgreSQL-backed DBOS durability.',
    });
    console.log(
      '[DBOS] Running in SQLite durable fallback mode (set DBOS_SYSTEM_DATABASE_URL and run `npm run dbos:pg:up` for PostgreSQL DBOS).',
    );
    return;
  }

  try {
    DBOS.setConfig({
      name: APP_NAME,
      applicationVersion: APP_VERSION,
      systemDatabaseUrl,
      logLevel: process.env.DBOS_LOG_LEVEL || 'info',
    });

    await DBOS.launch();
    await registerDbosQueues();

    setDbosRuntimeBindings({
      store,
      db,
      mode: 'dbos-postgres',
      appName: APP_NAME,
      appVersion: APP_VERSION,
      systemDatabaseConfigured: true,
      postgresConnected: true,
      fallbackReason: null,
    });
    console.log(`[DBOS] Launched durable engine against PostgreSQL (${APP_NAME} v${APP_VERSION}).`);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    setDbosRuntimeBindings({
      store,
      db,
      mode: 'sqlite-fallback',
      appName: APP_NAME,
      appVersion: APP_VERSION,
      systemDatabaseConfigured: true,
      postgresConnected: false,
      fallbackReason: `PostgreSQL unavailable (${reason}). Running in SQLite fallback mode — start Postgres with \`npm run dbos:pg:up\`.`,
    });
    console.warn(`[DBOS] Could not connect to PostgreSQL (${reason}). Falling back to SQLite durable runner.`);
  }
}

export async function shutdownDbosRuntime(): Promise<void> {
  for (const wfId of activeFallbackTasks.keys()) {
    markFallbackCancelled(wfId);
  }
  if (activeFallbackTasks.size > 0) {
    await Promise.race([
      Promise.allSettled([...activeFallbackTasks.values()]),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ]);
    activeFallbackTasks.clear();
  }
  if (DBOS.isInitialized()) {
    await DBOS.shutdown({ workflowCompletionTimeoutMS: 5_000 });
  }
}

// ---------------------------------------------------------------------------
// Workflow Starters
// ---------------------------------------------------------------------------

export async function runAgentWorkflow(
  projectId: string,
  agentId: string,
  actor: Actor,
  opts: { model?: string; prompt?: string } = {},
): Promise<AgentCycleResult> {
  const { db, mode } = getDbosRuntimeBindings();
  const queueName = queueForAgent(agentId);
  const workflowID = makeWorkflowID(`agent-${agentId}`);
  const input: AgentRunWorkflowInput = {
    projectId,
    agentId,
    actor: serializeActor(actor),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.prompt ? { prompt: opts.prompt } : {}),
  };

  upsertWorkflowRun(db, {
    workflowID,
    projectId,
    kind: 'agent-run',
    workflowName: 'agentRunWorkflow',
    status: 'ENQUEUED',
    queueName,
    agentId,
    priority: 10,
    phase: 'Enqueued',
    input: [input],
  });

  if (mode === 'dbos-postgres' && DBOS.isInitialized()) {
    try {
      const handle = await DBOS.startWorkflow(agentRunWorkflow, {
        workflowID,
        queueName,
        enqueueOptions: { priority: 10 },
        workflowAttributes: { projectId, agentId, kind: 'agent-run' },
      })(input);
      const result = await handle.getResult();
      updateWorkflowRun(db, workflowID, {
        status: 'SUCCESS',
        phase: 'Completed',
        output: result,
        completed: true,
      });
      return result;
    } catch (err) {
      updateWorkflowRun(db, workflowID, {
        status: 'ERROR',
        phase: 'Failed',
        error: err instanceof Error ? err.message : String(err),
        completed: true,
      });
      throw err;
    }
  }

  return await withFallbackQueueSlot(queueName, 10, async () => {
    try {
      const result = await runInFallbackContext(workflowID, () => agentRunWorkflowImpl(input));
      updateWorkflowRun(db, workflowID, {
        status: 'SUCCESS',
        phase: 'Completed',
        output: result,
        completed: true,
      });
      return result;
    } catch (err) {
      updateWorkflowRun(db, workflowID, {
        status: 'ERROR',
        phase: 'Failed',
        error: err instanceof Error ? err.message : String(err),
        completed: true,
      });
      throw err;
    }
  });
}

export async function startWorkpackWorkflow(
  projectId: string,
  workpackId: string,
  actor: Actor,
  opts: { forkedFrom?: string | null; parentWorkflowID?: string | null } = {},
): Promise<WorkflowSummary> {
  const { db, mode } = getDbosRuntimeBindings();
  const ps = getProjectStateOrThrow(projectId);
  const wp = workpackById(ps, workpackId);

  const priority = dbosPriorityFor(wp.priority, wp.escalatedAt);
  const workflowID = makeWorkflowID(`wp-${wp.id.toLowerCase()}`);
  const input: WorkpackWorkflowInput = {
    projectId,
    workpackId: wp.id,
    actor: serializeActor(actor),
  };

  upsertWorkflowRun(db, {
    workflowID,
    projectId,
    kind: 'workpack',
    workflowName: 'workpackWorkflow',
    status: 'ENQUEUED',
    queueName: 'q.workpacks',
    agentId: wp.assignedAgentId ?? 'architect-prime',
    workpackId: wp.id,
    epicId: wp.epicId,
    priority,
    parentWorkflowID: opts.parentWorkflowID ?? null,
    forkedFrom: opts.forkedFrom ?? null,
    phase: 'Enqueued on q.workpacks',
    input: [input],
  });

  if (mode === 'dbos-postgres' && DBOS.isInitialized()) {
    const handle = await DBOS.startWorkflow(workpackWorkflow, {
      workflowID,
      queueName: 'q.workpacks',
      enqueueOptions: { priority },
      workflowAttributes: {
        projectId,
        workpackId: wp.id,
        epicId: wp.epicId,
        kind: 'workpack',
      },
    })(input);

    // Track terminal outcome in SQLite index asynchronously
    void handle
      .getResult()
      .then((result) => {
        updateWorkflowRun(db, workflowID, {
          status: result.status === 'failed' ? 'ERROR' : 'SUCCESS',
          phase: result.status,
          output: result,
          completed: true,
        });
      })
      .catch((err) => {
        const cancelled = String(err).includes('Cancelled');
        updateWorkflowRun(db, workflowID, {
          status: cancelled ? 'CANCELLED' : 'ERROR',
          phase: cancelled ? 'Cancelled' : 'Error',
          error: cancelled ? null : err instanceof Error ? err.message : String(err),
          completed: true,
        });
      });
  } else {
    dispatchFallbackWorkpack(workflowID, input, priority);
  }

  recordAudit(ps, actor, 'workflow.started', {
    workflowID,
    kind: 'workpack',
    workpackId: wp.id,
    queueName: 'q.workpacks',
    engine: mode,
  });
  persistProjectQuietly(projectId);

  return getWorkflowRunDetail(db, projectId, workflowID)!;
}

export async function startEpicWorkflow(
  projectId: string,
  epicId: string,
  actor: Actor,
): Promise<WorkflowSummary> {
  const { db, mode } = getDbosRuntimeBindings();
  const ps = getProjectStateOrThrow(projectId);
  const epic = epicById(ps, epicId);
  const workflowID = makeWorkflowID(`epic-${epic.id.toLowerCase()}`);
  const input: EpicWorkflowInput = {
    projectId,
    epicId: epic.id,
    actor: serializeActor(actor),
  };

  upsertWorkflowRun(db, {
    workflowID,
    projectId,
    kind: 'epic',
    workflowName: 'epicWorkflow',
    status: 'ENQUEUED',
    queueName: 'q.architect',
    agentId: 'architect-prime',
    epicId: epic.id,
    priority: dbosPriorityFor(epic.priority),
    phase: 'Enqueued on q.architect',
    input: [input],
  });

  if (mode === 'dbos-postgres' && DBOS.isInitialized()) {
    const handle = await DBOS.startWorkflow(epicWorkflow, {
      workflowID,
      queueName: 'q.architect',
      enqueueOptions: { priority: dbosPriorityFor(epic.priority) },
      workflowAttributes: { projectId, epicId: epic.id, kind: 'epic' },
    })(input);

    void handle
      .getResult()
      .then((result) => {
        updateWorkflowRun(db, workflowID, {
          status: 'SUCCESS',
          phase: result.status,
          output: result,
          completed: true,
        });
      })
      .catch((err) => {
        const cancelled = String(err).includes('Cancelled');
        updateWorkflowRun(db, workflowID, {
          status: cancelled ? 'CANCELLED' : 'ERROR',
          phase: cancelled ? 'Cancelled' : 'Error',
          error: cancelled ? null : err instanceof Error ? err.message : String(err),
          completed: true,
        });
      });
  } else {
    dispatchFallbackEpic(workflowID, input);
  }

  recordAudit(ps, actor, 'workflow.started', {
    workflowID,
    kind: 'epic',
    epicId: epic.id,
    queueName: 'q.architect',
    engine: mode,
  });
  persistProjectQuietly(projectId);

  return getWorkflowRunDetail(db, projectId, workflowID)!;
}

// ---------------------------------------------------------------------------
// Signals (Pause, Resume, Steer, Cancel)
// ---------------------------------------------------------------------------

export async function signalWorkpackWorkflow(
  projectId: string,
  workpackId: string,
  signal: ControlSignal,
): Promise<void> {
  const { db, mode } = getDbosRuntimeBindings();
  const latest = findLatestWorkflowForWorkpack(db, projectId, workpackId);
  if (!latest) return;

  if (signal.type === 'cancel') {
    if (mode === 'dbos-postgres' && DBOS.isInitialized()) {
      try {
        await DBOS.cancelWorkflow(latest.workflowID, { cancelChildren: true });
      } catch {
        // ignore if already terminal
      }
    } else {
      markFallbackCancelled(latest.workflowID);
    }
    updateWorkflowRun(db, latest.workflowID, { status: 'CANCELLED', phase: 'Cancelled', completed: true });
    return;
  }

  const topic = signal.type === 'steer' ? 'steer' : 'control';
  await sendWorkflowSignal(latest.workflowID, signal, topic);
}

export async function signalProjectWorkflows(
  projectId: string,
  signal: ControlSignal,
): Promise<void> {
  const { db } = getDbosRuntimeBindings();
  const active = findActiveWorkflowsForProject(db, projectId);
  await Promise.all(
    active.map((wf) =>
      sendWorkflowSignal(wf.workflowID, signal, signal.type === 'steer' ? 'steer' : 'control'),
    ),
  );
}

// ---------------------------------------------------------------------------
// Observability & Administration (List, Inspect, Cancel, Resume, Fork, Health)
// ---------------------------------------------------------------------------

function mergeDbosStatus(local: WorkflowSummary, remote: WorkflowStatus | undefined): WorkflowSummary {
  if (!remote) return local;
  return {
    ...local,
    status: (remote.status as WorkflowStatusString) || local.status,
    recoveryAttempts: remote.recoveryAttempts ?? local.recoveryAttempts,
    updatedAt: remote.updatedAt ? new Date(remote.updatedAt).toISOString() : local.updatedAt,
    completedAt: remote.completedAt ? new Date(remote.completedAt).toISOString() : local.completedAt,
    error: remote.error ? String(remote.error) : local.error,
  };
}

export async function listProjectWorkflows(
  projectId: string,
  filters: ListWorkflowFilters = {},
): Promise<WorkflowSummary[]> {
  const { db, mode } = getDbosRuntimeBindings();
  const local = listWorkflowRuns(db, projectId, filters);

  if (mode === 'dbos-postgres' && DBOS.isInitialized() && local.length > 0) {
    try {
      const remoteList = await DBOS.listWorkflows({
        workflowIDs: local.map((w) => w.workflowID),
        loadInput: false,
        loadOutput: false,
      });
      const byId = new Map(remoteList.map((w) => [w.workflowID, w]));
      return local.map((w) => mergeDbosStatus(w, byId.get(w.workflowID)));
    } catch {
      return local;
    }
  }

  return local;
}

export async function getProjectWorkflowDetail(
  projectId: string,
  workflowID: string,
): Promise<WorkflowDetail> {
  const { db, mode } = getDbosRuntimeBindings();
  const detail = getWorkflowRunDetail(db, projectId, workflowID);
  if (!detail) {
    throw new ApiProblem(404, 'not_found', `Workflow "${workflowID}" was not found.`);
  }

  if (mode === 'dbos-postgres' && DBOS.isInitialized()) {
    try {
      const [status, dbosSteps] = await Promise.all([
        DBOS.getWorkflowStatus(workflowID),
        DBOS.listWorkflowSteps(workflowID),
      ]);
      const merged = mergeDbosStatus(detail, status ?? undefined);
      const steps: WorkflowStepRecord[] =
        dbosSteps && dbosSteps.length > 0
          ? dbosSteps.map((s) => ({
              functionID: s.functionID,
              name: s.name,
              status: s.error ? 'failed' : 'completed',
              output: s.output,
              error: s.error ? s.error.message : null,
              childWorkflowID: s.childWorkflowID ?? null,
              startedAt: s.startedAtEpochMs ? new Date(s.startedAtEpochMs).toISOString() : null,
              completedAt: s.completedAtEpochMs ? new Date(s.completedAtEpochMs).toISOString() : null,
            }))
          : detail.steps;

      return {
        ...detail,
        ...merged,
        stepsCount: steps.length,
        steps,
      };
    } catch {
      return detail;
    }
  }

  return detail;
}

export async function cancelProjectWorkflow(
  projectId: string,
  workflowID: string,
  actor: Actor,
): Promise<WorkflowDetail> {
  const { db, mode } = getDbosRuntimeBindings();
  const existing = getWorkflowRunDetail(db, projectId, workflowID);
  if (!existing) {
    throw new ApiProblem(404, 'not_found', `Workflow "${workflowID}" was not found.`);
  }

  if (mode === 'dbos-postgres' && DBOS.isInitialized()) {
    await DBOS.cancelWorkflow(workflowID, { cancelChildren: true });
  } else {
    markFallbackCancelled(workflowID);
  }

  updateWorkflowRun(db, workflowID, { status: 'CANCELLED', phase: 'Cancelled', completed: true });
  const ps = getProjectStateOrThrow(projectId);
  recordAudit(ps, actor, 'workflow.cancelled', { workflowID, kind: existing.kind });
  persistProjectQuietly(projectId);

  return await getProjectWorkflowDetail(projectId, workflowID);
}

export async function resumeProjectWorkflow(
  projectId: string,
  workflowID: string,
  actor: Actor,
): Promise<WorkflowDetail> {
  const { db, mode } = getDbosRuntimeBindings();
  const existing = getWorkflowRunDetail(db, projectId, workflowID);
  if (!existing) {
    throw new ApiProblem(404, 'not_found', `Workflow "${workflowID}" was not found.`);
  }

  if (existing.status === 'SUCCESS') {
    throw invalid([{ path: 'workflowID', message: 'Completed workflows cannot be resumed; fork from a step instead.', code: 'already_completed' }]);
  }

  if (mode === 'dbos-postgres' && DBOS.isInitialized()) {
    await DBOS.resumeWorkflow(workflowID);
    updateWorkflowRun(db, workflowID, {
      status: 'ENQUEUED',
      phase: 'Resumed from last completed step',
      recoveryAttempts: existing.recoveryAttempts + 1,
      error: null,
    });
  } else {
    updateWorkflowRun(db, workflowID, {
      status: 'ENQUEUED',
      phase: 'Resumed from SQLite checkpoint',
      recoveryAttempts: existing.recoveryAttempts + 1,
      error: null,
    });
    const firstArg = existing.input?.[0];
    if (existing.kind === 'workpack' && firstArg && typeof firstArg === 'object') {
      dispatchFallbackWorkpack(workflowID, firstArg as WorkpackWorkflowInput, existing.priority);
    } else if (existing.kind === 'epic' && firstArg && typeof firstArg === 'object') {
      dispatchFallbackEpic(workflowID, firstArg as EpicWorkflowInput);
    }
  }

  const ps = getProjectStateOrThrow(projectId);
  recordAudit(ps, actor, 'workflow.resumed', { workflowID, kind: existing.kind });
  persistProjectQuietly(projectId);

  return await getProjectWorkflowDetail(projectId, workflowID);
}

export async function forkProjectWorkflow(
  projectId: string,
  workflowID: string,
  startStep: number,
  actor: Actor,
  queueName?: string,
): Promise<WorkflowDetail> {
  const { db, mode } = getDbosRuntimeBindings();
  const existing = getWorkflowRunDetail(db, projectId, workflowID);
  if (!existing) {
    throw new ApiProblem(404, 'not_found', `Workflow "${workflowID}" was not found.`);
  }

  const maxStep = Math.max(1, existing.steps.length);
  const clampedStep = Math.min(Math.max(1, startStep), maxStep);
  const newWorkflowID = makeWorkflowID(`${existing.kind}-fork`);
  const targetQueue = queueName ?? existing.queueName ?? 'q.workpacks';

  upsertWorkflowRun(db, {
    workflowID: newWorkflowID,
    projectId,
    kind: existing.kind,
    workflowName: existing.workflowName,
    status: 'ENQUEUED',
    queueName: targetQueue,
    agentId: existing.agentId,
    workpackId: existing.workpackId,
    epicId: existing.epicId,
    priority: existing.priority,
    forkedFrom: workflowID,
    phase: `Forked from step ${clampedStep}`,
    input: existing.input ?? [],
  });

  if (mode === 'dbos-postgres' && DBOS.isInitialized()) {
    await DBOS.forkWorkflow(workflowID, clampedStep, {
      newWorkflowID,
      queueName: targetQueue,
    });
  } else {
    copyWorkflowStepsUpTo(db, workflowID, newWorkflowID, clampedStep);
    const firstArg = existing.input?.[0];
    if (existing.kind === 'workpack' && firstArg && typeof firstArg === 'object') {
      dispatchFallbackWorkpack(newWorkflowID, firstArg as WorkpackWorkflowInput, existing.priority);
    } else if (existing.kind === 'epic' && firstArg && typeof firstArg === 'object') {
      dispatchFallbackEpic(newWorkflowID, firstArg as EpicWorkflowInput);
    } else if (existing.kind === 'agent-run' && firstArg && typeof firstArg === 'object') {
      void withFallbackQueueSlot(targetQueue, existing.priority, async () => {
        try {
          const res = await runInFallbackContext(newWorkflowID, () =>
            agentRunWorkflowImpl(firstArg as AgentRunWorkflowInput),
          );
          updateWorkflowRun(db, newWorkflowID, {
            status: 'SUCCESS',
            phase: 'Completed',
            output: res,
            completed: true,
          });
        } catch (err) {
          updateWorkflowRun(db, newWorkflowID, {
            status: 'ERROR',
            phase: 'Error',
            error: err instanceof Error ? err.message : String(err),
            completed: true,
          });
        }
      });
    }
  }

  const ps = getProjectStateOrThrow(projectId);
  recordAudit(ps, actor, 'workflow.forked', {
    sourceWorkflowID: workflowID,
    newWorkflowID,
    startStep: clampedStep,
    kind: existing.kind,
  });
  persistProjectQuietly(projectId);

  return await getProjectWorkflowDetail(projectId, newWorkflowID);
}

export async function getDbosHealth(projectId: string): Promise<DbosHealth> {
  const bindings = getDbosRuntimeBindings();
  const counts = countWorkflowsByStatus(bindings.db, projectId);
  const queueCounts = new Map<string, { activeCount: number; enqueuedCount: number }>();

  if (bindings.mode === 'dbos-postgres' && DBOS.isInitialized()) {
    try {
      const queued = await DBOS.listQueuedWorkflows({ loadInput: false, loadOutput: false });
      for (const wf of queued) {
        if (!wf.queueName) continue;
        const curr = queueCounts.get(wf.queueName) ?? { activeCount: 0, enqueuedCount: 0 };
        if (wf.status === 'PENDING') curr.activeCount += 1;
        else if (wf.status === 'ENQUEUED' || wf.status === 'DELAYED') curr.enqueuedCount += 1;
        queueCounts.set(wf.queueName, curr);
      }
    } catch {
      // fall through to SQLite counts
    }
  } else {
    const activeRows = listWorkflowRuns(bindings.db, projectId, { status: 'active', limit: 250 });
    for (const wf of activeRows) {
      if (!wf.queueName) continue;
      const curr = queueCounts.get(wf.queueName) ?? fallbackQueueCounts(wf.queueName);
      if (wf.status === 'PENDING') curr.activeCount = Math.max(curr.activeCount, 1);
      if (wf.status === 'ENQUEUED' || wf.status === 'DELAYED') curr.enqueuedCount += 1;
      queueCounts.set(wf.queueName, curr);
    }
  }

  return {
    mode: bindings.mode,
    dbosInitialized: DBOS.isInitialized(),
    appName: bindings.appName,
    appVersion: bindings.appVersion,
    systemDatabaseConfigured: bindings.systemDatabaseConfigured,
    postgresConnected: bindings.postgresConnected,
    fallbackReason: bindings.fallbackReason,
    queues: buildQueueStatusList(queueCounts),
    counts,
  };
}
