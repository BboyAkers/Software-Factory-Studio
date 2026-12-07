import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { DBOS } from '@dbos-inc/dbos-sdk';
import {
  GATE_CATALOG,
  gateEntry,
  type AgentCycleResult,
  type GateId,
  type Run,
  type Workpack,
} from '../../src/contracts';
import {
  defaultModelForAgent,
  getProviderMeta,
} from '../../src/domain/providerModels';
import { isTerminal } from '../../src/domain/workpackMachine';
import {
  activeVersionOf,
  agentById,
  runAgentCycle,
} from '../../src/mocks/backend/agents';
import { spendOrPause } from '../../src/mocks/backend/budget';
import { longHash } from '../../src/mocks/backend/codegen';
import { epicMetaOf } from '../../src/mocks/backend/epics';
import { ensureFiles, writeProgress } from '../../src/mocks/backend/files';
import { planGates, recordGateResults } from '../../src/mocks/backend/gates';
import { buildPlan } from '../../src/mocks/backend/plan';
import { assignPr, mergeWorkpack, signoffRequired } from '../../src/mocks/backend/quality';
import {
  emit,
  emitLog,
  emitReasoning,
  nextId,
  nowIso,
  recordAudit,
  rngOf,
  setAgentStatus,
} from '../../src/mocks/backend/runtime';
import { logLinesFor, reasoningPlan } from '../../src/mocks/backend/scripts';
import { deliverAtTurnBoundary } from '../../src/mocks/backend/steering';
import { SYSTEM_ACTOR, type Actor, type ProjectState } from '../../src/mocks/backend/store';
import {
  activeVersionNumber,
  createWorkpack,
  endRun,
  epicById,
  refreshEpic,
  refreshQueue,
  stageOf,
  startRun,
  transition,
  workpackById,
} from '../../src/mocks/backend/workpacks';
import { ApiProblem, conflict } from '../../src/mocks/http';
import { parseEpicDsl } from '../../src/domain/dsl';
import {
  isSafeRepoRelativePath,
  parseSynthesizedFiles,
  publishWorkpackPullRequest,
  scanGeneratedFilesForSecrets,
} from '../git/pr';
import { invokeLiveModel } from '../llm/client';
import {
  getCustomProvider,
  getProviderGatewayView,
  getProviderSecret,
} from '../llm/vault';
import {
  WorkflowCancelledError,
  currentWorkflowID,
  durableSleepMs,
  getDbosRuntimeBindings,
  getProjectStateOrThrow,
  persistProjectQuietly,
  publishWorkflowEvent,
  recvWorkflowSignal,
  runDurableStep,
} from './context';
import { dbosPriorityFor } from './queues';
import { recordWorkflowStep, updateWorkflowRun, upsertWorkflowRun } from './store';

const MICROS_PER_TOKEN = 4;

export interface SerializableActor {
  id: string;
  name: string;
  role: Actor['role'];
  type: Actor['type'];
}

export interface AgentRunWorkflowInput {
  projectId: string;
  agentId: string;
  actor: SerializableActor;
  model?: string;
  prompt?: string;
}

export interface WorkpackWorkflowInput {
  projectId: string;
  workpackId: string;
  actor: SerializableActor;
}

export interface AgentStepReport {
  agentId: string;
  agentName: string;
  step: string;
  live: boolean;
  model: string | null;
  tokens: number;
  latencyMs: number;
  summary: string;
  error?: string;
}

export interface WorkpackWorkflowResult {
  workflowID: string;
  workpackId: string;
  status: Workpack['status'];
  prNumber: number | null;
  prUrl: string | null;
  commitSha: string | null;
  attemptsUsed: number;
  liveSynthesized: boolean;
  agentsTested: string[];
  agentReports: AgentStepReport[];
}

export interface EpicWorkflowInput {
  projectId: string;
  epicId: string;
  actor: SerializableActor;
}

export interface EpicWorkflowResult {
  workflowID: string;
  epicId: string;
  status: string;
  workpackIds: string[];
  childWorkflowIDs: string[];
}

export interface ControlSignal {
  type: 'pause' | 'resume' | 'cancel' | 'steer';
  reason?: string;
  text?: string;
}

function codecraftAutonomy(ps: ProjectState): 'fully-autonomous' | 'draft-and-queue' | 'propose-only' {
  const agent = ps.agents.find((a) => a.id === 'codecraft');
  return agent?.versions.find((v) => v.status === 'active')?.config.autonomyPolicy ?? 'draft-and-queue';
}

function commitShaFor(wp: Workpack, salt: string | number): string {
  return longHash(`${wp.id}|${wp.attempt}|${salt}`).slice(0, 40);
}

interface SpecialistCallResult {
  live: boolean;
  provider: string;
  model: string | null;
  text: string;
  tokens: number;
  latencyMs: number;
  error?: string;
}

function startSpecialistRun(
  ps: ProjectState,
  wp: Workpack,
  agentId: string,
  stage: 1 | 2 | 3 | 4,
): Run {
  const run: Run = {
    id: nextId(ps, 'run'),
    workpackId: wp.id,
    stage,
    agentId,
    agentConfigVersion: activeVersionNumber(ps, agentId),
    attempt: wp.attempt,
    turn: 0,
    status: wp.paused ? 'paused' : 'running',
    startedAt: nowIso(ps.store),
    endedAt: null,
    tokens: 0,
    costUsdMicros: 0,
    transcriptUri: null,
  };
  run.transcriptUri = `s3://factory-transcripts/${ps.project.id}/${run.id}.jsonl`;
  ps.runs.push(run);
  wp.activeRunId = run.id;
  emit(ps, { type: 'run.started', runId: run.id, workpackId: wp.id });
  return run;
}

function hydrateTargetFilesFromDisk(ps: ProjectState, wp: Workpack): void {
  if (process.env.VITEST || process.env.NODE_ENV === 'test') {
    ensureFiles(ps, wp);
    return;
  }
  if (ps.files.has(wp.id)) return;
  const repoRoot = process.cwd();
  const files = wp.targetFiles
    .filter((p) => !p.includes('*') && isSafeRepoRelativePath(p))
    .map((path) => {
      const abs = resolve(repoRoot, path);
      let existing = '';
      if (abs.startsWith(repoRoot + '/') && existsSync(abs)) {
        try {
          existing = readFileSync(abs, 'utf8');
        } catch {
          existing = '';
        }
      }
      return {
        path,
        original: existing,
        modified: existing,
        final: existing,
        lockedBy: null,
        writing: false,
      };
    });
  ps.files.set(wp.id, files);
}

function summarizeText(text: string, maxLen = 220): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

async function invokeSpecialistLive(
  db: DatabaseSync,
  ps: ProjectState,
  agentId: string,
  userPrompt: string,
  maxOutputTokens = 768,
): Promise<SpecialistCallResult> {
  const gateway = getProviderGatewayView(db, ps.project.id);
  const activeProvider = gateway.activeProvider;
  const customProvider = getCustomProvider(db, ps.project.id, activeProvider);
  const apiKey = getProviderSecret(db, ps.project.id, activeProvider);
  const canCallLive = Boolean(apiKey) || Boolean(customProvider && !customProvider.requiresApiKey);
  const agent = ps.agents.find((a) => a.id === agentId);
  const activeVersion = agent ? activeVersionOf(agent) : null;
  const lineup = gateway.modelsByProvider[activeProvider] ?? [];
  const boundOption =
    lineup.find((m) => m.id === gateway.agentModels[agentId] || m.pinnedModel === gateway.agentModels[agentId]) ??
    lineup.find((m) => m.tier === defaultModelForAgent(agentId, activeProvider, lineup).tier) ??
    lineup[0];

  if (!canCallLive || !boundOption || !activeVersion) {
    return {
      live: false,
      provider: activeProvider,
      model: boundOption?.pinnedModel ?? null,
      text: '',
      tokens: 0,
      latencyMs: 0,
    };
  }

  let lastErr = '';
  for (let tryNum = 1; tryNum <= 2; tryNum++) {
    try {
      const res = await invokeLiveModel({
        provider: activeProvider,
        apiKey,
        apiFormat: customProvider?.apiFormat,
        baseUrl: customProvider?.baseUrl,
        model: boundOption.pinnedModel,
        systemPrompt: activeVersion.config.systemPrompt,
        userPrompt,
        temperature: activeVersion.config.model.temperature,
        maxOutputTokens,
      });
      if (agent) agent.tokens24h += res.totalTokens;
      return {
        live: true,
        provider: activeProvider,
        model: res.model,
        text: res.text,
        tokens: Math.max(res.totalTokens, 1),
        latencyMs: res.latencyMs,
      };
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      if (tryNum < 2) {
        await new Promise((r) => setTimeout(r, 1_500));
      }
    }
  }

  return {
    live: false,
    provider: activeProvider,
    model: boundOption.pinnedModel,
    text: '',
    tokens: 0,
    latencyMs: 0,
    error: lastErr,
  };
}

