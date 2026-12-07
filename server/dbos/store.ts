import type { DatabaseSync } from 'node:sqlite';
import type {
  WorkflowDetail,
  WorkflowKind,
  WorkflowStatusString,
  WorkflowStepRecord,
  WorkflowSummary,
} from '../../src/contracts';

export interface WorkflowRunInsert {
  workflowID: string;
  projectId: string;
  kind: WorkflowKind;
  workflowName: string;
  status: WorkflowStatusString;
  queueName?: string | null;
  agentId?: string | null;
  workpackId?: string | null;
  epicId?: string | null;
  priority?: number;
  recoveryAttempts?: number;
  parentWorkflowID?: string | null;
  forkedFrom?: string | null;
  phase?: string | null;
  input?: unknown[];
}

interface WorkflowRunRow {
  workflowID: string;
  projectId: string;
  kind: string;
  workflowName: string;
  status: string;
  queueName: string | null;
  agentId: string | null;
  workpackId: string | null;
  epicId: string | null;
  priority: number;
  recoveryAttempts: number;
  parentWorkflowID: string | null;
  forkedFrom: string | null;
  phase: string | null;
  inputJson: string;
  outputJson: string | null;
  eventsJson: string;
  error: string | null;
  createdAt: string;
  updatedAt: string | null;
  completedAt: string | null;
  stepsCount?: number;
}

