import type { DatabaseSync } from 'node:sqlite';
import type {
  Contract,
  DagNode,
  Epic,
  GateResult,
  LogEntry,
  Policies,
  ReasoningStep,
  Repository,
  Run,
  Workpack,
} from '../../src/contracts';
import type { EpicMeta, FileState, ProjectState, StoredResponse } from '../../src/mocks/backend/store';

export function saveProject(db: DatabaseSync, ps: ProjectState): void {
  const p = ps.project;
  let inTx = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    inTx = true;
  } catch {
    // Already inside a caller transaction
  }

  try {
  // Save project
  db.prepare(`
    INSERT INTO projects (id, name, repo, defaultBranch, createdAt, data)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      repo = excluded.repo,
      defaultBranch = excluded.defaultBranch,
      data = excluded.data;
  `).run(p.id, p.name, p.repo, p.defaultBranch, p.createdAt, JSON.stringify(p));

  // Save repository
  if (ps.repository) {
    db.prepare(`
      INSERT INTO repositories (projectId, data)
      VALUES (?, ?)
      ON CONFLICT(projectId) DO UPDATE SET data = excluded.data;
    `).run(p.id, JSON.stringify(ps.repository));
  } else {
    db.prepare('DELETE FROM repositories WHERE projectId = ?').run(p.id);
  }

  // Save policies
  db.prepare(`
    INSERT INTO policies (projectId, data)
    VALUES (?, ?)
    ON CONFLICT(projectId) DO UPDATE SET data = excluded.data;
  `).run(p.id, JSON.stringify(ps.policies));

  // Save slack settings
  db.prepare(`
    INSERT INTO slack_settings (projectId, channel, rawWebhook, data)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(projectId) DO UPDATE SET
      channel = excluded.channel,
      rawWebhook = excluded.rawWebhook,
      data = excluded.data;
  `).run(p.id, ps.slack.channel ?? '', ps.slack.rawWebhook ?? null, JSON.stringify(ps.slack));

  // Save token
  db.prepare(`
    INSERT INTO project_tokens (projectId, tokenHash, data)
    VALUES (?, ?, ?)
    ON CONFLICT(projectId) DO UPDATE SET
      tokenHash = excluded.tokenHash,
      data = excluded.data;
  `).run(p.id, ps.token.hash ?? '', JSON.stringify(ps.token));

  // Save budget
  db.prepare(`
    INSERT INTO budgets (projectId, capUsdMicros, softLimitPercent, slackChannel, periodStartMs)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(projectId) DO UPDATE SET
      capUsdMicros = excluded.capUsdMicros,
      softLimitPercent = excluded.softLimitPercent,
      slackChannel = excluded.slackChannel,
      periodStartMs = excluded.periodStartMs;
  `).run(p.id, ps.budget.capUsdMicros ?? 0, ps.budget.softLimitPercent ?? 80, ps.budget.slackChannel ?? '', ps.budget.periodStartMs ?? 0);

  // Save Integrations (remove any obsolete provider rows first)
  db.prepare('DELETE FROM integrations WHERE projectId = ?').run(p.id);
  const saveIntegration = db.prepare(`
    INSERT INTO integrations (projectId, id, enabled, data)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(projectId, id) DO UPDATE SET
      enabled = excluded.enabled,
      data = excluded.data;
  `);
  for (const i of ps.integrations) {
    saveIntegration.run(p.id, i.id, i.enabled ? 1 : 0, JSON.stringify(i));
  }

  // Save Vault Keys
  const saveVault = db.prepare(`
    INSERT INTO vault_keys (projectId, name, data)
    VALUES (?, ?, ?)
    ON CONFLICT(projectId, name) DO UPDATE SET data = excluded.data;
  `);
  for (const v of ps.vault) {
    saveVault.run(p.id, v.name, JSON.stringify(v));
  }

  // Save Epics (replace set so cleared epics stay cleared)
  db.prepare('DELETE FROM epics WHERE projectId = ?').run(p.id);
  const saveEpic = db.prepare(`
    INSERT INTO epics (projectId, id, title, status, createdAt, data, dagNodes, meta)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(projectId, id) DO UPDATE SET
      title = excluded.title,
      status = excluded.status,
      data = excluded.data,
      dagNodes = excluded.dagNodes,
      meta = excluded.meta;
  `);
  for (const epic of ps.epics) {
    const meta = ps.epicMeta.get(epic.id) ?? {};
    const dags = ps.dags.get(epic.id) ?? [];
    saveEpic.run(
      p.id,
      epic.id,
      epic.title,
      epic.status,
      epic.createdAt,
      JSON.stringify(epic),
      JSON.stringify(dags),
      JSON.stringify(meta)
    );
  }

  // Save Contracts
  db.prepare('DELETE FROM contracts WHERE projectId = ?').run(p.id);
  const saveContract = db.prepare(`
    INSERT INTO contracts (projectId, id, kind, locked, data, attachedWorkpackIds)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(projectId, id) DO UPDATE SET
      kind = excluded.kind,
      locked = excluded.locked,
      data = excluded.data,
      attachedWorkpackIds = excluded.attachedWorkpackIds;
  `);
  for (const c of ps.contracts) {
    const attached = [...ps.attached.entries()].filter(([, contracts]) => contracts.includes(c.id)).map(([wId]) => wId);
    saveContract.run(p.id, c.id, c.kind, c.locked ? 1 : 0, JSON.stringify(c), JSON.stringify(attached));
  }

  // Save Workpacks (replace set so cleared workpacks stay cleared)
  db.prepare('DELETE FROM workpacks WHERE projectId = ?').run(p.id);
  const saveWp = db.prepare(`
    INSERT INTO workpacks (projectId, id, title, status, priority, epicId, archived, version, createdAt, data)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(projectId, id) DO UPDATE SET
      title = excluded.title,
      status = excluded.status,
      priority = excluded.priority,
      epicId = excluded.epicId,
      archived = excluded.archived,
      version = excluded.version,
      data = excluded.data;
  `);
  for (const wp of ps.workpacks) {
    saveWp.run(
      p.id,
      wp.id,
      wp.title,
      wp.status,
      wp.priority,
      wp.epicId ?? null,
      wp.archived ? 1 : 0,
      wp.version ?? 1,
      wp.createdAt,
      JSON.stringify(wp)
    );
  }

  // Save Runs
  db.prepare('DELETE FROM runs WHERE projectId = ?').run(p.id);
  const saveRun = db.prepare(`
    INSERT INTO runs (projectId, id, workpackId, agentId, status, startedAt, endedAt, data)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(projectId, id) DO UPDATE SET
      status = excluded.status,
      endedAt = excluded.endedAt,
      data = excluded.data;
  `);
  for (const run of ps.runs) {
    saveRun.run(
      p.id,
      run.id,
      run.workpackId,
      run.agentId,
      run.status,
      run.startedAt,
      run.endedAt ?? null,
      JSON.stringify(run)
    );
  }

  // Save Run Logs
  db.prepare('DELETE FROM run_logs WHERE projectId = ?').run(p.id);
  const saveLog = db.prepare(`
    INSERT INTO run_logs (projectId, runId, seq, data)
    VALUES (?, ?, ?, ?);
  `);
  for (const [runId, entries] of ps.logs.entries()) {
    entries.forEach((entry, idx) => {
      saveLog.run(p.id, runId, idx + 1, JSON.stringify(entry));
    });
  }

  // Save Run Reasoning Steps
  db.prepare('DELETE FROM run_reasoning WHERE projectId = ?').run(p.id);
  const saveReasoning = db.prepare(`
    INSERT INTO run_reasoning (projectId, runId, stepIndex, data)
    VALUES (?, ?, ?, ?);
  `);
  for (const [runId, steps] of ps.reasoning.entries()) {
    steps.forEach((step, idx) => {
      saveReasoning.run(p.id, runId, idx + 1, JSON.stringify(step));
    });
  }

  // Save Gate Results
  db.prepare('DELETE FROM gate_results WHERE projectId = ?').run(p.id);
  const saveGate = db.prepare(`
    INSERT INTO gate_results (projectId, workpackId, data)
    VALUES (?, ?, ?);
  `);
  for (const gate of ps.gateResults) {
    saveGate.run(p.id, gate.workpackId, JSON.stringify(gate));
  }

  // Save Files
  db.prepare('DELETE FROM files WHERE projectId = ?').run(p.id);
  const saveFile = db.prepare(`
    INSERT INTO files (projectId, workpackId, path, original, modified, finalContent, lockedBy, writing)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(projectId, workpackId, path) DO UPDATE SET
      original = excluded.original,
      modified = excluded.modified,
      finalContent = excluded.finalContent,
      lockedBy = excluded.lockedBy,
      writing = excluded.writing;
  `);
  for (const [wId, files] of ps.files.entries()) {
    for (const f of files) {
      saveFile.run(p.id, wId, f.path, f.original ?? '', f.modified ?? '', f.final ?? '', f.lockedBy ?? null, f.writing ? 1 : 0);
    }
  }

  // Save Steering Suggestions
  const saveSuggestion = db.prepare(`
    INSERT INTO steering_suggestions (projectId, id, runId, status, createdAt, data)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(projectId, id) DO UPDATE SET
      status = excluded.status,
      data = excluded.data;
  `);
  for (const s of ps.suggestions) {
    saveSuggestion.run(p.id, s.id, s.runId, s.status, s.createdAt, JSON.stringify(s));
  }

  // Save Steering Hints
  const saveHint = db.prepare(`
    INSERT INTO steering_hints (projectId, id, runId, approvedAt, data)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(projectId, id) DO UPDATE SET data = excluded.data;
  `);
  for (const h of ps.hints) {
    saveHint.run(p.id, h.id, h.runId, h.approvedAt, JSON.stringify(h));
  }

  // Save Agents
  const saveAgent = db.prepare(`
    INSERT INTO agents (projectId, id, name, status, data)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(projectId, id) DO UPDATE SET
      name = excluded.name,
      status = excluded.status,
      data = excluded.data;
  `);
  const saveAgentVer = db.prepare(`
    INSERT INTO agent_versions (projectId, agentId, version, data)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(projectId, agentId, version) DO UPDATE SET data = excluded.data;
  `);
  for (const ag of ps.agents) {
    saveAgent.run(p.id, ag.id, ag.name, ag.status ?? 'idle', JSON.stringify(ag));
    for (const v of ag.versions) {
      saveAgentVer.run(p.id, ag.id, v.version, JSON.stringify(v));
    }
  }

  // Save Intake
  const saveIntake = db.prepare(`
    INSERT INTO intake_events (projectId, id, createdAt, data)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(projectId, id) DO UPDATE SET data = excluded.data;
  `);
  for (const inEvent of ps.intake) {
    saveIntake.run(p.id, inEvent.id, inEvent.createdAt, JSON.stringify(inEvent));
  }

  // Save Issues
  const saveIssue = db.prepare(`
    INSERT INTO issues (projectId, number, data)
    VALUES (?, ?, ?)
    ON CONFLICT(projectId, number) DO UPDATE SET data = excluded.data;
  `);
  for (const issue of ps.issues) {
    saveIssue.run(p.id, issue.number, JSON.stringify(issue));
  }

  // Save Audit Log
  const saveAudit = db.prepare(`
    INSERT INTO audit_log (projectId, id, createdAt, actor, action, prevHash, hash, data)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(projectId, id) DO UPDATE SET
      hash = excluded.hash,
      data = excluded.data;
  `);
  for (const entry of ps.audit) {
    saveAudit.run(
      p.id,
      entry.id,
      entry.createdAt,
      entry.actor ?? '',
      entry.action ?? '',
      entry.prevHash ?? '',
      entry.hash ?? '',
      JSON.stringify(entry)
    );
  }

  // Save Spend Ledger
  const saveSpend = db.prepare(`
    INSERT INTO spend_ledger (projectId, at, usdMicros, source, epicId, workpackId, agentId)
    VALUES (?, ?, ?, ?, ?, ?, ?);
  `);
  const spendCountRow = db.prepare('SELECT COUNT(*) as count FROM spend_ledger WHERE projectId = ?').get(p.id) as { count: number };
  if (spendCountRow.count === 0 && ps.spend.length > 0) {
    for (const s of ps.spend) {
      saveSpend.run(p.id, s.at, s.usdMicros, s.source, s.epicId ?? null, s.workpackId ?? null, s.agentId ?? null);
    }
  }
  if (inTx) db.exec('COMMIT');
  } catch (err) {
    if (inTx) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
    }
    throw err;
  }
}