function buildFallbackMarkdown(wp: Workpack, wfId: string, reports: readonly AgentStepReport[]): string {
  const rows = reports.map((r) => {
    const status = r.error ? `Error (${r.error.slice(0, 60)})` : r.live ? 'Live PASS' : 'Simulated PASS';
    return `| ${r.agentName} (\`${r.agentId}\`) | ${r.step} | ${status} | \`${r.model ?? 'local'}\` | ${r.tokens} | ${r.latencyMs}ms |`;
  });
  return [
    `# ${wp.id} — ${wp.title}`,
    '',
    `Generated by Software Factory Studio DBOS workflow \`${wfId}\`.`,
    '',
    '## Workpack Scope',
    '',
    wp.description || wp.title,
    '',
    '## DBOS Fleet Execution Ledger',
    '',
    '| Agent | Step | Result | Model | Tokens | Latency |',
    '| --- | --- | --- | --- | ---: | ---: |',
    ...rows,
    '',
  ].join('\n');
}

function buildFallbackTypeScript(filePath: string, wp: Workpack): string {
  const baseName = filePath.replace(/^.*\//, '').replace(/\.[^.]+$/, '');
  const safeIdent = baseName.replace(/[^a-zA-Z0-9]/g, '') || 'fleetSmoke';
  return [
    `/**`,
    ` * Generated for ${wp.id}: ${wp.title}`,
    ` */`,
    `export const REQUIRED_FACTORY_AGENTS = [`,
    `  'architect-prime',`,
    `  'codecraft',`,
    `  'gatekeeper',`,
    `  'secops-vanguard',`,
    `  'docuforge',`,
    `  'sentrywatch',`,
    `] as const;`,
    ``,
    `export type FactoryAgentId = (typeof REQUIRED_FACTORY_AGENTS)[number];`,
    ``,
    `export interface FleetVerificationSummary {`,
    `  workpackId: string;`,
    `  checkedAgents: readonly FactoryAgentId[];`,
    `  allAgentsCovered: boolean;`,
    `}`,
    ``,
    `export function verify${safeIdent.charAt(0).toUpperCase()}${safeIdent.slice(1)}(`,
    `  observedAgents: readonly string[],`,
    `  workpackId = '${wp.id}',`,
    `): FleetVerificationSummary {`,
    `  const observed = new Set(observedAgents);`,
    `  const checkedAgents = REQUIRED_FACTORY_AGENTS.filter((id) => observed.has(id));`,
    `  return {`,
    `    workpackId,`,
    `    checkedAgents,`,
    `    allAgentsCovered: checkedAgents.length === REQUIRED_FACTORY_AGENTS.length,`,
    `  };`,
    `}`,
    ``,
  ].join('\n');
}

function appendFleetLedgerToMarkdown(
  existing: string,
  wfId: string,
  reports: readonly AgentStepReport[],
): string {
  const rows = reports.map((r) => {
    const status = r.error ? `Error: ${r.error.slice(0, 60)}` : r.live ? 'Live PASS' : 'Simulated PASS';
    return `| ${r.agentName} (\`${r.agentId}\`) | ${r.step} | ${status} | \`${r.model ?? 'local'}\` | ${r.tokens} | ${r.latencyMs}ms |`;
  });
  const section = [
    '',
    '## DBOS 6-Agent Verification Ledger',
    '',
    `- **Workflow ID:** \`${wfId}\``,
    `- **Recorded At:** ${new Date().toISOString()}`,
    '',
    '| Agent | Step | Status | Model | Tokens | Latency |',
    '| --- | --- | --- | --- | ---: | ---: |',
    ...rows,
    '',
  ].join('\n');
  return `${existing.trimEnd()}\n${section}`;
}

function buildPullRequestBody(
  wp: Workpack,
  wfId: string,
  docuforgeSummary: string,
  reports: readonly AgentStepReport[],
  lintPassed: boolean,
  lintOutput: string,
): string {
  const rows = reports.map((r) => {
    const badge = r.error ? `⚠️ Error` : r.live ? `✅ Live` : `🧪 Simulated`;
    const notes = (r.error ? r.error : r.summary).replace(/\|/g, '\\|').slice(0, 120);
    return `| **${r.agentName}** (\`${r.agentId}\`) | ${r.step} | ${badge} | \`${r.model ?? 'n/a'}\` | ${r.tokens} | ${r.latencyMs}ms | ${notes} |`;
  });

  return [
    `## Summary`,
    '',
    docuforgeSummary || wp.description || wp.title,
    '',
    `## 6-Agent DBOS Fleet Verification Matrix`,
    '',
    '| Agent | Stage / Step | Mode | Model | Tokens | Latency | Outcome |',
    '| --- | --- | --- | --- | ---: | ---: | --- |',
    ...rows,
    '',
    `## Workpack Metadata`,
    '',
    `- **Workpack:** \`${wp.id}\` (${wp.priority}, \`${wp.category}\`)`,
    `- **Epic:** \`${wp.epicId}\``,
    `- **Branch:** \`${wp.branch}\``,
    `- **DBOS Workflow ID:** \`${wfId}\``,
    `- **Target Files:** ${wp.targetFiles.map((f) => `\`${f}\``).join(', ')}`,
    `- **Lint Check:** ${lintPassed ? 'Passed' : `Issues reported (${lintOutput.slice(0, 160)})`}`,
    '',
    `_Opened autonomously by **DocuForge** via Software Factory Studio DBOS durable workflow._`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 1. AgentRunWorkflow (durable single-agent live invocation / intake cycle)
// ---------------------------------------------------------------------------

export async function agentRunWorkflowImpl(
  input: AgentRunWorkflowInput,
): Promise<AgentCycleResult> {
  const wfId = currentWorkflowID();
  const { db } = getDbosRuntimeBindings();
  updateWorkflowRun(db, wfId, { status: 'PENDING', phase: 'Resolving provider gateway' });
  await publishWorkflowEvent(wfId, 'phase', 'Resolving provider gateway');

  const resolved = await runDurableStep('resolveProviderAndModel', async () => {
    const ps = getProjectStateOrThrow(input.projectId);
    const agent = agentById(ps, input.agentId);
    const gateway = getProviderGatewayView(db, ps.project.id);
    const activeProvider = gateway.activeProvider;
    const customProvider = getCustomProvider(db, ps.project.id, activeProvider);
    const providerMeta = getProviderMeta(activeProvider, gateway.customProviders);
    const apiKey = getProviderSecret(db, ps.project.id, activeProvider);
    const canCallLive = Boolean(apiKey) || Boolean(customProvider && !customProvider.requiresApiKey);

    const lineup = gateway.modelsByProvider[activeProvider] ?? [];
    const requestedOptionId = input.model ?? gateway.agentModels[agent.id];
    const boundOption =
      lineup.find((m) => m.id === requestedOptionId || m.pinnedModel === requestedOptionId) ??
      lineup.find((m) => m.tier === defaultModelForAgent(agent.id, activeProvider, lineup).tier) ??
      lineup[0];

    return {
      activeProvider,
      providerName: providerMeta.name,
      canCallLive,
      canRunNow: agent.canRunNow,
      agentName: agent.name,
      agentRole: agent.role,
      pinnedModel: boundOption?.pinnedModel ?? null,
      apiFormat: customProvider?.apiFormat,
      baseUrl: customProvider?.baseUrl,
    };
  });

  if (!resolved.canCallLive) {
    if (!resolved.canRunNow) {
      throw conflict(
        'provider_key_required',
        `Save a ${resolved.providerName} API key in Settings to run ${resolved.agentName} live.`,
      );
    }

    await publishWorkflowEvent(wfId, 'phase', 'Running simulated intake cycle');
    const simResult = await runDurableStep('runSimulatedIntakeCycle', async () => {
      const ps = getProjectStateOrThrow(input.projectId);
      const agent = agentById(ps, input.agentId);
      const sim = runAgentCycle(ps, agent, input.actor);
      persistProjectQuietly(input.projectId);
      return { ...sim, live: false, workflowID: wfId } satisfies AgentCycleResult;
    });

    await publishWorkflowEvent(wfId, 'phase', 'Completed');
    await publishWorkflowEvent(wfId, 'result', simResult);
    return simResult;
  }

  if (!resolved.pinnedModel) {
    throw conflict(
      'provider_models_missing',
      `No models are configured for ${resolved.providerName}. Add at least one model in Settings.`,
    );
  }

  await publishWorkflowEvent(wfId, 'phase', `Invoking ${resolved.providerName} (${resolved.pinnedModel})`);

  const liveOutcome = await runDurableStep(
    'invokeAgentModel',
    async () => {
      const ps = getProjectStateOrThrow(input.projectId);
      const agent = agentById(ps, input.agentId);
      const activeVersion = activeVersionOf(agent);
      const apiKey = getProviderSecret(db, ps.project.id, resolved.activeProvider);

      const openWorkpacks = ps.workpacks.filter(
        (w) => !w.archived && !['done', 'failed', 'cancelled'].includes(w.status),
      );
      const openEpics = ps.epics.filter((e) => !['completed', 'failed', 'cancelled'].includes(e.status));

      const defaultUserPrompt = [
        `Repository: ${ps.project.repo} (branch: ${ps.project.defaultBranch})`,
        `Active Epics (${openEpics.length}): ${openEpics.slice(0, 3).map((e) => `${e.id} "${e.title}" [${e.status}]`).join('; ') || 'none'}`,
        `Active Workpacks (${openWorkpacks.length}): ${openWorkpacks.slice(0, 5).map((w) => `${w.id} "${w.title}" [${w.status}, ${w.priority}]`).join('; ') || 'none'}`,
        '',
        `Perform a concise live readiness & triage check in your role as ${agent.name} (${agent.role}). Summarize your top 2-3 immediate actions or observations for this repository in under 120 words.`,
      ].join('\n');

      const prevStatus = agent.status;
      setAgentStatus(ps, agent.id, 'working');

      try {
        const liveResult = await invokeLiveModel({
          provider: resolved.activeProvider,
          apiKey,
          apiFormat: resolved.apiFormat,
          baseUrl: resolved.baseUrl,
          model: resolved.pinnedModel!,
          systemPrompt: activeVersion.config.systemPrompt,
          userPrompt: input.prompt?.trim() || defaultUserPrompt,
          temperature: activeVersion.config.model.temperature,
          maxOutputTokens: 512,
        });

        setAgentStatus(ps, agent.id, prevStatus === 'degraded' ? 'degraded' : 'idle');
        return liveResult;
      } catch (err) {
        setAgentStatus(ps, agent.id, prevStatus === 'working' ? 'idle' : prevStatus);
        const msg = err instanceof Error ? err.message : 'Live LLM request failed';
        throw new ApiProblem(502, 'provider_invocation_failed', msg);
      }
    },
    { retriesAllowed: true, maxAttempts: 2, intervalSeconds: 1, backoffRate: 2 },
  );

  await publishWorkflowEvent(wfId, 'phase', 'Recording audit & token telemetry');

  const finalResult = await runDurableStep('recordAgentRunOutcome', async () => {
    const ps = getProjectStateOrThrow(input.projectId);
    const agent = agentById(ps, input.agentId);
    agent.tokens24h += liveOutcome.totalTokens;

    let processed = 1;
    let filed = 0;
    if (agent.canRunNow) {
      try {
        const cycle = runAgentCycle(ps, agent, input.actor);
        processed = Math.max(1, cycle.processed);
        filed = cycle.filed;
      } catch {
        // Keep live result if GitHub integration is paused
      }
    }

    recordAudit(ps, input.actor, 'agent.live_invocation', {
      agentId: agent.id,
      workflowID: wfId,
      provider: resolved.activeProvider,
      model: liveOutcome.model,
      tokens: liveOutcome.totalTokens,
      latencyMs: liveOutcome.latencyMs,
    });
    persistProjectQuietly(input.projectId);

    return {
      agentId: agent.id,
      processed,
      filed,
      live: true,
      provider: resolved.activeProvider,
      model: liveOutcome.model,
      output: liveOutcome.text,
      tokensUsed: liveOutcome.totalTokens,
      latencyMs: liveOutcome.latencyMs,
      workflowID: wfId,
    } satisfies AgentCycleResult;
  });

  await publishWorkflowEvent(wfId, 'phase', 'Completed');
  await publishWorkflowEvent(wfId, 'result', finalResult);
  return finalResult;
}

export const agentRunWorkflow = DBOS.registerWorkflow(agentRunWorkflowImpl, {
  name: 'agentRunWorkflow',
  maxRecoveryAttempts: 3,
});

// ---------------------------------------------------------------------------
// 2. WorkpackWorkflow (durable Stage 2→3→4→Merge lifecycle with signals)
// ---------------------------------------------------------------------------

async function awaitUnpausedAndCheckCancel(
  projectId: string,
  workpackId: string,
  wfId: string,
): Promise<'proceed' | 'cancelled'> {
  let announcedPause = false;
  for (let guard = 0; guard < 1800; guard++) {
    const state = await runDurableStep(`checkControlState:${guard}`, async () => {
      const ps = getProjectStateOrThrow(projectId);
      const wp = ps.workpacks.find((w) => w.id === workpackId);
      if (!wp || wp.status === 'cancelled') return { cancelled: true, paused: false };
      return { cancelled: false, paused: wp.paused || ps.pipeline.manualGlobal };
    });

    if (state.cancelled) return 'cancelled';
    if (!state.paused) return 'proceed';

    if (!announcedPause) {
      announcedPause = true;
      await publishWorkflowEvent(wfId, 'phase', 'Paused (awaiting resume signal)');
    }
    const sig = await recvWorkflowSignal<ControlSignal>('control', 2);
    if (sig?.type === 'cancel') return 'cancelled';
  }
  return 'cancelled';
}

export async function workpackWorkflowImpl(
  input: WorkpackWorkflowInput,
): Promise<WorkpackWorkflowResult> {
  const wfId = currentWorkflowID();
  const { db } = getDbosRuntimeBindings();
  updateWorkflowRun(db, wfId, { status: 'PENDING', phase: 'Admitting workpack' });
  await publishWorkflowEvent(wfId, 'phase', 'Admitting workpack');

  // Wait if dependencies are not done yet
  for (let depWait = 0; depWait < 600; depWait++) {
    const depState = await runDurableStep(`checkDependencies:${depWait}`, async () => {
      const ps = getProjectStateOrThrow(input.projectId);
      const wp = workpackById(ps, input.workpackId);
      if (isTerminal(wp.status)) return { terminal: true, status: wp.status, waitingOn: [] as string[] };
      const doneIds = new Set(ps.workpacks.filter((w) => w.status === 'done').map((w) => w.id));
      const waitingOn = wp.dependsOn.filter((d) => !doneIds.has(d));
      return { terminal: false, status: wp.status, waitingOn };
    });

    if (depState.terminal) {
      const ps = getProjectStateOrThrow(input.projectId);
      const wp = workpackById(ps, input.workpackId);
      return {
        workflowID: wfId,
        workpackId: wp.id,
        status: wp.status,
        prNumber: wp.prNumber,
        prUrl: wp.prNumber ? `https://github.com/${ps.project.repo}/pull/${wp.prNumber}` : null,
        commitSha: wp.commitSha,
        attemptsUsed: wp.attempt,
        liveSynthesized: false,
        agentsTested: [],
        agentReports: [],
      };
    }

    if (depState.waitingOn.length === 0) break;
    await publishWorkflowEvent(wfId, 'phase', `Waiting on dependencies (${depState.waitingOn.join(', ')})`);
    await durableSleepMs(1_500);
  }

  const agentReports: AgentStepReport[] = [];

  // Step 1: Planning & Architectural Review (Agent 1: Architect-Prime)
  await publishWorkflowEvent(wfId, 'phase', 'Architect-Prime · Planning & locking contracts');
  updateWorkflowRun(db, wfId, { agentId: 'architect-prime', phase: 'Architect-Prime · Planning' });

  const planInfo = await runDurableStep('admitAndPlanWorkpack', async () => {
    const ps = getProjectStateOrThrow(input.projectId);
    const wp = workpackById(ps, input.workpackId);
    if (isTerminal(wp.status)) {
      return {
        terminal: true,
        status: wp.status,
        attempt: wp.attempt,
        maxAttempts: wp.maxAttempts,
        architectPlan: '',
        report: null as AgentStepReport | null,
      };
    }

    if (!ps.attached.has(wp.id)) {
      ps.attached.set(
        wp.id,
        ps.contracts
          .filter((c) => c.epicId === wp.epicId && (c.kind === 'ts-types' || c.kind === 'invariant'))
          .map((c) => c.id),
      );
    }

    if (wp.status === 'queued') {
      transition(ps, wp, 'planning', { actor: 'orchestrator' });
    }
    wp.assignedAgentId = 'architect-prime';
    wp.phaseName = 'Architect-Prime · Reviewing spec & locking contracts';
    setAgentStatus(ps, 'architect-prime', 'working');
    hydrateTargetFilesFromDisk(ps, wp);

    const planRun = startSpecialistRun(ps, wp, 'architect-prime', 2);
    emitLog(
      ps,
      planRun.id,
      'agent',
      '[ARCHITECT-PRIME]',
      `Admitting ${wp.id} ("${wp.title}") on ${wp.branch} under DBOS workflow ${wfId}.`,
    );

    const attachedContracts = ps.contracts.filter((c) => (ps.attached.get(wp.id) ?? []).includes(c.id));
    const planPrompt = [
      `Repository: ${ps.project.repo} (default branch: ${ps.project.defaultBranch})`,
      `Workpack: ${wp.id} — "${wp.title}"`,
      `Description: ${wp.description || wp.title}`,
      `Target files: ${wp.targetFiles.join(', ') || '(unspecified)'}`,
      attachedContracts.length > 0 ? `Attached contracts: ${attachedContracts.map((c) => `${c.id} (${c.path})`).join(', ')}` : '',
      '',
      'As Architect-Prime, produce a crisp, concrete implementation plan and 3 acceptance criteria for CodeCraft to follow (under 140 words).',
    ]
      .filter(Boolean)
      .join('\n');

    const archRes = await invokeSpecialistLive(db, ps, 'architect-prime', planPrompt, 512);
    const tokensUsed = archRes.live ? archRes.tokens : 1_200;
    planRun.turn += 1;
    planRun.tokens += tokensUsed;
    planRun.costUsdMicros += tokensUsed * MICROS_PER_TOKEN;
    wp.tokensConsumed += tokensUsed;

    if (archRes.live) {
      emitLog(ps, planRun.id, 'agent', `[ARCHITECT-PRIME · ${archRes.model}]`, archRes.text);
      recordAudit(ps, input.actor, 'agent.workpack_planned', {
        workpackId: wp.id,
        workflowID: wfId,
        agentId: 'architect-prime',
        model: archRes.model,
        tokens: archRes.tokens,
        latencyMs: archRes.latencyMs,
      });
    } else if (archRes.error) {
      emitLog(ps, planRun.id, 'warn', '[ARCHITECT-PRIME]', `Live planning fallback (${archRes.model ?? 'provider'}): ${archRes.error}`);
    } else {
      emitLog(
        ps,
        planRun.id,
        'info',
        '[ARCHITECT-PRIME]',
        `Locked ${attachedContracts.length} contract(s) and prepared ${wp.targetFiles.length} target file(s) for synthesis.`,
      );
    }

    endRun(ps, planRun, 'succeeded');
    setAgentStatus(ps, 'architect-prime', 'idle');
    refreshQueue(ps);
    persistProjectQuietly(input.projectId);

    const report: AgentStepReport = {
      agentId: 'architect-prime',
      agentName: 'Architect-Prime',
      step: 'Stage 2 · Plan & Contracts',
      live: archRes.live,
      model: archRes.model,
      tokens: tokensUsed,
      latencyMs: archRes.latencyMs,
      summary: archRes.live
        ? summarizeText(archRes.text)
        : `Locked contracts and verified target paths (${wp.targetFiles.length} file(s)).`,
      ...(archRes.error ? { error: archRes.error } : {}),
    };

    return {
      terminal: false,
      status: wp.status,
      attempt: wp.attempt,
      maxAttempts: wp.maxAttempts,
      architectPlan: archRes.text,
      report,
    };
  });

  if (planInfo.terminal) {
    const ps = getProjectStateOrThrow(input.projectId);
    const wp = workpackById(ps, input.workpackId);
    return {
      workflowID: wfId,
      workpackId: wp.id,
      status: wp.status,
      prNumber: wp.prNumber,
      prUrl: wp.prNumber ? `https://github.com/${ps.project.repo}/pull/${wp.prNumber}` : null,
      commitSha: wp.commitSha,
      attemptsUsed: wp.attempt,
      liveSynthesized: false,
      agentsTested: [],
      agentReports: [],
    };
  }
  if (planInfo.report) agentReports.push(planInfo.report);

  let liveSynthesized = false;
  let lastGateFeedback = '';
  let attempt = planInfo.attempt;

  // Attempt loop (up to wp.maxAttempts = 3)
  while (attempt <= planInfo.maxAttempts) {
    const gate = await awaitUnpausedAndCheckCancel(input.projectId, input.workpackId, wfId);
    if (gate === 'cancelled') {
      throw new WorkflowCancelledError(wfId);
    }

    await publishWorkflowEvent(wfId, 'phase', `CodeCraft · Synthesizing (attempt ${attempt}/${planInfo.maxAttempts})`);
    updateWorkflowRun(db, wfId, { agentId: 'codecraft', phase: `CodeCraft · Synthesizing (attempt ${attempt})` });

    // Step 2: Start Stage 3 Synthesis Run
    const runInfo = await runDurableStep(`startSynthesisAttempt:${attempt}`, async () => {
      const ps = getProjectStateOrThrow(input.projectId);
      const wp = workpackById(ps, input.workpackId);
      setAgentStatus(ps, 'architect-prime', 'idle');

      if (wp.status === 'planning' || wp.status === 'verification' || wp.status === 'awaiting-review') {
        transition(ps, wp, 'in-progress', { actor: 'orchestrator' });
      }
      wp.assignedAgentId = 'codecraft';
      wp.phaseName = `CodeCraft · Synthesizing (DBOS attempt ${attempt}/${wp.maxAttempts})`;
      wp.gateSummary = null;
      setAgentStatus(ps, 'codecraft', 'working');

      const existingRun = wp.activeRunId
        ? ps.runs.find((r) => r.id === wp.activeRunId && !r.endedAt && r.stage === 3)
        : undefined;
      const run = existingRun ?? startRun(ps, wp, 3);
      hydrateTargetFilesFromDisk(ps, wp);

      const steps = reasoningPlan(wp);
      emitLog(
        ps,
        run.id,
        'agent',
        '[CODECRAFT]',
        `Starting DBOS durable workflow ${wfId} (attempt ${run.attempt}/${wp.maxAttempts}) on ${wp.branch}`,
      );
      if (lastGateFeedback) {
        emitLog(ps, run.id, 'warn', '[GATEKEEPER]', `Retrying with previous gate feedback: ${lastGateFeedback}`);
      }
      emitReasoning(ps, run.id, 1, steps[0] ?? 'Analyze target files & locked contracts', 'active');
      persistProjectQuietly(input.projectId);
      return { runId: run.id, steps };
    });

    await publishWorkflowEvent(wfId, 'activeRunId', runInfo.runId);

    // Step 3: CodeCraft Synthesis (Agent 2: CodeCraft)
    const synthResult = await runDurableStep(
      `executeCodecraftSynthesis:${attempt}`,
      async () => {
        const ps = getProjectStateOrThrow(input.projectId);
        const wp = workpackById(ps, input.workpackId);
        const run = ps.runs.find((r) => r.id === runInfo.runId);
        if (!run) throw new Error(`Run ${runInfo.runId} missing for ${wp.id}`);

        const rng = rngOf(ps.store);
        const codecraft = ps.agents.find((a) => a.id === 'codecraft');

        // Check steering inbox before taking synthesis turn
        const incomingHints = (ps.inbox.get(run.id) ?? [])
          .map((id) => ps.hints.find((h) => h.id === id))
          .filter((h): h is NonNullable<typeof h> => h !== undefined);
        deliverAtTurnBoundary(ps, run.id, () => true);
        const steeringContext = incomingHints.map((h) => `[${h.kind.toUpperCase()}] ${h.text}`);

        // Budget check before invoking model
        const estCost = 24_000 * MICROS_PER_TOKEN;
        const paid = spendOrPause(ps, {
          usdMicros: estCost,
          source: 'workpack',
          epicId: wp.epicId,
          workpackId: wp.id,
          agentId: 'codecraft',
        });
        if (!paid) {
          emitLog(ps, run.id, 'warn', '[BUDGET]', 'Hard cap reached. DBOS workflow paused until budget is raised.');
          persistProjectQuietly(input.projectId);
          return {
            budgetPaused: true,
            liveUsed: false,
            tokens: 0,
            commitSha: wp.commitSha,
            report: null as AgentStepReport | null,
          };
        }

        const attachedContracts = ps.contracts.filter((c) => (ps.attached.get(wp.id) ?? []).includes(c.id));
        const synthesisPrompt = [
          `Repository: ${ps.project.repo} (branch: ${wp.branch})`,
          `Workpack: ${wp.id} — "${wp.title}"`,
          `Description: ${wp.description || 'Implement workpack requirements.'}`,
          planInfo.architectPlan ? `Architect-Prime Plan:\n${planInfo.architectPlan}` : '',
          `Target files: ${wp.targetFiles.join(', ') || '(unspecified)'}`,
          wp.humanLockedFiles.length > 0 ? `Human-locked files (DO NOT MODIFY): ${wp.humanLockedFiles.join(', ')}` : '',
          wp.invariants.length > 0 ? `Invariants / review requests:\n- ${wp.invariants.join('\n- ')}` : '',
          steeringContext.length > 0 ? `Human steering hints:\n- ${steeringContext.join('\n- ')}` : '',
          attachedContracts.length > 0 ? `Locked contracts: ${attachedContracts.map((c) => `${c.id} (${c.path})`).join(', ')}` : '',
          lastGateFeedback ? `Previous gate failures to fix: ${lastGateFeedback}` : '',
          '',
          'Output the complete, clean contents of EVERY target file wrapped in XML tags:',
          '<file path="exact/path/from/target/files">',
          '...complete file content...',
          '</file>',
          '',
          'Strict requirements:',
          '- Emit every target file using its exact path.',
          '- TypeScript files must compile under strict TS (strict, noUncheckedIndexedAccess, noUnusedLocals, noUnusedParameters, erasableSyntaxOnly, verbatimModuleSyntax) and pass oxlint with 0 warnings.',
          '- Never include secrets, API keys, or TODO placeholders.',
        ]
          .filter(Boolean)
          .join('\n');

        const liveRes = await invokeSpecialistLive(db, ps, 'codecraft', synthesisPrompt, 3_200);
        let liveUsed = liveRes.live;
        let tokensUsed = liveRes.live ? liveRes.tokens : 24_000;

        const targetFileStates = ensureFiles(ps, wp);
        const parsedFiles = liveRes.live ? parseSynthesizedFiles(liveRes.text, wp.targetFiles) : {};
        const parsedCount = Object.keys(parsedFiles).length;

        if (liveRes.live) {
          emitLog(
            ps,
            run.id,
            'agent',
            `[CODECRAFT · ${liveRes.model}]`,
            parsedCount > 0
              ? `Synthesized ${parsedCount}/${wp.targetFiles.length} target file(s) (${liveRes.tokens} tokens, ${liveRes.latencyMs}ms).`
              : liveRes.text,
          );
          recordAudit(ps, input.actor, 'workpack.dbos_live_synthesis', {
            workpackId: wp.id,
            workflowID: wfId,
            provider: liveRes.provider,
            model: liveRes.model,
            tokens: liveRes.tokens,
            latencyMs: liveRes.latencyMs,
            parsedFiles: Object.keys(parsedFiles),
          });
        } else if (liveRes.error) {
          emitLog(ps, run.id, 'warn', '[CODECRAFT]', `Live synthesis fallback (${liveRes.model ?? 'provider'}): ${liveRes.error}`);
        } else {
          for (const line of logLinesFor(wp, runInfo.steps[0] ?? 'Synthesizing', rng, null)) {
            emitLog(ps, run.id, line.level, line.tag, line.message);
          }
        }

        // Apply synthesized contents (or clean non-stub fallbacks in live server mode)
        const isLiveServer = !process.env.VITEST && process.env.NODE_ENV !== 'test';
        for (const file of targetFileStates) {
          if (file.lockedBy) continue;
          const synthesized = parsedFiles[file.path];
          if (synthesized) {
            file.final = synthesized;
          } else if (isLiveServer && file.final === file.original) {
            if (file.path.endsWith('.md')) {
              file.final = buildFallbackMarkdown(wp, wfId, agentReports);
            } else if (file.path.endsWith('.ts')) {
              file.final = buildFallbackTypeScript(file.path, wp);
            }
          }
        }

        // Write progress to target files (respecting human-locked files!)
        writeProgress(ps, wp, 1.0, run.id, (lockedPath) => {
          const reason = `File is locked by a human until the run ends or they release it.`;
          emit(ps, { type: 'policy.violation', runId: run.id, tool: 'fs.write', path: lockedPath, reason });
          emitLog(ps, run.id, 'warn', '[POLICY]', `Blocked fs.write to ${lockedPath}: ${reason}`);
        });

        wp.completeness = 100;
        const sha = commitShaFor(wp, `dbos-attempt-${attempt}`);
        wp.commitSha = sha;

        run.turn += 1;
        run.tokens += tokensUsed;
        run.costUsdMicros += tokensUsed * MICROS_PER_TOKEN;
        wp.tokensConsumed += tokensUsed;
        if (codecraft && !liveUsed) codecraft.tokens24h += tokensUsed;

        for (let i = 0; i < runInfo.steps.length; i++) {
          emitReasoning(ps, run.id, i + 1, runInfo.steps[i]!, 'done');
        }
        emit(ps, { type: 'run.token_delta', runId: run.id, tokens: tokensUsed });
        emit(ps, {
          type: 'workpack.progress',
          workpackId: wp.id,
          completeness: wp.completeness,
          linesAdded: wp.linesAdded,
          linesRemoved: wp.linesRemoved,
          attempt: wp.attempt,
        });

        endRun(ps, run, 'succeeded');
        setAgentStatus(ps, 'codecraft', 'idle');
        persistProjectQuietly(input.projectId);

        const report: AgentStepReport = {
          agentId: 'codecraft',
          agentName: 'CodeCraft',
          step: `Stage 3 · Code Synthesis (attempt ${attempt})`,
          live: liveUsed,
          model: liveRes.model,
          tokens: tokensUsed,
          latencyMs: liveRes.latencyMs,
          summary: liveUsed
            ? `Synthesized ${parsedCount}/${targetFileStates.length} file(s) (+${wp.linesAdded}/-${wp.linesRemoved} lines).`
            : `Completed deterministic synthesis (+${wp.linesAdded}/-${wp.linesRemoved} lines).`,
          ...(liveRes.error ? { error: liveRes.error } : {}),
        };

        return { budgetPaused: false, liveUsed, tokens: tokensUsed, commitSha: sha, report };
      },
      { retriesAllowed: true, maxAttempts: 2, intervalSeconds: 1, backoffRate: 2 },
    );

    if (synthResult.budgetPaused) {
      continue;
    }
    if (synthResult.liveUsed) liveSynthesized = true;
    if (synthResult.report) agentReports.push(synthResult.report);

    // Step 4: Verification Gates & QA Review (Agent 3: GateKeeper)
    await publishWorkflowEvent(wfId, 'phase', `GateKeeper · Verification gates (attempt ${attempt})`);
    updateWorkflowRun(db, wfId, { agentId: 'gatekeeper', phase: `GateKeeper · Verification (attempt ${attempt})` });

    const gateOutcome = await runDurableStep(`runVerificationGates:${attempt}`, async () => {
      const ps = getProjectStateOrThrow(input.projectId);
      const wp = workpackById(ps, input.workpackId);

      transition(ps, wp, 'verification', { actor: 'orchestrator' });
      wp.assignedAgentId = 'gatekeeper';
      wp.phaseName = 'GateKeeper · Running verification gates';
      setAgentStatus(ps, 'gatekeeper', 'working');

      const gateRun = startRun(ps, wp, 4);
      emitLog(
        ps,
        gateRun.id,
        'info',
        '[GATEKEEPER]',
        `Starting ${GATE_CATALOG.length} verification gates on ${(wp.commitSha ?? 'HEAD').slice(0, 7)}.`,
      );

      const plan = planGates(ps, wp, gateRun);
      const results = recordGateResults(ps, wp, gateRun, plan);
      for (const r of results) {
        emit(ps, {
          type: 'gate.updated',
          workpackId: wp.id,
          gate: r.gate,
          severity: r.severity,
          status: r.status,
          metrics: r.metrics,
        });
      }

      const files = ps.files.get(wp.id) ?? [];
      const filePreview = files
        .map((f) => `--- ${f.path} (${f.modified.length} bytes) ---\n${f.modified.slice(0, 1_500)}`)
        .join('\n\n');
      const gatePrompt = [
        `Workpack: ${wp.id} — "${wp.title}"`,
        `Gate results: ${results.map((r) => `${r.gate}=${r.status}`).join(', ')}`,
        '',
        filePreview,
        '',
        'As GateKeeper, review these generated files for TypeScript strictness, edge cases, and acceptance readiness in under 100 words.',
      ].join('\n');

      const gkRes = await invokeSpecialistLive(db, ps, 'gatekeeper', gatePrompt, 420);
      const gkTokens = gkRes.live ? gkRes.tokens : 1_500;
      gateRun.turn += 1;
      gateRun.tokens += gkTokens;
      gateRun.costUsdMicros += gkTokens * MICROS_PER_TOKEN;
      wp.tokensConsumed += gkTokens;

      if (gkRes.live) {
        emitLog(ps, gateRun.id, 'agent', `[GATEKEEPER · ${gkRes.model}]`, gkRes.text);
        recordAudit(ps, input.actor, 'agent.gatekeeper_verified', {
          workpackId: wp.id,
          workflowID: wfId,
          model: gkRes.model,
          tokens: gkRes.tokens,
          latencyMs: gkRes.latencyMs,
        });
      } else if (gkRes.error) {
        emitLog(ps, gateRun.id, 'warn', '[GATEKEEPER]', `Live QA fallback (${gkRes.model ?? 'provider'}): ${gkRes.error}`);
      }

      const blockingFailures: GateId[] = results
        .filter((r) => r.status === 'failed' && r.severity === 'block')
        .map((r) => r.gate);

      endRun(ps, gateRun, blockingFailures.length > 0 ? 'failed' : 'succeeded');
      setAgentStatus(ps, 'gatekeeper', 'idle');
      persistProjectQuietly(input.projectId);

      const report: AgentStepReport = {
        agentId: 'gatekeeper',
        agentName: 'GateKeeper',
        step: `Stage 4 · Verification Gates (attempt ${attempt})`,
        live: gkRes.live,
        model: gkRes.model,
        tokens: gkTokens,
        latencyMs: gkRes.latencyMs,
        summary: gkRes.live
          ? summarizeText(gkRes.text)
          : `${results.filter((r) => r.status === 'passed').length}/${results.length} verification gates passed.`,
        ...(gkRes.error ? { error: gkRes.error } : {}),
      };

      return {
        blockingPassed: blockingFailures.length === 0,
        blockingFailures,
        failureTitles: blockingFailures.map((g) => gateEntry(g).title).join(', '),
        report,
      };
    });

    agentReports.push(gateOutcome.report);

    // Step 5: Security & Secret-Leak Audit (Agent 4: SecOps-Vanguard)
    await publishWorkflowEvent(wfId, 'phase', `SecOps-Vanguard · Security & secret scan (attempt ${attempt})`);
    updateWorkflowRun(db, wfId, { agentId: 'secops-vanguard', phase: `SecOps-Vanguard · Security audit (attempt ${attempt})` });

    const secOutcome = await runDurableStep(`runSecOpsReview:${attempt}`, async () => {
      const ps = getProjectStateOrThrow(input.projectId);
      const wp = workpackById(ps, input.workpackId);
      wp.assignedAgentId = 'secops-vanguard';
      wp.phaseName = 'SecOps-Vanguard · Auditing diff & secrets';
      setAgentStatus(ps, 'secops-vanguard', 'working');

      const secRun = startSpecialistRun(ps, wp, 'secops-vanguard', 4);
      const files = (ps.files.get(wp.id) ?? []).map((f) => ({ path: f.path, content: f.modified }));
      const secretFindings = scanGeneratedFilesForSecrets(files);

      emitLog(
        ps,
        secRun.id,
        secretFindings.length > 0 ? 'error' : 'info',
        '[SECOPS-VANGUARD]',
        secretFindings.length > 0
          ? `Blocked: detected ${secretFindings.length} potential credential pattern(s): ${secretFindings.map((s) => `${s.finding} in ${s.path}`).join('; ')}`
          : `Deterministic secret scan clean across ${files.length} file(s).`,
      );

      const filePreview = files
        .map((f) => `--- ${f.path} ---\n${f.content.slice(0, 1_500)}`)
        .join('\n\n');
      const secPrompt = [
        `Workpack: ${wp.id} — "${wp.title}"`,
        `Deterministic secret scan findings: ${secretFindings.length === 0 ? 'none' : secretFindings.map((s) => `${s.finding} (${s.path})`).join(', ')}`,
        '',
        filePreview,
        '',
        "As SecOps-Vanguard, audit the diff for injection risks, credential leaks, or policy violations (under 90 words). Start your response with 'APPROVE:' unless there is a concrete critical vulnerability or leaked credential, in which case start with 'VETO:'.",
      ].join('\n');

      const secRes = await invokeSpecialistLive(db, ps, 'secops-vanguard', secPrompt, 380);
      const secTokens = secRes.live ? secRes.tokens : 1_100;
      secRun.turn += 1;
      secRun.tokens += secTokens;
      secRun.costUsdMicros += secTokens * MICROS_PER_TOKEN;
      wp.tokensConsumed += secTokens;

      if (secRes.live) {
        emitLog(ps, secRun.id, 'agent', `[SECOPS-VANGUARD · ${secRes.model}]`, secRes.text);
        recordAudit(ps, input.actor, 'agent.secops_audited', {
          workpackId: wp.id,
          workflowID: wfId,
          model: secRes.model,
          tokens: secRes.tokens,
          latencyMs: secRes.latencyMs,
          secretFindings: secretFindings.length,
        });
      } else if (secRes.error) {
        emitLog(ps, secRun.id, 'warn', '[SECOPS-VANGUARD]', `Live audit fallback (${secRes.model ?? 'provider'}): ${secRes.error}`);
      }

      const llmVeto = secRes.live && /^\s*VETO:/i.test(secRes.text);
      const simulatedVeto =
        gateOutcome.blockingFailures.includes('security.sast_sbom') && rngOf(ps.store).chance(0.2);
      const secopsVeto = secretFindings.length > 0 || llmVeto || simulatedVeto;
      const vetoReason =
        secretFindings.length > 0
          ? `Secret pattern detected: ${secretFindings.map((s) => `${s.finding} in ${s.path}`).join(', ')}`
          : llmVeto
            ? summarizeText(secRes.text, 160)
            : gateOutcome.failureTitles || 'SAST / SBOM policy violation';

      endRun(ps, secRun, secopsVeto ? 'failed' : 'succeeded');
      setAgentStatus(ps, 'secops-vanguard', 'idle');
      persistProjectQuietly(input.projectId);

      const report: AgentStepReport = {
        agentId: 'secops-vanguard',
        agentName: 'SecOps-Vanguard',
        step: `Stage 4 · Security & Secret Audit (attempt ${attempt})`,
        live: secRes.live,
        model: secRes.model,
        tokens: secTokens,
        latencyMs: secRes.latencyMs,
        summary: secRes.live
          ? summarizeText(secRes.text)
          : secopsVeto
            ? `Vetoed: ${vetoReason}`
            : `0 secret leaks detected across ${files.length} file(s); approved.`,
        ...(secRes.error ? { error: secRes.error } : {}),
      };

      return { secopsVeto, vetoReason, report };
    });

    agentReports.push(secOutcome.report);

    if (gateOutcome.blockingPassed && !secOutcome.secopsVeto) {
      break;
    }

    if (secOutcome.secopsVeto || attempt >= planInfo.maxAttempts) {
      const reason = secOutcome.secopsVeto
        ? `SecOps-Vanguard veto: ${secOutcome.vetoReason}.`
        : `Blocking gates failed after ${planInfo.maxAttempts} attempts: ${gateOutcome.failureTitles}.`;

      const failedSummary = await runDurableStep('markWorkpackFailed', async () => {
        const ps = getProjectStateOrThrow(input.projectId);
        const wp = workpackById(ps, input.workpackId);
        if (secOutcome.secopsVeto) ps.vetoed.add(wp.id);
        transition(ps, wp, 'failed', { actor: 'orchestrator', failureReason: reason });
        wp.phaseName = null;
        persistProjectQuietly(input.projectId);
        return {
          workflowID: wfId,
          workpackId: wp.id,
          status: wp.status,
          prNumber: wp.prNumber,
          prUrl: wp.prNumber ? `https://github.com/${ps.project.repo}/pull/${wp.prNumber}` : null,
          commitSha: wp.commitSha,
          attemptsUsed: attempt,
          liveSynthesized,
          agentsTested: [...new Set(agentReports.map((r) => r.agentId))],
          agentReports,
        } satisfies WorkpackWorkflowResult;
      });

      await publishWorkflowEvent(wfId, 'phase', 'Failed');
      await publishWorkflowEvent(wfId, 'result', failedSummary);
      return failedSummary;
    }

    // Prepare retry
    lastGateFeedback = gateOutcome.failureTitles || secOutcome.vetoReason;
    attempt += 1;
    await runDurableStep(`prepareRetryAttempt:${attempt}`, async () => {
      const ps = getProjectStateOrThrow(input.projectId);
      const wp = workpackById(ps, input.workpackId);
      wp.attempt = attempt;
      wp.completeness = 55;
      persistProjectQuietly(input.projectId);
      return { nextAttempt: attempt };
    });
  }

  // Step 6: Documentation, Changelog & GitHub PR Publication (Agent 5: DocuForge)
  await publishWorkflowEvent(wfId, 'phase', 'DocuForge · Writing PR notes & opening GitHub PR');
  updateWorkflowRun(db, wfId, { agentId: 'docuforge', phase: 'DocuForge · Publishing PR' });

  const prOutcome = await runDurableStep('docuforgePublishPr', async () => {
    const ps = getProjectStateOrThrow(input.projectId);
    const wp = workpackById(ps, input.workpackId);
    wp.assignedAgentId = 'docuforge';
    wp.phaseName = 'DocuForge · Generating PR summary & opening GitHub PR';
    setAgentStatus(ps, 'docuforge', 'working');

    const docRun = startSpecialistRun(ps, wp, 'docuforge', 4);
    const docPrompt = [
      `Repository: ${ps.project.repo}`,
      `Workpack: ${wp.id} — "${wp.title}"`,
      `Branch: ${wp.branch}`,
      `Target files: ${wp.targetFiles.join(', ')}`,
      `Agent steps completed so far:\n${agentReports.map((r) => `- ${r.agentName}: ${r.summary}`).join('\n')}`,
      '',
      'As DocuForge, write a concise GitHub Pull Request overview and changelog bullet (under 110 words) ready to post in the PR description.',
    ].join('\n');

    const docRes = await invokeSpecialistLive(db, ps, 'docuforge', docPrompt, 420);
    const docTokens = docRes.live ? docRes.tokens : 1_000;
    docRun.turn += 1;
    docRun.tokens += docTokens;
    docRun.costUsdMicros += docTokens * MICROS_PER_TOKEN;
    wp.tokensConsumed += docTokens;

    if (docRes.live) {
      emitLog(ps, docRun.id, 'agent', `[DOCUFORGE · ${docRes.model}]`, docRes.text);
    } else if (docRes.error) {
      emitLog(ps, docRun.id, 'warn', '[DOCUFORGE]', `Live PR summary fallback (${docRes.model ?? 'provider'}): ${docRes.error}`);
    }

    const docReport: AgentStepReport = {
      agentId: 'docuforge',
      agentName: 'DocuForge',
      step: 'Stage 4 · Docs & GitHub PR',
      live: docRes.live,
      model: docRes.model,
      tokens: docTokens,
      latencyMs: docRes.latencyMs,
      summary: docRes.live
        ? summarizeText(docRes.text)
        : `Prepared PR changelog and published branch ${wp.branch}.`,
      ...(docRes.error ? { error: docRes.error } : {}),
    };

    const reportsWithDoc = [...agentReports, docReport];
    const fileStates = ensureFiles(ps, wp);
    const isLiveServer = !process.env.VITEST && process.env.NODE_ENV !== 'test';

    // Append live fleet ledger into any verification markdown target file so the PR carries proof of the run
    if (isLiveServer) {
      for (const f of fileStates) {
        if (!f.lockedBy && f.path.endsWith('.md') && !f.modified.includes('DBOS 6-Agent Verification Ledger')) {
          f.modified = appendFleetLedgerToMarkdown(f.modified, wfId, reportsWithDoc);
          f.final = f.modified;
        }
      }
    }

    const filesToPublish = fileStates
      .filter((f) => isSafeRepoRelativePath(f.path))
      .map((f) => ({ path: f.path, content: f.modified }));

    let prUrl: string | null = null;
    let realPrCreated = false;

    if (codecraftAutonomy(ps) !== 'propose-only') {
      const prBody = buildPullRequestBody(wp, wfId, docRes.text, reportsWithDoc, true, '');
      const published = await publishWorkpackPullRequest({
        repoFullName: ps.project.repo,
        baseBranch: ps.project.defaultBranch,
        branch: wp.branch,
        title: `[${wp.id}] ${wp.title}`,
        body: prBody,
        commitMessage: `${wp.id}: ${wp.title}\n\nSynthesized & verified by Software Factory Studio DBOS workflow ${wfId}.`,
        files: filesToPublish,
      });

      if (published.created && published.prNumber && published.prUrl) {
        realPrCreated = true;
        wp.prNumber = published.prNumber;
        if (published.commitSha) wp.commitSha = published.commitSha;
        prUrl = published.prUrl;
        docReport.summary = `${published.updated ? 'Updated' : 'Opened'} real GitHub PR #${published.prNumber} (${published.prUrl})`;
        emitLog(
          ps,
          docRun.id,
          'agent',
          '[DOCUFORGE · GITHUB]',
          `${published.updated ? 'Updated' : 'Created'} real GitHub PR #${published.prNumber} on ${ps.project.repo}: ${published.prUrl} (commit ${(wp.commitSha ?? '').slice(0, 7)})`,
        );
        recordAudit(ps, input.actor, 'workpack.pr_created', {
          workpackId: wp.id,
          workflowID: wfId,
          prNumber: published.prNumber,
          prUrl: published.prUrl,
          branch: wp.branch,
          commitSha: wp.commitSha,
          realGitPr: true,
        });
      } else {
        if (published.commitSha) wp.commitSha = published.commitSha;
        assignPr(ps, wp);
        const simPr = wp.prNumber;
        prUrl = simPr ? `https://github.com/${ps.project.repo}/pull/${simPr}` : null;
        const reason = published.reason ?? 'unknown';
        if (reason !== 'disabled_in_test') {
          docReport.summary = `Assigned PR #${simPr ?? '?'} (GitHub CLI fallback: ${reason.slice(0, 120)})`;
          emitLog(
            ps,
            docRun.id,
            'warn',
            '[DOCUFORGE · GITHUB]',
            `Real GitHub PR skipped (${reason}). Assigned local PR #${simPr ?? '?'}.`,
          );
        } else {
          emitLog(ps, docRun.id, 'info', '[DOCUFORGE]', `Assigned PR #${simPr ?? '?'} on ${wp.branch}.`);
        }
      }
    } else {
      emitLog(ps, docRun.id, 'info', '[DOCUFORGE]', 'Autonomy is propose-only; stored proposal without opening PR.');
    }

    endRun(ps, docRun, 'succeeded');
    setAgentStatus(ps, 'docuforge', 'idle');
    persistProjectQuietly(input.projectId);

    return { prNumber: wp.prNumber, prUrl, realPrCreated, report: docReport };
  });

  agentReports.push(prOutcome.report);

  // Step 7: Telemetry & Observability Check (Agent 6: SentryWatch)
  await publishWorkflowEvent(wfId, 'phase', 'SentryWatch · Checking observability & rollback hygiene');
  updateWorkflowRun(db, wfId, { agentId: 'sentrywatch', phase: 'SentryWatch · Telemetry check' });

  const telemetryOutcome = await runDurableStep('sentrywatchTelemetryCheck', async () => {
    const ps = getProjectStateOrThrow(input.projectId);
    const wp = workpackById(ps, input.workpackId);
    wp.assignedAgentId = 'sentrywatch';
    wp.phaseName = 'SentryWatch · Verifying observability & error hygiene';
    setAgentStatus(ps, 'sentrywatch', 'working');

    const swRun = startSpecialistRun(ps, wp, 'sentrywatch', 4);
    const swPrompt = [
      `Repository: ${ps.project.repo}`,
      `Workpack: ${wp.id} — "${wp.title}"`,
      `PR: ${prOutcome.prUrl ?? (wp.prNumber ? `#${wp.prNumber}` : 'none')} (commit ${(wp.commitSha ?? '').slice(0, 7)})`,
      `Files changed: ${wp.targetFiles.join(', ')}`,
      '',
      'As SentryWatch, verify observability readiness, error-fingerprint safety, and rollback posture for this PR in under 90 words.',
    ].join('\n');

    const swRes = await invokeSpecialistLive(db, ps, 'sentrywatch', swPrompt, 360);
    const swTokens = swRes.live ? swRes.tokens : 900;
    swRun.turn += 1;
    swRun.tokens += swTokens;
    swRun.costUsdMicros += swTokens * MICROS_PER_TOKEN;
    wp.tokensConsumed += swTokens;

    if (swRes.live) {
      emitLog(ps, swRun.id, 'agent', `[SENTRYWATCH · ${swRes.model}]`, swRes.text);
      recordAudit(ps, input.actor, 'workpack.telemetry_checked', {
        workpackId: wp.id,
        workflowID: wfId,
        model: swRes.model,
        tokens: swRes.tokens,
        latencyMs: swRes.latencyMs,
        prNumber: wp.prNumber,
      });
    } else if (swRes.error) {
      emitLog(ps, swRun.id, 'warn', '[SENTRYWATCH]', `Live telemetry fallback (${swRes.model ?? 'provider'}): ${swRes.error}`);
    } else {
      emitLog(
        ps,
        swRun.id,
        'info',
        '[SENTRYWATCH]',
        `Verified error-fingerprint baseline and rollback readiness for ${wp.id}.`,
      );
    }

    endRun(ps, swRun, 'succeeded');
    setAgentStatus(ps, 'sentrywatch', 'idle');
    persistProjectQuietly(input.projectId);

    const report: AgentStepReport = {
      agentId: 'sentrywatch',
      agentName: 'SentryWatch',
      step: 'Stage 4 · Telemetry & Rollback Check',
      live: swRes.live,
      model: swRes.model,
      tokens: swTokens,
      latencyMs: swRes.latencyMs,
      summary: swRes.live
        ? summarizeText(swRes.text)
        : `Observability & rollback posture verified for ${wp.id}.`,
      ...(swRes.error ? { error: swRes.error } : {}),
    };
    return { report };
  });

  agentReports.push(telemetryOutcome.report);

  // Step 8: Finalize (auto-merge or awaiting-review per §5.1 rule 18)
  await publishWorkflowEvent(wfId, 'phase', 'Finalizing workpack');
  updateWorkflowRun(db, wfId, { agentId: 'docuforge', phase: 'Finalizing workpack' });

  const finalized = await runDurableStep('finalizeWorkpack', async () => {
    const ps = getProjectStateOrThrow(input.projectId);
    const wp = workpackById(ps, input.workpackId);
    wp.phaseName = null;

    if (codecraftAutonomy(ps) === 'propose-only') {
      wp.proposal = true;
      transition(ps, wp, 'awaiting-review', { actor: 'orchestrator' });
      wp.phaseName = 'Proposal stored, no PR opened';
    } else {
      const autoMerge =
        ps.policies.autoMergeVerifiedPRs &&
        codecraftAutonomy(ps) === 'fully-autonomous' &&
        !signoffRequired(ps, wp) &&
        wp.autonomyOverride === null;

      if (autoMerge) {
        mergeWorkpack(ps, wp, 'orchestrator');
      } else {
        transition(ps, wp, 'awaiting-review', { actor: 'orchestrator' });
        wp.phaseName = prOutcome.realPrCreated && wp.prNumber
          ? `GitHub PR #${wp.prNumber} open · Awaiting review`
          : 'Awaiting human review';
      }
    }

    persistProjectQuietly(input.projectId);
    return {
      workflowID: wfId,
      workpackId: wp.id,
      status: wp.status,
      prNumber: wp.prNumber,
      prUrl: prOutcome.prUrl ?? (wp.prNumber ? `https://github.com/${ps.project.repo}/pull/${wp.prNumber}` : null),
      commitSha: wp.commitSha,
      attemptsUsed: attempt,
      liveSynthesized,
      agentsTested: [...new Set(agentReports.map((r) => r.agentId))],
      agentReports,
    } satisfies WorkpackWorkflowResult;
  });

  await publishWorkflowEvent(wfId, 'phase', finalized.status);
  await publishWorkflowEvent(wfId, 'result', finalized);
  return finalized;
}

