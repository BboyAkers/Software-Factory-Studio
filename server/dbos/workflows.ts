import { DBOS } from '@dbos-inc/dbos-sdk';
import {
  GATE_CATALOG,
  gateEntry,
  type AgentCycleResult,
  type GateId,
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

export interface WorkpackWorkflowResult {
  workflowID: string;
  workpackId: string;
  status: Workpack['status'];
  prNumber: number | null;
  commitSha: string | null;
  attemptsUsed: number;
  liveSynthesized: boolean;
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
        commitSha: wp.commitSha,
        attemptsUsed: wp.attempt,
        liveSynthesized: false,
      };
    }

    if (depState.waitingOn.length === 0) break;
    await publishWorkflowEvent(wfId, 'phase', `Waiting on dependencies (${depState.waitingOn.join(', ')})`);
    await durableSleepMs(1_500);
  }

  // Step 1: Planning & attaching contracts (Architect-Prime)
  const planInfo = await runDurableStep('admitAndPlanWorkpack', async () => {
    const ps = getProjectStateOrThrow(input.projectId);
    const wp = workpackById(ps, input.workpackId);
    if (isTerminal(wp.status)) {
      return { terminal: true, status: wp.status, attempt: wp.attempt, maxAttempts: wp.maxAttempts };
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
      wp.phaseName = 'Attaching and locking contracts';
      setAgentStatus(ps, 'architect-prime', 'working');
    }

    ensureFiles(ps, wp);
    refreshQueue(ps);
    persistProjectQuietly(input.projectId);
    return { terminal: false, status: wp.status, attempt: wp.attempt, maxAttempts: wp.maxAttempts };
  });

  if (planInfo.terminal) {
    const ps = getProjectStateOrThrow(input.projectId);
    const wp = workpackById(ps, input.workpackId);
    return {
      workflowID: wfId,
      workpackId: wp.id,
      status: wp.status,
      prNumber: wp.prNumber,
      commitSha: wp.commitSha,
      attemptsUsed: wp.attempt,
      liveSynthesized: false,
    };
  }

  let liveSynthesized = false;
  let lastGateFeedback = '';
  let attempt = planInfo.attempt;

  // Attempt loop (up to wp.maxAttempts = 3)
  while (attempt <= planInfo.maxAttempts) {
    const gate = await awaitUnpausedAndCheckCancel(input.projectId, input.workpackId, wfId);
    if (gate === 'cancelled') {
      throw new WorkflowCancelledError(wfId);
    }

    await publishWorkflowEvent(wfId, 'phase', `Synthesizing (attempt ${attempt}/${planInfo.maxAttempts})`);
    updateWorkflowRun(db, wfId, { agentId: 'codecraft', phase: `Synthesizing (attempt ${attempt})` });

    // Step 2: Start Stage 3 Synthesis Run
    const runInfo = await runDurableStep(`startSynthesisAttempt:${attempt}`, async () => {
      const ps = getProjectStateOrThrow(input.projectId);
      const wp = workpackById(ps, input.workpackId);
      setAgentStatus(ps, 'architect-prime', 'idle');

      if (wp.status === 'planning' || wp.status === 'verification' || wp.status === 'awaiting-review') {
        transition(ps, wp, 'in-progress', { actor: 'orchestrator' });
      }
      wp.phaseName = `Synthesizing (DBOS attempt ${attempt}/${wp.maxAttempts})`;
      wp.gateSummary = null;
      setAgentStatus(ps, 'codecraft', 'working');

      const existingRun = wp.activeRunId
        ? ps.runs.find((r) => r.id === wp.activeRunId && !r.endedAt && r.stage === 3)
        : undefined;
      const run = existingRun ?? startRun(ps, wp, 3);
      ensureFiles(ps, wp);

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

    // Step 3: CodeCraft Synthesis (uses live LLM when configured, else deterministic codegen)
    const synthResult = await runDurableStep(
      `executeCodecraftSynthesis:${attempt}`,
      async () => {
        const ps = getProjectStateOrThrow(input.projectId);
        const wp = workpackById(ps, input.workpackId);
        const run = ps.runs.find((r) => r.id === runInfo.runId);
        if (!run) throw new Error(`Run ${runInfo.runId} missing for ${wp.id}`);

        const rng = rngOf(ps.store);
        const codecraft = ps.agents.find((a) => a.id === 'codecraft');
        const activeVersion = codecraft ? activeVersionOf(codecraft) : null;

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
          return { budgetPaused: true, liveUsed: false, tokens: 0, commitSha: wp.commitSha };
        }

        const gateway = getProviderGatewayView(db, ps.project.id);
        const activeProvider = gateway.activeProvider;
        const customProvider = getCustomProvider(db, ps.project.id, activeProvider);
        const apiKey = getProviderSecret(db, ps.project.id, activeProvider);
        const canCallLive = Boolean(apiKey) || Boolean(customProvider && !customProvider.requiresApiKey);
        const lineup = gateway.modelsByProvider[activeProvider] ?? [];
        const boundOption =
          lineup.find((m) => m.id === gateway.agentModels['codecraft']) ??
          lineup.find((m) => m.tier === defaultModelForAgent('codecraft', activeProvider, lineup).tier) ??
          lineup[0];

        let liveUsed = false;
        let tokensUsed = 24_000;

        if (canCallLive && boundOption && activeVersion) {
          const attachedContracts = ps.contracts.filter((c) => (ps.attached.get(wp.id) ?? []).includes(c.id));
          const synthesisPrompt = [
            `Workpack: ${wp.id} — "${wp.title}"`,
            `Description: ${wp.description || 'Implement workpack requirements.'}`,
            `Branch: ${wp.branch}`,
            `Target files: ${wp.targetFiles.join(', ') || '(unspecified)'}`,
            wp.humanLockedFiles.length > 0 ? `Human-locked files (DO NOT MODIFY): ${wp.humanLockedFiles.join(', ')}` : '',
            wp.invariants.length > 0 ? `Invariants / review requests:\n- ${wp.invariants.join('\n- ')}` : '',
            steeringContext.length > 0 ? `Human steering hints:\n- ${steeringContext.join('\n- ')}` : '',
            attachedContracts.length > 0 ? `Locked contracts: ${attachedContracts.map((c) => `${c.id} (${c.path})`).join(', ')}` : '',
            lastGateFeedback ? `Previous gate failures to fix: ${lastGateFeedback}` : '',
            '',
            'Provide a concise implementation plan and summary of edits for these target files (under 140 words).',
          ]
            .filter(Boolean)
            .join('\n');

          const liveRes = await invokeLiveModel({
            provider: activeProvider,
            apiKey,
            apiFormat: customProvider?.apiFormat,
            baseUrl: customProvider?.baseUrl,
            model: boundOption.pinnedModel,
            systemPrompt: activeVersion.config.systemPrompt,
            userPrompt: synthesisPrompt,
            temperature: activeVersion.config.model.temperature,
            maxOutputTokens: 512,
          });

          liveUsed = true;
          tokensUsed = Math.max(liveRes.totalTokens, 1);
          emitLog(
            ps,
            run.id,
            'agent',
            `[CODECRAFT · ${liveRes.model}]`,
            liveRes.text,
          );
          recordAudit(ps, input.actor, 'workpack.dbos_live_synthesis', {
            workpackId: wp.id,
            workflowID: wfId,
            provider: activeProvider,
            model: liveRes.model,
            tokens: liveRes.totalTokens,
            latencyMs: liveRes.latencyMs,
          });
        } else {
          for (const line of logLinesFor(wp, runInfo.steps[0] ?? 'Synthesizing', rng, null)) {
            emitLog(ps, run.id, line.level, line.tag, line.message);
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
        if (codecraftAutonomy(ps) !== 'propose-only') {
          assignPr(ps, wp);
        }

        run.turn += 1;
        run.tokens += tokensUsed;
        run.costUsdMicros += tokensUsed * MICROS_PER_TOKEN;
        wp.tokensConsumed += tokensUsed;
        if (codecraft) codecraft.tokens24h += tokensUsed;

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

        return { budgetPaused: false, liveUsed, tokens: tokensUsed, commitSha: sha };
      },
      { retriesAllowed: true, maxAttempts: 2, intervalSeconds: 1, backoffRate: 2 },
    );

    if (synthResult.budgetPaused) {
      // Loop back to awaitUnpausedAndCheckCancel until budget cap is raised
      continue;
    }
    if (synthResult.liveUsed) liveSynthesized = true;

    // Step 4: Verification Gates (GateKeeper + SecOps-Vanguard)
    await publishWorkflowEvent(wfId, 'phase', `Running verification gates (attempt ${attempt})`);
    updateWorkflowRun(db, wfId, { agentId: 'gatekeeper', phase: `Verification (attempt ${attempt})` });

    const gateOutcome = await runDurableStep(`runVerificationGates:${attempt}`, async () => {
      const ps = getProjectStateOrThrow(input.projectId);
      const wp = workpackById(ps, input.workpackId);

      transition(ps, wp, 'verification', { actor: 'orchestrator' });
      wp.phaseName = 'Running gates';
      setAgentStatus(ps, 'gatekeeper', 'working');
      setAgentStatus(ps, 'secops-vanguard', 'working');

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

      const blockingFailures: GateId[] = results
        .filter((r) => r.status === 'failed' && r.severity === 'block')
        .map((r) => r.gate);
      const secopsVeto = blockingFailures.includes('security.sast_sbom') && rngOf(ps.store).chance(0.2);

      endRun(ps, gateRun, blockingFailures.length > 0 ? 'failed' : 'succeeded');
      setAgentStatus(ps, 'gatekeeper', 'idle');
      setAgentStatus(ps, 'secops-vanguard', 'idle');
      persistProjectQuietly(input.projectId);

      return {
        blockingPassed: blockingFailures.length === 0,
        blockingFailures,
        secopsVeto,
        failureTitles: blockingFailures.map((g) => gateEntry(g).title).join(', '),
      };
    });

    if (gateOutcome.blockingPassed) {
      break;
    }

    if (gateOutcome.secopsVeto || attempt >= planInfo.maxAttempts) {
      const reason = gateOutcome.secopsVeto
        ? `SecOps-Vanguard veto: ${gateOutcome.failureTitles}.`
        : `Blocking gates failed after ${planInfo.maxAttempts} attempts: ${gateOutcome.failureTitles}.`;

      const failedSummary = await runDurableStep('markWorkpackFailed', async () => {
        const ps = getProjectStateOrThrow(input.projectId);
        const wp = workpackById(ps, input.workpackId);
        if (gateOutcome.secopsVeto) ps.vetoed.add(wp.id);
        transition(ps, wp, 'failed', { actor: 'orchestrator', failureReason: reason });
        wp.phaseName = null;
        persistProjectQuietly(input.projectId);
        return {
          workflowID: wfId,
          workpackId: wp.id,
          status: wp.status,
          prNumber: wp.prNumber,
          commitSha: wp.commitSha,
          attemptsUsed: attempt,
          liveSynthesized,
        } satisfies WorkpackWorkflowResult;
      });

      await publishWorkflowEvent(wfId, 'phase', 'Failed');
      await publishWorkflowEvent(wfId, 'result', failedSummary);
      return failedSummary;
    }

    // Prepare retry
    lastGateFeedback = gateOutcome.failureTitles;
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

  // Step 5: Finalize (auto-merge or awaiting-review per §5.1 rule 18)
  await publishWorkflowEvent(wfId, 'phase', 'Finalizing workpack');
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
        wp.phaseName = 'Awaiting human review';
      }
    }

    persistProjectQuietly(input.projectId);
    return {
      workflowID: wfId,
      workpackId: wp.id,
      status: wp.status,
      prNumber: wp.prNumber,
      commitSha: wp.commitSha,
      attemptsUsed: attempt,
      liveSynthesized,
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
