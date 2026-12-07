import type {
  DbosHealth,
  Priority,
  WorkflowDetail,
  WorkflowQueueStatus,
  WorkflowStatusString,
  WorkflowStepRecord,
  WorkflowSummary,
} from '../../contracts';
import { CAPACITY } from '../../domain/queue';
import { invalid, notFound } from '../http';
import { nowIso, recordAudit } from './runtime';
import type { Actor, ProjectState } from './store';
import { beginSynthesis } from './simulator';
import { epicById, transition, workpackById } from './workpacks';

const QUEUE_DEFS: readonly Omit<WorkflowQueueStatus, 'activeCount' | 'enqueuedCount'>[] = [
  { name: 'q.workpacks', agentId: null, globalConcurrency: CAPACITY, workerConcurrency: CAPACITY, rateLimit: null },
  { name: 'q.architect', agentId: 'architect-prime', globalConcurrency: 4, workerConcurrency: 4, rateLimit: { limitPerPeriod: 20, periodSec: 60 } },
  { name: 'q.codecraft', agentId: 'codecraft', globalConcurrency: CAPACITY, workerConcurrency: CAPACITY, rateLimit: { limitPerPeriod: 30, periodSec: 60 } },
  { name: 'q.gatekeeper', agentId: 'gatekeeper', globalConcurrency: 6, workerConcurrency: 6, rateLimit: null },
  { name: 'q.secops', agentId: 'secops-vanguard', globalConcurrency: 4, workerConcurrency: 4, rateLimit: null },
  { name: 'q.docuforge', agentId: 'docuforge', globalConcurrency: 4, workerConcurrency: 4, rateLimit: null },
  { name: 'q.sentrywatch', agentId: 'sentrywatch', globalConcurrency: 2, workerConcurrency: 2, rateLimit: { limitPerPeriod: 10, periodSec: 60 } },
];

const AGENT_QUEUE: Record<string, string> = {
  'architect-prime': 'q.architect',
  codecraft: 'q.codecraft',
  gatekeeper: 'q.gatekeeper',
  'secops-vanguard': 'q.secops',
  docuforge: 'q.docuforge',
  sentrywatch: 'q.sentrywatch',
};

function priorityNum(priority: Priority, escalatedAt?: string | null): number {
  if (priority === 'P0 Blocker' || escalatedAt) return 1;
  if (priority === 'P1 High') return 10;
  return 100;
}

function statusFromWorkpack(status: string, paused: boolean): WorkflowStatusString {
  if (status === 'queued') return 'ENQUEUED';
  if (status === 'planning' || status === 'in-progress' || status === 'verification') {
    return paused ? 'SUSPENDED' : 'PENDING';
  }
  if (status === 'awaiting-review' || status === 'done') return 'SUCCESS';
  if (status === 'failed') return 'ERROR';
  if (status === 'cancelled') return 'CANCELLED';
  return 'PENDING';
}

function buildStepsForWorkpack(ps: ProjectState, wpId: string): WorkflowStepRecord[] {
  const wp = ps.workpacks.find((w) => w.id === wpId);
  if (!wp) return [];
  const steps: WorkflowStepRecord[] = [];
  if (wp.status !== 'queued') {
    steps.push({
      functionID: 1,
      name: 'admitAndPlanWorkpack',
      status: 'completed',
      output: { attachedContracts: (ps.attached.get(wp.id) ?? []).length, branch: wp.branch },
      error: null,
      childWorkflowID: null,
      startedAt: wp.createdAt,
      completedAt: wp.startedAt ?? wp.createdAt,
    });
  }
  if (['in-progress', 'verification', 'awaiting-review', 'done', 'failed'].includes(wp.status)) {
    const synthDone = wp.status !== 'in-progress';
    steps.push({
      functionID: 2,
      name: `startSynthesisAttempt:${wp.attempt}`,
      status: 'completed',
      output: { attempt: wp.attempt, agentId: 'codecraft' },
      error: null,
      childWorkflowID: null,
      startedAt: wp.startedAt ?? wp.createdAt,
      completedAt: wp.startedAt ?? wp.createdAt,
    });
    steps.push({
      functionID: 3,
      name: `executeCodecraftSynthesis:${wp.attempt}`,
      status: synthDone ? 'completed' : 'running',
      output: synthDone
        ? { commitSha: wp.commitSha, linesAdded: wp.linesAdded, tokens: wp.tokensConsumed }
        : { completeness: wp.completeness },
      error: null,
      childWorkflowID: null,
      startedAt: wp.startedAt ?? wp.createdAt,
      completedAt: synthDone ? (wp.completedAt ?? wp.endedAt ?? nowIso(ps.store)) : null,
    });
  }
  if (['verification', 'awaiting-review', 'done', 'failed'].includes(wp.status)) {
    const gatesDone = wp.status !== 'verification';
    steps.push({
      functionID: 4,
      name: `runVerificationGates:${wp.attempt}`,
      status: !gatesDone ? 'running' : wp.status === 'failed' ? 'failed' : 'completed',
      output: wp.gateSummary ?? undefined,
      error: wp.status === 'failed' ? wp.failureReason : null,
      childWorkflowID: null,
      startedAt: wp.startedAt ?? wp.createdAt,
      completedAt: gatesDone ? (wp.completedAt ?? wp.endedAt ?? nowIso(ps.store)) : null,
    });
  }
  if (wp.status === 'awaiting-review' || wp.status === 'done') {
    steps.push({
      functionID: 5,
      name: 'finalizeWorkpack',
      status: 'completed',
      output: { status: wp.status, prNumber: wp.prNumber },
      error: null,
      childWorkflowID: null,
      startedAt: wp.completedAt ?? wp.createdAt,
      completedAt: wp.completedAt ?? nowIso(ps.store),
    });
  }
  return steps;
}