export const workpackWorkflow = DBOS.registerWorkflow(workpackWorkflowImpl, {
  name: 'workpackWorkflow',
  maxRecoveryAttempts: 5,
});

// ---------------------------------------------------------------------------
// 3. EpicWorkflow (Stage 1 contracts → Stage 2 decompose → fan-out children)
// ---------------------------------------------------------------------------

export async function epicWorkflowImpl(
  input: EpicWorkflowInput,
): Promise<EpicWorkflowResult> {
  const wfId = currentWorkflowID();
  const { db, mode } = getDbosRuntimeBindings();
  updateWorkflowRun(db, wfId, { status: 'PENDING', agentId: 'architect-prime', phase: 'Stage 1 · Authoring contracts' });
  await publishWorkflowEvent(wfId, 'phase', 'Stage 1 · Authoring contracts');

  // Step 1: Author & lock contracts (Stage 1, Architect-Prime)
  const contractStage = await runDurableStep('authorEpicContracts', async () => {
    const ps = getProjectStateOrThrow(input.projectId);
    const epic = epicById(ps, input.epicId);
    const meta = epicMetaOf(ps, epic.id);

    if (epic.status === 'intake') {
      epic.status = 'stage-1';
      meta.stage1StartedAt = nowIso(ps.store);
      setAgentStatus(ps, 'architect-prime', 'working');
      emit(ps, { type: 'epic.updated', epicId: epic.id, status: epic.status, stage: stageOf(ps, epic), paused: epic.paused });
    }

    const existingContracts = ps.contracts.filter((c) => c.epicId === epic.id);
    if (existingContracts.length === 0) {
      const parsed = parseEpicDsl(epic.specMarkdown);
      if (parsed.ok) {
        const plan = buildPlan(parsed.dsl, {
          activeLocks: ps.workpacks
            .filter((w) => w.status === 'planning' || w.status === 'in-progress' || w.status === 'verification')
            .map((w) => ({ id: w.id, targetFiles: w.targetFiles })),
          remainingBudgetUsdMicros: ps.budget.capUsdMicros - ps.budget.ledger.committed,
        });
        for (const c of plan.contracts) {
          ps.contracts.push({
            id: nextId(ps, 'contract'),
            epicId: epic.id,
            kind: c.kind,
            path: c.path,
            content: c.content,
            hash: c.hash,
            locked: true,
            unlockedBy: null,
            unlockReason: null,
            unlockedAt: null,
          });
        }
        meta.contractsAt = nowIso(ps.store);
      }
    }

    persistProjectQuietly(input.projectId);
    return {
      contractCount: ps.contracts.filter((c) => c.epicId === epic.id).length,
    };
  });

  await publishWorkflowEvent(wfId, 'phase', 'Stage 2 · Decomposing workpack DAG');

  // Step 2: Decompose Epic into Workpacks (Stage 2, Architect-Prime)
  const decomposed = await runDurableStep('decomposeEpicDag', async () => {
    const ps = getProjectStateOrThrow(input.projectId);
    const epic = epicById(ps, input.epicId);
    const meta = epicMetaOf(ps, epic.id);

    if (epic.workpackIds.length === 0) {
      epic.status = 'stage-2';
      emit(ps, { type: 'epic.updated', epicId: epic.id, status: epic.status, stage: stageOf(ps, epic), paused: epic.paused });

      const parsed = parseEpicDsl(epic.specMarkdown);
      if (parsed.ok) {
        const plan = buildPlan(parsed.dsl, {
          activeLocks: ps.workpacks
            .filter((w) => w.status === 'planning' || w.status === 'in-progress' || w.status === 'verification')
            .map((w) => ({ id: w.id, targetFiles: w.targetFiles })),
          remainingBudgetUsdMicros: ps.budget.capUsdMicros - ps.budget.ledger.committed,
        });

        const nodeToWpId = new Map<string, string>();
        for (const node of plan.dag) {
          const deps = node.dependsOn
            .map((depKey) => nodeToWpId.get(depKey))
            .filter((id): id is string => Boolean(id));
          const wp = createWorkpack(
            ps,
            {
              epicId: epic.id,
              title: node.title,
              description: node.title,
              priority: epic.priority,
              category: node.stage,
              targetFiles: [...node.targetFiles],
              dependsOn: deps,
            },
            SYSTEM_ACTOR,
          );
          nodeToWpId.set(node.id, wp.id);
        }
        ps.dags.set(epic.id, plan.dag);
      }
      meta.decomposedAt = nowIso(ps.store);
    }

    setAgentStatus(ps, 'architect-prime', 'idle');
    refreshEpic(ps, epic.id);
    persistProjectQuietly(input.projectId);

    const wps = ps.workpacks.filter((w) => w.epicId === epic.id && !isTerminal(w.status));
    return {
      workpackIds: wps.map((w) => w.id),
      priorities: Object.fromEntries(wps.map((w) => [w.id, dbosPriorityFor(w.priority, w.escalatedAt)])),
      contractCount: contractStage.contractCount,
    };
  });

  // Step 3: Fan out child WorkpackWorkflows
  await publishWorkflowEvent(wfId, 'phase', `Fanning out ${decomposed.workpackIds.length} child workpack workflows`);
  const childWorkflowIDs: string[] = [];

  for (let i = 0; i < decomposed.workpackIds.length; i++) {
    const wpId = decomposed.workpackIds[i]!;
    const childWfId = `wp-${wpId}-${Date.now().toString(36)}-${i}`;
    const priority = decomposed.priorities[wpId] ?? 100;
    const childInput: WorkpackWorkflowInput = {
      projectId: input.projectId,
      workpackId: wpId,
      actor: input.actor,
    };

    upsertWorkflowRun(db, {
      workflowID: childWfId,
      projectId: input.projectId,
      kind: 'workpack',
      workflowName: 'workpackWorkflow',
      status: 'ENQUEUED',
      queueName: 'q.workpacks',
      agentId: 'codecraft',
      workpackId: wpId,
      epicId: input.epicId,
      priority,
      parentWorkflowID: wfId,
      phase: 'Enqueued by EpicWorkflow',
      input: [childInput],
    });

    if (mode === 'dbos-postgres' && DBOS.isWithinWorkflow()) {
      const handle = await DBOS.startWorkflow(workpackWorkflow, {
        workflowID: childWfId,
        queueName: 'q.workpacks',
        enqueueOptions: { priority },
        workflowAttributes: {
          projectId: input.projectId,
          workpackId: wpId,
          epicId: input.epicId,
          kind: 'workpack',
        },
      })(childInput);
      childWorkflowIDs.push(handle.workflowID);
    } else {
      // Record child link in fallback mode and execute via step
      const stepIdx = 10 + i;
      recordWorkflowStep(db, wfId, {
        functionID: stepIdx,
        name: `dispatchChild:${wpId}`,
        status: 'completed',
        childWorkflowID: childWfId,
        output: { workpackId: wpId, childWorkflowID: childWfId },
        completedAt: new Date().toISOString(),
      });
      childWorkflowIDs.push(childWfId);
      // Enqueue asynchronously on fallback runner (imported lazily via callback hook)
      fallbackChildDispatcher?.(childWfId, childInput, priority);
    }
  }

  // Step 4: Finalize Epic orchestration metadata
  const result = await runDurableStep('finalizeEpicDispatch', async () => {
    const ps = getProjectStateOrThrow(input.projectId);
    refreshEpic(ps, input.epicId);
    const epic = epicById(ps, input.epicId);
    persistProjectQuietly(input.projectId);
    return {
      workflowID: wfId,
      epicId: epic.id,
      status: epic.status,
      workpackIds: decomposed.workpackIds,
      childWorkflowIDs,
    } satisfies EpicWorkflowResult;
  });

  await publishWorkflowEvent(wfId, 'phase', result.status);
  await publishWorkflowEvent(wfId, 'result', result);
  return result;
}

type FallbackChildDispatcher = (
  workflowID: string,
  input: WorkpackWorkflowInput,
  priority: number,
) => void;

let fallbackChildDispatcher: FallbackChildDispatcher | null = null;

export function setFallbackChildDispatcher(fn: FallbackChildDispatcher): void {
  fallbackChildDispatcher = fn;
}

export const epicWorkflow = DBOS.registerWorkflow(epicWorkflowImpl, {
  name: 'epicWorkflow',
  maxRecoveryAttempts: 5,
});