interface WorkflowStepRow {
  workflowID: string;
  functionID: number;
  name: string;
  status: string;
  outputJson: string | null;
  error: string | null;
  childWorkflowID: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify(String(value));
  }
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function upsertWorkflowRun(db: DatabaseSync, entry: WorkflowRunInsert): void {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO workflow_runs (
      workflowID, projectId, kind, workflowName, status, queueName, agentId, workpackId, epicId,
      priority, recoveryAttempts, parentWorkflowID, forkedFrom, phase, inputJson, createdAt, updatedAt
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(workflowID) DO UPDATE SET
      status = excluded.status,
      queueName = COALESCE(excluded.queueName, workflow_runs.queueName),
      agentId = COALESCE(excluded.agentId, workflow_runs.agentId),
      phase = COALESCE(excluded.phase, workflow_runs.phase),
      recoveryAttempts = excluded.recoveryAttempts,
      updatedAt = excluded.updatedAt;
  `).run(
    entry.workflowID,
    entry.projectId,
    entry.kind,
    entry.workflowName,
    entry.status,
    entry.queueName ?? null,
    entry.agentId ?? null,
    entry.workpackId ?? null,
    entry.epicId ?? null,
    entry.priority ?? 100,
    entry.recoveryAttempts ?? 0,
    entry.parentWorkflowID ?? null,
    entry.forkedFrom ?? null,
    entry.phase ?? null,
    safeJsonStringify(entry.input ?? []),
    now,
    now,
  );
}

export function updateWorkflowRun(
  db: DatabaseSync,
  workflowID: string,
  patch: {
    status?: WorkflowStatusString;
    phase?: string | null;
    agentId?: string | null;
    output?: unknown;
    error?: string | null;
    recoveryAttempts?: number;
    completed?: boolean;
  },
): void {
  const existing = db
    .prepare('SELECT workflowID, status, phase, agentId, outputJson, error, recoveryAttempts, completedAt FROM workflow_runs WHERE workflowID = ?')
    .get(workflowID) as
    | {
        workflowID: string;
        status: string;
        phase: string | null;
        agentId: string | null;
        outputJson: string | null;
        error: string | null;
        recoveryAttempts: number;
        completedAt: string | null;
      }
    | undefined;

  if (!existing) return;

  const now = new Date().toISOString();
  const nextStatus = patch.status ?? existing.status;
  const isTerminal =
    patch.completed ||
    nextStatus === 'SUCCESS' ||
    nextStatus === 'ERROR' ||
    nextStatus === 'CANCELLED' ||
    nextStatus === 'MAX_RECOVERY_ATTEMPTS_EXCEEDED';

  db.prepare(`
    UPDATE workflow_runs
    SET status = ?,
        phase = ?,
        agentId = ?,
        outputJson = ?,
        error = ?,
        recoveryAttempts = ?,
        updatedAt = ?,
        completedAt = ?
    WHERE workflowID = ?
  `).run(
    nextStatus,
    patch.phase !== undefined ? patch.phase : existing.phase,
    patch.agentId !== undefined ? patch.agentId : existing.agentId,
    patch.output !== undefined ? safeJsonStringify(patch.output) : existing.outputJson,
    patch.error !== undefined ? patch.error : existing.error,
    patch.recoveryAttempts !== undefined ? patch.recoveryAttempts : existing.recoveryAttempts,
    now,
    isTerminal ? (existing.completedAt ?? now) : null,
    workflowID,
  );
}

export function setWorkflowRunEvent(
  db: DatabaseSync,
  workflowID: string,
  key: string,
  value: unknown,
): void {
  const row = db
    .prepare('SELECT eventsJson FROM workflow_runs WHERE workflowID = ?')
    .get(workflowID) as { eventsJson: string } | undefined;
  if (!row) return;
  const events = safeJsonParse<Record<string, unknown>>(row.eventsJson, {});
  events[key] = value;
  db.prepare('UPDATE workflow_runs SET eventsJson = ?, updatedAt = ? WHERE workflowID = ?').run(
    safeJsonStringify(events),
    new Date().toISOString(),
    workflowID,
  );
}

export function recordWorkflowStep(
  db: DatabaseSync,
  workflowID: string,
  step: {
    functionID: number;
    name: string;
    status: 'running' | 'completed' | 'failed';
    output?: unknown;
    error?: string | null;
    childWorkflowID?: string | null;
    startedAt?: string | null;
    completedAt?: string | null;
  },
): void {
  db.prepare(`
    INSERT INTO workflow_steps (
      workflowID, functionID, name, status, outputJson, error, childWorkflowID, startedAt, completedAt
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(workflowID, functionID) DO UPDATE SET
      name = excluded.name,
      status = excluded.status,
      outputJson = COALESCE(excluded.outputJson, workflow_steps.outputJson),
      error = excluded.error,
      childWorkflowID = COALESCE(excluded.childWorkflowID, workflow_steps.childWorkflowID),
      startedAt = COALESCE(workflow_steps.startedAt, excluded.startedAt),
      completedAt = excluded.completedAt;
  `).run(
    workflowID,
    step.functionID,
    step.name,
    step.status,
    step.output !== undefined ? safeJsonStringify(step.output) : null,
    step.error ?? null,
    step.childWorkflowID ?? null,
    step.startedAt ?? new Date().toISOString(),
    step.completedAt ?? null,
  );
}

export function copyWorkflowStepsUpTo(
  db: DatabaseSync,
  sourceWorkflowID: string,
  targetWorkflowID: string,
  beforeStepID: number,
): void {
  const rows = db
    .prepare(
      'SELECT functionID, name, status, outputJson, error, childWorkflowID, startedAt, completedAt FROM workflow_steps WHERE workflowID = ? AND functionID < ? ORDER BY functionID ASC',
    )
    .all(sourceWorkflowID, beforeStepID) as unknown as WorkflowStepRow[];

  for (const r of rows) {
    db.prepare(`
      INSERT OR REPLACE INTO workflow_steps (
        workflowID, functionID, name, status, outputJson, error, childWorkflowID, startedAt, completedAt
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      targetWorkflowID,
      r.functionID,
      r.name,
      r.status,
      r.outputJson,
      r.error,
      r.childWorkflowID,
      r.startedAt,
      r.completedAt,
    );
  }
}

export function getRecordedStep(
  db: DatabaseSync,
  workflowID: string,
  functionID: number,
): WorkflowStepRecord | null {
  const row = db
    .prepare('SELECT * FROM workflow_steps WHERE workflowID = ? AND functionID = ?')
    .get(workflowID, functionID) as unknown as WorkflowStepRow | undefined;
  return row ? mapStepRow(row) : null;
}

export function listRecordedSteps(db: DatabaseSync, workflowID: string): WorkflowStepRecord[] {
  const rows = db
    .prepare('SELECT * FROM workflow_steps WHERE workflowID = ? ORDER BY functionID ASC')
    .all(workflowID) as unknown as WorkflowStepRow[];
  return rows.map(mapStepRow);
}

function mapStepRow(row: WorkflowStepRow): WorkflowStepRecord {
  return {
    functionID: row.functionID,
    name: row.name,
    status: (row.status as WorkflowStepRecord['status']) || 'completed',
    output: row.outputJson ? safeJsonParse(row.outputJson, undefined) : undefined,
    error: row.error ?? null,
    childWorkflowID: row.childWorkflowID ?? null,
    startedAt: row.startedAt ?? null,
    completedAt: row.completedAt ?? null,
  };
}

function mapRunRowToSummary(row: WorkflowRunRow): WorkflowSummary {
  return {
    workflowID: row.workflowID,
    projectId: row.projectId,
    kind: row.kind as WorkflowKind,
    workflowName: row.workflowName,
    status: row.status as WorkflowStatusString,
    queueName: row.queueName ?? null,
    agentId: row.agentId ?? null,
    workpackId: row.workpackId ?? null,
    epicId: row.epicId ?? null,
    priority: row.priority,
    recoveryAttempts: row.recoveryAttempts,
    parentWorkflowID: row.parentWorkflowID ?? null,
    forkedFrom: row.forkedFrom ?? null,
    phase: row.phase ?? null,
    stepsCount: row.stepsCount ?? 0,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt ?? null,
    completedAt: row.completedAt ?? null,
    error: row.error ?? null,
    output: row.outputJson ? safeJsonParse(row.outputJson, undefined) : undefined,
  };
}

export interface ListWorkflowFilters {
  kind?: string | null;
  status?: string | null;
  agentId?: string | null;
  workpackId?: string | null;
  epicId?: string | null;
  queueName?: string | null;
  limit?: number;
}

export function listWorkflowRuns(
  db: DatabaseSync,
  projectId: string,
  filters: ListWorkflowFilters = {},
): WorkflowSummary[] {
  const where: string[] = ['r.projectId = ?'];
  const params: (string | number)[] = [projectId];

  if (filters.kind && filters.kind !== 'all') {
    where.push('r.kind = ?');
    params.push(filters.kind);
  }
  if (filters.status && filters.status !== 'all') {
    if (filters.status === 'active') {
      where.push("r.status IN ('PENDING', 'ENQUEUED', 'DELAYED', 'SUSPENDED')");
    } else {
      where.push('r.status = ?');
      params.push(filters.status);
    }
  }
  if (filters.agentId) {
    where.push('r.agentId = ?');
    params.push(filters.agentId);
  }
  if (filters.workpackId) {
    where.push('r.workpackId = ?');
    params.push(filters.workpackId);
  }
  if (filters.epicId) {
    where.push('r.epicId = ?');
    params.push(filters.epicId);
  }
  if (filters.queueName) {
    where.push('r.queueName = ?');
    params.push(filters.queueName);
  }

  const limit = Math.min(Math.max(filters.limit ?? 100, 1), 250);
  params.push(limit);

  const rows = db
    .prepare(`
      SELECT
        r.*,
        (SELECT COUNT(*) FROM workflow_steps s WHERE s.workflowID = r.workflowID) AS stepsCount
      FROM workflow_runs r
      WHERE ${where.join(' AND ')}
      ORDER BY r.createdAt DESC, r.workflowID DESC
      LIMIT ?
    `)
    .all(...params) as unknown as WorkflowRunRow[];

  return rows.map(mapRunRowToSummary);
}

export function getWorkflowRunDetail(
  db: DatabaseSync,
  projectId: string,
  workflowID: string,
): WorkflowDetail | null {
  const row = db
    .prepare(`
      SELECT
        r.*,
        (SELECT COUNT(*) FROM workflow_steps s WHERE s.workflowID = r.workflowID) AS stepsCount
      FROM workflow_runs r
      WHERE r.projectId = ? AND r.workflowID = ?
    `)
    .get(projectId, workflowID) as unknown as WorkflowRunRow | undefined;

  if (!row) return null;

  const steps = listRecordedSteps(db, workflowID);
  return {
    ...mapRunRowToSummary(row),
    steps,
    events: safeJsonParse<Record<string, unknown>>(row.eventsJson, {}),
    input: safeJsonParse<unknown[]>(row.inputJson, []),
  };
}

export function findLatestWorkflowForWorkpack(
  db: DatabaseSync,
  projectId: string,
  workpackId: string,
): WorkflowSummary | null {
  const list = listWorkflowRuns(db, projectId, { workpackId, kind: 'workpack', limit: 1 });
  return list[0] ?? null;
}

export function findActiveWorkflowsForProject(
  db: DatabaseSync,
  projectId: string,
): WorkflowSummary[] {
  return listWorkflowRuns(db, projectId, { status: 'active', limit: 100 });
}

export function countWorkflowsByStatus(
  db: DatabaseSync,
  projectId: string,
): { pending: number; enqueued: number; success: number; error: number; cancelled: number } {
  const rows = db
    .prepare('SELECT status, COUNT(*) as cnt FROM workflow_runs WHERE projectId = ? GROUP BY status')
    .all(projectId) as { status: string; cnt: number }[];

  const counts = { pending: 0, enqueued: 0, success: 0, error: 0, cancelled: 0 };
  for (const row of rows) {
    if (row.status === 'PENDING' || row.status === 'SUSPENDED') counts.pending += row.cnt;
    else if (row.status === 'ENQUEUED' || row.status === 'DELAYED') counts.enqueued += row.cnt;
    else if (row.status === 'SUCCESS') counts.success += row.cnt;
    else if (row.status === 'ERROR' || row.status === 'MAX_RECOVERY_ATTEMPTS_EXCEEDED') counts.error += row.cnt;
    else if (row.status === 'CANCELLED') counts.cancelled += row.cnt;
  }
  return counts;
}