/** Synthesize DBOS workflow entries from active/recent workpacks on first access, merged with manually triggered ones. */
function allMockWorkflows(ps: ProjectState): WorkflowDetail[] {
  const explicitById = new Map(ps.workflows.map((w) => [w.workflowID, w]));
  const explicitWpIds = new Set(
    ps.workflows.filter((w) => w.kind === 'workpack' && w.workpackId).map((w) => w.workpackId!),
  );

  const derived: WorkflowDetail[] = [];
  for (const wp of ps.workpacks.filter((w) => !w.archived).slice(0, 24)) {
    if (explicitWpIds.has(wp.id)) continue;
    const wfId = `wp-${wp.id.toLowerCase()}-dbos`;
    if (explicitById.has(wfId)) continue;
    const steps = buildStepsForWorkpack(ps, wp.id);
    derived.push({
      workflowID: wfId,
      projectId: ps.project.id,
      kind: 'workpack',
      workflowName: 'workpackWorkflow',
      status: statusFromWorkpack(wp.status, wp.paused),
      queueName: 'q.workpacks',
      agentId: wp.assignedAgentId ?? 'architect-prime',
      workpackId: wp.id,
      epicId: wp.epicId,
      priority: priorityNum(wp.priority, wp.escalatedAt),
      recoveryAttempts: Math.max(0, wp.attempt - 1),
      parentWorkflowID: null,
      forkedFrom: wp.forkOf ? `wp-${wp.forkOf.toLowerCase()}-dbos` : null,
      phase: wp.paused ? 'Paused (awaiting resume signal)' : (wp.phaseName ?? wp.status),
      stepsCount: steps.length,
      createdAt: wp.createdAt,
      updatedAt: wp.completedAt ?? wp.endedAt ?? wp.startedAt ?? wp.createdAt,
      completedAt: wp.completedAt ?? wp.endedAt ?? null,
      error: wp.status === 'failed' ? wp.failureReason : null,
      output: wp.status === 'done' || wp.status === 'awaiting-review'
        ? { workpackId: wp.id, status: wp.status, prNumber: wp.prNumber }
        : undefined,
      steps,
      events: { phase: wp.phaseName ?? wp.status },
      input: [{ projectId: ps.project.id, workpackId: wp.id }],
    });
  }

  return [...ps.workflows, ...derived].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

function toSummary(detail: WorkflowDetail): WorkflowSummary {
  const { steps: _steps, events: _events, input: _input, ...summary } = detail;
  return summary;
}

export function listMockWorkflows(
  ps: ProjectState,
  filters: {
    kind?: string | null;
    status?: string | null;
    agentId?: string | null;
    workpackId?: string | null;
    epicId?: string | null;
    queueName?: string | null;
    limit?: number;
  } = {},
): WorkflowSummary[] {
  const limit = Math.min(Math.max(filters.limit ?? 100, 1), 250);
  return allMockWorkflows(ps)
    .filter((w) => {
      if (filters.kind && filters.kind !== 'all' && w.kind !== filters.kind) return false;
      if (filters.status && filters.status !== 'all') {
        if (filters.status === 'active') {
          if (!['PENDING', 'ENQUEUED', 'DELAYED', 'SUSPENDED'].includes(w.status)) return false;
        } else if (w.status !== filters.status) {
          return false;
        }
      }
      if (filters.agentId && w.agentId !== filters.agentId) return false;
      if (filters.workpackId && w.workpackId !== filters.workpackId) return false;
      if (filters.epicId && w.epicId !== filters.epicId) return false;
      if (filters.queueName && w.queueName !== filters.queueName) return false;
      return true;
    })
    .slice(0, limit)
    .map(toSummary);
}

export function getMockWorkflowDetail(ps: ProjectState, workflowID: string): WorkflowDetail {
  const found = allMockWorkflows(ps).find((w) => w.workflowID === workflowID);
  if (!found) throw notFound('Workflow', workflowID);
  return found;
}

export function mockDbosHealth(ps: ProjectState): DbosHealth {
  const list = allMockWorkflows(ps);
  const counts = { pending: 0, enqueued: 0, success: 0, error: 0, cancelled: 0 };
  const qMap = new Map<string, { activeCount: number; enqueuedCount: number }>();

  for (const w of list) {
    if (w.status === 'PENDING' || w.status === 'SUSPENDED') counts.pending += 1;
    else if (w.status === 'ENQUEUED' || w.status === 'DELAYED') counts.enqueued += 1;
    else if (w.status === 'SUCCESS') counts.success += 1;
    else if (w.status === 'ERROR' || w.status === 'MAX_RECOVERY_ATTEMPTS_EXCEEDED') counts.error += 1;
    else if (w.status === 'CANCELLED') counts.cancelled += 1;

    if (w.queueName) {
      const curr = qMap.get(w.queueName) ?? { activeCount: 0, enqueuedCount: 0 };
      if (w.status === 'PENDING') curr.activeCount += 1;
      else if (w.status === 'ENQUEUED' || w.status === 'DELAYED') curr.enqueuedCount += 1;
      qMap.set(w.queueName, curr);
    }
  }

  return {
    mode: 'sqlite-fallback',
    dbosInitialized: false,
    appName: 'software-factory-studio',
    appVersion: '0.3.0',
    systemDatabaseConfigured: false,
    postgresConnected: false,
    fallbackReason: 'Running in browser simulation mode. Connect the Node server with PostgreSQL (`npm run dbos:pg:up` + `npm run server`) for live DBOS durability.',
    queues: QUEUE_DEFS.map((q) => ({
      ...q,
      activeCount: qMap.get(q.name)?.activeCount ?? 0,
      enqueuedCount: qMap.get(q.name)?.enqueuedCount ?? 0,
    })),
    counts,
  };
}

export function recordMockAgentRunWorkflow(
  ps: ProjectState,
  agentId: string,
  result: { processed: number; filed: number },
): string {
  const now = nowIso(ps.store);
  const workflowID = `agent-${agentId}-${Date.now().toString(36)}`;
  const queueName = AGENT_QUEUE[agentId] ?? 'q.workpacks';
  const detail: WorkflowDetail = {
    workflowID,
    projectId: ps.project.id,
    kind: 'agent-run',
    workflowName: 'agentRunWorkflow',
    status: 'SUCCESS',
    queueName,
    agentId,
    workpackId: null,
    epicId: null,
    priority: 10,
    recoveryAttempts: 0,
    parentWorkflowID: null,
    forkedFrom: null,
    phase: 'Completed',
    stepsCount: 2,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
    error: null,
    output: { ...result, agentId, workflowID },
    steps: [
      { functionID: 1, name: 'resolveProviderAndModel', status: 'completed', output: { agentId }, error: null, childWorkflowID: null, startedAt: now, completedAt: now },
      { functionID: 2, name: 'runSimulatedIntakeCycle', status: 'completed', output: result, error: null, childWorkflowID: null, startedAt: now, completedAt: now },
    ],
    events: { phase: 'Completed', result },
    input: [{ projectId: ps.project.id, agentId }],
  };
  ps.workflows.unshift(detail);
  return workflowID;
}

export function startMockWorkpackWorkflow(ps: ProjectState, workpackId: string, actor: Actor): WorkflowSummary {
  const wp = workpackById(ps, workpackId);
  const now = nowIso(ps.store);
  if (wp.status === 'queued') {
    transition(ps, wp, 'planning', { actor: 'orchestrator' });
    beginSynthesis(ps, wp.id);
  }
  const workflowID = `wp-${wp.id.toLowerCase()}-${Date.now().toString(36)}`;
  const steps = buildStepsForWorkpack(ps, wp.id);
  const detail: WorkflowDetail = {
    workflowID,
    projectId: ps.project.id,
    kind: 'workpack',
    workflowName: 'workpackWorkflow',
    status: statusFromWorkpack(wp.status, wp.paused),
    queueName: 'q.workpacks',
    agentId: wp.assignedAgentId ?? 'codecraft',
    workpackId: wp.id,
    epicId: wp.epicId,
    priority: priorityNum(wp.priority, wp.escalatedAt),
    recoveryAttempts: 0,
    parentWorkflowID: null,
    forkedFrom: null,
    phase: wp.phaseName ?? wp.status,
    stepsCount: steps.length,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    error: null,
    steps,
    events: { phase: wp.phaseName ?? wp.status },
    input: [{ projectId: ps.project.id, workpackId: wp.id }],
  };
  ps.workflows.unshift(detail);
  recordAudit(ps, actor, 'workflow.started', { workflowID, kind: 'workpack', workpackId: wp.id });
  return toSummary(detail);
}

export function startMockEpicWorkflow(ps: ProjectState, epicId: string, actor: Actor): WorkflowSummary {
  const epic = epicById(ps, epicId);
  const now = nowIso(ps.store);
  const workflowID = `epic-${epic.id.toLowerCase()}-${Date.now().toString(36)}`;
  const detail: WorkflowDetail = {
    workflowID,
    projectId: ps.project.id,
    kind: 'epic',
    workflowName: 'epicWorkflow',
    status: 'SUCCESS',
    queueName: 'q.architect',
    agentId: 'architect-prime',
    workpackId: null,
    epicId: epic.id,
    priority: priorityNum(epic.priority),
    recoveryAttempts: 0,
    parentWorkflowID: null,
    forkedFrom: null,
    phase: epic.status,
    stepsCount: 3,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
    error: null,
    output: { epicId: epic.id, workpackIds: epic.workpackIds },
    steps: [
      { functionID: 1, name: 'authorEpicContracts', status: 'completed', output: { epicId: epic.id }, error: null, childWorkflowID: null, startedAt: now, completedAt: now },
      { functionID: 2, name: 'decomposeEpicDag', status: 'completed', output: { workpackCount: epic.workpackIds.length }, error: null, childWorkflowID: null, startedAt: now, completedAt: now },
      { functionID: 3, name: 'finalizeEpicDispatch', status: 'completed', output: { status: epic.status }, error: null, childWorkflowID: null, startedAt: now, completedAt: now },
    ],
    events: { phase: epic.status },
    input: [{ projectId: ps.project.id, epicId: epic.id }],
  };
  ps.workflows.unshift(detail);
  recordAudit(ps, actor, 'workflow.started', { workflowID, kind: 'epic', epicId: epic.id });
  return toSummary(detail);
}

export function cancelMockWorkflow(ps: ProjectState, workflowID: string, actor: Actor): WorkflowDetail {
  const existing = getMockWorkflowDetail(ps, workflowID);
  const now = nowIso(ps.store);
  const updated: WorkflowDetail = {
    ...existing,
    status: 'CANCELLED',
    phase: 'Cancelled',
    updatedAt: now,
    completedAt: now,
  };
  const idx = ps.workflows.findIndex((w) => w.workflowID === workflowID);
  if (idx >= 0) ps.workflows[idx] = updated;
  else ps.workflows.unshift(updated);
  recordAudit(ps, actor, 'workflow.cancelled', { workflowID, kind: existing.kind });
  return updated;
}

export function resumeMockWorkflow(ps: ProjectState, workflowID: string, actor: Actor): WorkflowDetail {
  const existing = getMockWorkflowDetail(ps, workflowID);
  if (existing.status === 'SUCCESS') {
    throw invalid([{ path: 'workflowID', message: 'Completed workflows cannot be resumed; fork from a step instead.', code: 'already_completed' }]);
  }
  const now = nowIso(ps.store);
  const updated: WorkflowDetail = {
    ...existing,
    status: 'PENDING',
    phase: 'Resumed from last checkpoint',
    recoveryAttempts: existing.recoveryAttempts + 1,
    error: null,
    updatedAt: now,
    completedAt: null,
  };
  const idx = ps.workflows.findIndex((w) => w.workflowID === workflowID);
  if (idx >= 0) ps.workflows[idx] = updated;
  else ps.workflows.unshift(updated);
  recordAudit(ps, actor, 'workflow.resumed', { workflowID, kind: existing.kind });
  return updated;
}

export function forkMockWorkflow(
  ps: ProjectState,
  workflowID: string,
  startStep: number,
  actor: Actor,
  queueName?: string,
): WorkflowDetail {
  const existing = getMockWorkflowDetail(ps, workflowID);
  const now = nowIso(ps.store);
  const clamped = Math.min(Math.max(1, startStep), Math.max(1, existing.steps.length));
  const newWorkflowID = `${existing.kind}-fork-${Date.now().toString(36)}`;
  const forked: WorkflowDetail = {
    ...existing,
    workflowID: newWorkflowID,
    status: 'PENDING',
    queueName: queueName ?? existing.queueName,
    forkedFrom: workflowID,
    phase: `Forked from step ${clamped}`,
    recoveryAttempts: 0,
    error: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    steps: existing.steps.filter((s) => s.functionID < clamped),
    stepsCount: existing.steps.filter((s) => s.functionID < clamped).length,
  };
  ps.workflows.unshift(forked);
  recordAudit(ps, actor, 'workflow.forked', {
    sourceWorkflowID: workflowID,
    newWorkflowID,
    startStep: clamped,
    kind: existing.kind,
  });
  return forked;
}