export function loadProjectFromDb(db: DatabaseSync, ps: ProjectState): void {
  const projectId = ps.project.id;

  const repoRow = db
    .prepare('SELECT data FROM repositories WHERE projectId = ?')
    .get(projectId) as { data: string } | undefined;
  if (repoRow) {
    try {
      ps.repository = JSON.parse(repoRow.data) as Repository;
    } catch {
      // keep existing
    }
  }

  const policyRow = db
    .prepare('SELECT data FROM policies WHERE projectId = ?')
    .get(projectId) as { data: string } | undefined;
  if (policyRow) {
    try {
      ps.policies = JSON.parse(policyRow.data) as Policies;
    } catch {
      // keep existing
    }
  }

  // Hydrate Epics, DAGs, and Epic metadata
  const epicRows = db
    .prepare('SELECT id, data, dagNodes, meta FROM epics WHERE projectId = ? ORDER BY createdAt ASC')
    .all(projectId) as { id: string; data: string; dagNodes: string; meta: string }[];
  ps.epics = epicRows.map((r) => JSON.parse(r.data) as Epic);
  ps.epicMeta.clear();
  ps.dags.clear();
  for (const r of epicRows) {
    try {
      ps.epicMeta.set(r.id, JSON.parse(r.meta) as EpicMeta);
    } catch {
      ps.epicMeta.set(r.id, { stage1StartedAt: null, contractsAt: null, decomposedAt: null });
    }
    try {
      ps.dags.set(r.id, JSON.parse(r.dagNodes) as DagNode[]);
    } catch {
      ps.dags.set(r.id, []);
    }
  }

  // Hydrate Contracts & attachments
  const contractRows = db
    .prepare('SELECT id, data, attachedWorkpackIds FROM contracts WHERE projectId = ?')
    .all(projectId) as { id: string; data: string; attachedWorkpackIds: string }[];
  ps.contracts = contractRows.map((r) => JSON.parse(r.data) as Contract);
  ps.attached.clear();
  for (const r of contractRows) {
    try {
      const wpIds = JSON.parse(r.attachedWorkpackIds) as string[];
      for (const wpId of wpIds) {
        const list = ps.attached.get(wpId) ?? [];
        if (!list.includes(r.id)) list.push(r.id);
        ps.attached.set(wpId, list);
      }
    } catch {
      // ignore
    }
  }

  // Hydrate Workpacks (source of truth for Task Matrix)
  const wpRows = db
    .prepare('SELECT data FROM workpacks WHERE projectId = ? ORDER BY createdAt DESC')
    .all(projectId) as { data: string }[];
  ps.workpacks = wpRows.map((r) => JSON.parse(r.data) as Workpack);

  // Hydrate Runs
  const runRows = db
    .prepare('SELECT data FROM runs WHERE projectId = ? ORDER BY startedAt ASC')
    .all(projectId) as { data: string }[];
  ps.runs = runRows.map((r) => JSON.parse(r.data) as Run);

  // Hydrate Run Logs
  const logRows = db
    .prepare('SELECT runId, data FROM run_logs WHERE projectId = ? ORDER BY seq ASC')
    .all(projectId) as { runId: string; data: string }[];
  ps.logs.clear();
  for (const r of logRows) {
    const list = ps.logs.get(r.runId) ?? [];
    list.push(JSON.parse(r.data) as LogEntry);
    ps.logs.set(r.runId, list);
  }

  // Hydrate Run Reasoning Steps
  const reasoningRows = db
    .prepare('SELECT runId, data FROM run_reasoning WHERE projectId = ? ORDER BY stepIndex ASC')
    .all(projectId) as { runId: string; data: string }[];
  ps.reasoning.clear();
  for (const r of reasoningRows) {
    const list = ps.reasoning.get(r.runId) ?? [];
    list.push(JSON.parse(r.data) as ReasoningStep);
    ps.reasoning.set(r.runId, list);
  }

  // Clear stale seeded per-workpack runtime maps so cleared workpacks leave no ghost state
  const activeRunIds = new Set(ps.runs.map((r) => r.id));
  const activeWpIds = new Set(ps.workpacks.map((w) => w.id));
  ps.suggestions = ps.suggestions.filter((s) => activeRunIds.has(s.runId));
  ps.hints = ps.hints.filter((h) => activeRunIds.has(h.runId));
  ps.inbox.clear();
  ps.terminals.clear();
  for (const wpId of [...ps.screenshots.keys()]) {
    if (!activeWpIds.has(wpId)) ps.screenshots.delete(wpId);
  }
  for (const wpId of [...ps.deployments.keys()]) {
    if (!activeWpIds.has(wpId)) ps.deployments.delete(wpId);
  }
  ps.vetoed.clear();
  ps.scratch.clear();
  ps.timers = [];
  if (!ps.runs.some((r) => r.status === 'running')) {
    for (const agent of ps.agents) {
      if (agent.status === 'working') agent.status = 'idle';
    }
  }

  // Hydrate Gate Results
  const gateRows = db
    .prepare('SELECT data FROM gate_results WHERE projectId = ? ORDER BY id ASC')
    .all(projectId) as { data: string }[];
  ps.gateResults = gateRows.map((r) => JSON.parse(r.data) as GateResult);

  // Hydrate Files
  const fileRows = db
    .prepare('SELECT workpackId, path, original, modified, finalContent, lockedBy, writing FROM files WHERE projectId = ?')
    .all(projectId) as {
      workpackId: string;
      path: string;
      original: string;
      modified: string;
      finalContent: string;
      lockedBy: string | null;
      writing: number;
    }[];
  ps.files.clear();
  for (const f of fileRows) {
    const list = ps.files.get(f.workpackId) ?? [];
    const state: FileState = {
      path: f.path,
      original: f.original,
      modified: f.modified,
      final: f.finalContent,
      lockedBy: f.lockedBy,
      writing: f.writing !== 0,
    };
    list.push(state);
    ps.files.set(f.workpackId, list);
  }

  // Advance counters past hydrated numeric IDs so newly created entities never collide
  const maxNum = (ids: string[], prefix: RegExp) =>
    ids.reduce((max, id) => {
      const m = prefix.exec(id);
      return m ? Math.max(max, Number(m[1])) : max;
    }, 0);

  ps.counters.wp = Math.max(ps.counters.wp ?? 0, maxNum(ps.workpacks.map((w) => w.id), /^WP-(\d+)$/));
  ps.counters.epic = Math.max(ps.counters.epic ?? 0, maxNum(ps.epics.map((e) => e.id), /^EPIC-(\d+)$/));
  ps.counters.run = Math.max(ps.counters.run ?? 0, maxNum(ps.runs.map((r) => r.id), /^run-(\d+)$/));
  ps.counters.contract = Math.max(ps.counters.contract ?? 0, maxNum(ps.contracts.map((c) => c.id), /^contract-(\d+)$/));
}

export function saveIdempotency(db: DatabaseSync, key: string, resp: StoredResponse): void {
  db.prepare(`
    INSERT INTO idempotency_cache (key, fingerprint, status, body, contentType, createdAt)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      fingerprint = excluded.fingerprint,
      status = excluded.status,
      body = excluded.body,
      contentType = excluded.contentType,
      createdAt = excluded.createdAt;
  `).run(key, resp.fingerprint, resp.status, resp.body, resp.contentType, Date.now());
}

export function getIdempotency(db: DatabaseSync, key: string): StoredResponse | null {
  const row = db.prepare('SELECT fingerprint, status, body, contentType FROM idempotency_cache WHERE key = ?').get(key) as {
    fingerprint: string;
    status: number;
    body: string;
    contentType: string;
  } | undefined;
  if (!row) return null;
  return {
    fingerprint: row.fingerprint,
    status: row.status,
    body: row.body,
    contentType: row.contentType,
  };
}
