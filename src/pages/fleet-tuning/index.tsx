import { useMemo, useState } from 'react';
import { usePageTitle } from '../../app/usePageTitle';
import { AppLink } from '../../app/nav';
import { toast } from '../../app/toast';
import { Page, PageHeader } from '../../components/layout/Page';
import { Badge, Button, Card, ErrorState, Icon, IconButton, Skeleton, StatusDot } from '../../components/ui';
import { write } from '../../api/endpoints';
import { isQueued, useApiMutation } from '../../api/mutations';
import {
  useAgents,
  useDbosHealth,
  useIntegrations,
  useProjectId,
  useProviderGatewayQuery,
  useWorkflows,
} from '../../api/queries';
import { useCan } from '../../app/session';
import { useNow } from '../../app/useNow';
import { connectionStore, deriveConnection } from '../../api/state';
import type { Agent, AgentConfig, AgentCycleResult, ProviderGatewayView } from '../../contracts';
import { keys } from '../../domain/queryKeys';
import {
  commitSavedModelsForProject,
  defaultModelForAgent,
  getModelsForProvider,
  getProviderMeta,
  resolveActiveProvider,
  selectAgentModelForProject,
  useProviderGateway,
  type ModelProviderId,
} from '../../domain/providerModels';
import { relativeTime } from '../../domain/format';
import {
  WORKFLOW_STATUS_TONE,
  WorkflowInspectorDrawer,
} from '../mission-control/components/WorkflowInspectorDrawer';
import { AgentHierarchyTree } from './components/AgentHierarchyTree';
import { AgentTuningDrawer } from './components/AgentTuningDrawer';
import { useRunAgentMutation } from './mutations/useRunAgentMutation';
import { useSaveAgentConfigMutation } from './mutations/useSaveAgentConfigMutation';

const LOADING_FLEET_SKELETON = (
  <div className="space-y-6">
    <div className="flex justify-center">
      <Card className="w-full max-w-md p-5">
        <div className="flex flex-col items-center space-y-3">
          <Skeleton className="size-11 rounded-full" />
          <Skeleton className="h-5 w-44" />
          <Skeleton className="h-4 w-60" />
          <Skeleton className="h-10 w-full rounded-md" />
          <Skeleton className="h-8 w-full rounded-md" />
        </div>
      </Card>
    </div>
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
      {Array.from({ length: 5 }, (_, i) => (
        <Card key={i} className="p-4 space-y-3">
          <div className="flex items-center gap-3">
            <Skeleton className="size-9 rounded-full" />
            <div className="space-y-1.5 flex-1">
              <Skeleton className="h-4 w-28" />
              <Skeleton className="h-3 w-36" />
            </div>
          </div>
          <Skeleton className="h-10 w-full rounded-md" />
          <Skeleton className="h-8 w-full rounded-md" />
        </Card>
      ))}
    </div>
  </div>
);

interface LiveRunResultState {
  agentName: string;
  result: AgentCycleResult;
}

export default function FleetTuningPage() {
  usePageTitle('Fleet & Tuning');

  const projectId = useProjectId();
  const { data: agents, isLoading, error, refetch } = useAgents();
  const { data: integrations } = useIntegrations();
  const { data: serverGateway } = useProviderGatewayQuery();
  const { data: dbosHealth } = useDbosHealth();
  const { data: recentWorkflows } = useWorkflows({ limit: 8 });
  const localGatewayState = useProviderGateway();

  const canTune = useCan('agent.tune');
  const canRun = useCan('agent.run');

  const now = useNow();
  const isOffline = deriveConnection(connectionStore.get(), now) === 'offline';

  const runMutation = useRunAgentMutation();
  const saveMutation = useSaveAgentConfigMutation();
  const updateGatewayMutation = useApiMutation<
    { activeProvider?: ModelProviderId; agentModels?: Record<string, string> },
    ProviderGatewayView
  >({
    call: (body) => write.providerGateway.update(body),
    invalidate: (p) => [keys.providerGateway(p), keys.agents(p), keys.fleetStats(p)],
    errorToast: false,
  });

  const [runningAgentId, setRunningAgentId] = useState<string | null>(null);
  const [tuningAgent, setTuningAgent] = useState<Agent | null>(null);
  const [inspectWorkflowID, setInspectWorkflowID] = useState<string | null>(null);
  const [isSavingPreferences, setIsSavingPreferences] = useState(false);
  const [lastLiveRun, setLastLiveRun] = useState<LiveRunResultState | null>(null);

  // Dynamically resolve active provider from server gateway (or fallback store in mock mode)
  const activeProvider = useMemo(
    () =>
      serverGateway?.activeProvider ??
      resolveActiveProvider(
        projectId,
        integrations,
        agents,
        localGatewayState,
        serverGateway?.customProviders,
      ),
    [
      serverGateway?.activeProvider,
      serverGateway?.customProviders,
      projectId,
      integrations,
      agents,
      localGatewayState,
    ],
  );

  const liveConnected = serverGateway?.liveConnected ?? false;

  const availableModels = useMemo(
    () => getModelsForProvider(activeProvider, serverGateway?.modelsByProvider),
    [serverGateway?.modelsByProvider, activeProvider],
  );

  const providerMeta = getProviderMeta(activeProvider, serverGateway?.customProviders);

  // Saved baseline model option ID per agent (server gateway first, then local fallback)
  const savedPreferences = useMemo(() => {
    const map: Record<string, string> = {};
    if (!agents) return map;
    const serverMap = serverGateway?.agentModels ?? {};
    const localSaved = localGatewayState.savedModelByProject[projectId] ?? {};
    for (const a of agents) {
      const serverChoice = serverMap[a.id];
      const localChoice = localSaved[a.id];
      if (serverChoice && availableModels.some((m) => m.id === serverChoice)) {
        map[a.id] = serverChoice;
      } else if (localChoice && availableModels.some((m) => m.id === localChoice)) {
        map[a.id] = localChoice;
      } else {
        const tier = defaultModelForAgent(a.id, activeProvider, availableModels).tier;
        const match = availableModels.find((m) => m.tier === tier) ?? availableModels[0]!;
        map[a.id] = match.id;
      }
    }
    return map;
  }, [agents, serverGateway?.agentModels, localGatewayState.savedModelByProject, projectId, availableModels, activeProvider]);

  // Current selected model option ID per agent (local unsaved edits override saved baseline)
  const modelPreferences = useMemo(() => {
    const map: Record<string, string> = {};
    if (!agents) return map;
    const localSelected = localGatewayState.selectedModelByProject[projectId] ?? {};
    for (const a of agents) {
      const candidate = localSelected[a.id];
      if (candidate && availableModels.some((m) => m.id === candidate)) {
        map[a.id] = candidate;
      } else {
        map[a.id] = savedPreferences[a.id] ?? availableModels[0]!.id;
      }
    }
    return map;
  }, [agents, localGatewayState.selectedModelByProject, projectId, availableModels, savedPreferences]);

  const leadAgent = useMemo(() => {
    if (!agents || agents.length === 0) return undefined;
    return agents.find((a) => a.id === 'architect-prime') ?? agents[0];
  }, [agents]);

  const specialists = useMemo(() => {
    if (!agents || agents.length === 0) return [];
    return agents.filter((a) => a.id !== leadAgent?.id);
  }, [agents, leadAgent]);

  // Compute if any agent's selected model differs from its saved baseline
  const unsavedCount = useMemo(() => {
    if (!agents) return 0;
    let count = 0;
    for (const a of agents) {
      if (modelPreferences[a.id] !== savedPreferences[a.id]) {
        count++;
      }
    }
    return count;
  }, [agents, modelPreferences, savedPreferences]);

  const handleSelectModel = (agentId: string, modelId: string) => {
    selectAgentModelForProject(projectId, agentId, modelId);
  };

  const handleSavePreferences = async () => {
    if (!agents || !canTune.allowed || isOffline || unsavedCount === 0) return;
    setIsSavingPreferences(true);
    try {
      const committed: Record<string, string> = {};
      let mutatedBackend = false;

      for (const a of agents) {
        const chosenId = modelPreferences[a.id];
        if (!chosenId) continue;
        committed[a.id] = chosenId;

        if (chosenId !== savedPreferences[a.id]) {
          const modelOption =
            availableModels.find((m) => m.id === chosenId) ?? availableModels[0]!;
          if (modelOption.catalogModelId !== a.config.model.primary) {
            const fallbacks = a.config.model.fallbacks.filter(
              (f) => f !== modelOption.catalogModelId,
            );
            const updatedConfig: AgentConfig = {
              ...a.config,
              model: {
                ...a.config.model,
                primary: modelOption.catalogModelId,
                fallbacks,
              },
            };
            await saveMutation.mutateAsync({
              agentId: a.id,
              config: updatedConfig,
              note: `Updated primary model routing to ${modelOption.displayName} (${modelOption.pinnedModel})`,
              agentName: a.name,
            });
            mutatedBackend = true;
          }
        }
      }

      await updateGatewayMutation.mutateAsync({
        activeProvider,
        agentModels: committed,
      });

      commitSavedModelsForProject(projectId, committed);
      if (!mutatedBackend) {
        toast.success(`Saved ${providerMeta.name} model bindings for the agent fleet.`);
      }
    } finally {
      setIsSavingPreferences(false);
    }
  };

  const handleRunAgent = async (agentId: string) => {
    if (!canRun.allowed || isOffline) return;
    const targetAgent = agents?.find((a) => a.id === agentId);
    const selectedOptionId = modelPreferences[agentId];
    const selectedOption =
      availableModels.find((m) => m.id === selectedOptionId) ?? availableModels[0];

    setRunningAgentId(agentId);
    try {
      const res = await runMutation.mutateAsync({
        agentId,
        model: selectedOption?.pinnedModel,
      });
      if (!isQueued(res) && res.live && res.output) {
        setLastLiveRun({
          agentName: targetAgent?.name ?? agentId,
          result: res,
        });
      }
    } finally {
      setRunningAgentId(null);
    }
  };

  const handleSaveAgentConfig = async (
    agentId: string,
    updatedConfig: AgentConfig,
    note?: string,
    selectedModelOptionId?: string,
  ) => {
    const targetAgent = agents?.find((a) => a.id === agentId);
    const currentConfig = targetAgent?.config;
    const configChanged =
      !currentConfig ||
      JSON.stringify(currentConfig) !== JSON.stringify(updatedConfig);

    if (configChanged) {
      await saveMutation.mutateAsync({
        agentId,
        config: updatedConfig,
        note,
        agentName: targetAgent?.name,
      });
    } else {
      toast.success(`Updated ${targetAgent?.name ?? agentId} model configuration.`);
    }

    const optionId = selectedModelOptionId ?? updatedConfig.model.primary;
    await updateGatewayMutation.mutateAsync({
      activeProvider,
      agentModels: { ...modelPreferences, [agentId]: optionId },
    });
    commitSavedModelsForProject(projectId, { [agentId]: optionId });
  };

  const saveDisabledReason = !canTune.allowed
    ? (canTune.reason ?? 'Requires Maintainer role')
    : isOffline
      ? 'Needs a connection'
      : undefined;

  return (
    <Page scroll="page">
      {/* Standard Application PageHeader */}
      <PageHeader
        title="Fleet & Tuning"
        description="Autonomous specialist hierarchy, model inference routing, and prompt boundary governance."
        meta={
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="purple" icon="hub">
              {agents?.length ?? 6} Specialists
            </Badge>
            <Badge tone={liveConnected ? 'success' : 'warning'} icon="key">
              {liveConnected
                ? `Live · ${providerMeta.name}`
                : `No Live Key · ${providerMeta.name}`}
            </Badge>
            <Badge
              tone={dbosHealth?.mode === 'dbos-postgres' ? 'success' : 'neutral'}
              icon="account_tree"
            >
              {dbosHealth?.mode === 'dbos-postgres' ? 'DBOS · Postgres' : 'DBOS · Fallback'}
            </Badge>
            {unsavedCount > 0 ? (
              <Badge tone="warning" icon="pending">
                {unsavedCount} Unsaved {unsavedCount === 1 ? 'Change' : 'Changes'}
              </Badge>
            ) : (
              <Badge tone="success" icon="check_circle">
                Inference Synced
              </Badge>
            )}
          </div>
        }
        actions={
          <Button
            variant={unsavedCount > 0 ? 'primary' : 'secondary'}
            size="sm"
            icon={unsavedCount > 0 ? 'save' : 'check'}
            onClick={() => void handleSavePreferences()}
            loading={isSavingPreferences}
            disabled={unsavedCount === 0 || !canTune.allowed || isOffline || isSavingPreferences}
            disabledReason={saveDisabledReason}
          >
            Save preferences
          </Button>
        }
      />

      {/* Hierarchy Section Subtitle */}
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3 border-b border-fluent-border pb-3">
        <div className="font-mono text-[12px] font-medium tracking-[0.14em] uppercase flex items-center gap-1.5">
          <span className="text-on-surface-muted">// </span>
          <span className="text-fluent-success">AGENT MODELS</span>
          <span className="text-on-surface-muted">·</span>
          <span className="text-fluent-blue-light">{providerMeta.name} GATEWAY</span>
        </div>

        <div className="flex items-center gap-3 text-[12px] text-on-surface-muted">
          <div className="flex items-center gap-1.5">
            <StatusDot tone={liveConnected ? 'success' : 'warning'} />
            <span>
              {liveConnected
                ? `Connected to live ${providerMeta.name} API (${availableModels.map((m) => m.shortLabel).join(', ')})`
                : `No live API key saved — add a key in Settings to connect agents`}
            </span>
          </div>
          <AppLink
            to="settings"
            className="text-brand hover:underline font-medium"
          >
            {liveConnected ? 'Manage API keys' : 'Add API key in Settings'}
          </AppLink>
        </div>
      </div>

      {/* Live LLM Response Banner (shown after clicking Run live on any agent) */}
      {lastLiveRun && (
        <Card className="mb-5 border-fluent-success/30 bg-surface-card p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2 flex-wrap">
              <Icon name="bolt" size={18} className="text-fluent-success" />
              <span className="text-[13px] font-semibold text-white">
                {lastLiveRun.agentName} — Live Response
              </span>
              {lastLiveRun.result.model && (
                <Badge tone="success" mono>
                  {lastLiveRun.result.model}
                </Badge>
              )}
              {lastLiveRun.result.latencyMs !== undefined && (
                <Badge tone="neutral" mono>
                  {lastLiveRun.result.latencyMs} ms
                </Badge>
              )}
              {lastLiveRun.result.tokensUsed !== undefined && (
                <Badge tone="neutral" mono>
                  {lastLiveRun.result.tokensUsed} tokens
                </Badge>
              )}
              {lastLiveRun.result.workflowID && (
                <button
                  type="button"
                  onClick={() => setInspectWorkflowID(lastLiveRun.result.workflowID!)}
                  className="font-mono text-[11px] text-brand hover:underline"
                >
                  DBOS: {lastLiveRun.result.workflowID}
                </button>
              )}
            </div>
            <IconButton
              icon="close"
              label="Dismiss live output"
              onClick={() => setLastLiveRun(null)}
            />
          </div>
          <div className="mt-3 rounded-lg border border-fluent-border bg-black/30 p-3 font-mono text-[12px] leading-relaxed text-on-surface whitespace-pre-wrap">
            {lastLiveRun.result.output}
          </div>
        </Card>
      )}

      {/* Main Hierarchy Tree View */}
      {isLoading ? (
        LOADING_FLEET_SKELETON
      ) : error ? (
        <Card className="p-6">
          <ErrorState
            error={error}
            title="Could not load agent fleet"
            onRetry={() => void refetch()}
          />
        </Card>
      ) : (
        <AgentHierarchyTree
          leadAgent={leadAgent}
          specialists={specialists}
          activeProvider={activeProvider}
          providerName={providerMeta.name}
          availableModels={availableModels}
          modelPreferences={modelPreferences}
          onSelectModel={handleSelectModel}
          onRunAgent={(id) => void handleRunAgent(id)}
          onEditPrompt={(a) => setTuningAgent(a)}
          runningAgentId={runningAgentId}
          liveConnected={liveConnected}
          canRunAllowed={canRun.allowed}
          canTuneAllowed={canTune.allowed}
          isOffline={isOffline}
        />
      )}

      {/* Recent DBOS Durable Workflows */}
      {recentWorkflows && recentWorkflows.length > 0 && (
        <section className="mt-8 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-fluent-border pb-2.5">
            <div className="font-mono text-[12px] font-medium uppercase tracking-[0.14em] flex items-center gap-1.5">
              <span className="text-on-surface-muted">// </span>
              <span className="text-fluent-blue-light">RECENT DBOS AGENT WORKFLOWS</span>
            </div>
            <AppLink to="mission" className="text-[12px] font-medium text-brand hover:underline">
              Open Mission Control
            </AppLink>
          </div>
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2 lg:grid-cols-4">
            {recentWorkflows.slice(0, 4).map((wf) => (
              <button
                key={wf.workflowID}
                type="button"
                onClick={() => setInspectWorkflowID(wf.workflowID)}
                className="focus-ring flex flex-col justify-between rounded-lg border border-fluent-border bg-surface-card p-3.5 text-left transition-colors hover:border-fluent-border-hover"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-[12px] font-semibold text-brand">
                    {wf.workpackId ?? wf.epicId ?? wf.agentId ?? wf.workflowID}
                  </span>
                  <Badge tone={WORKFLOW_STATUS_TONE[wf.status] ?? 'neutral'} mono className="h-4 px-1.5 text-[10px]">
                    {wf.status}
                  </Badge>
                </div>
                <div className="mt-1.5 truncate text-[12px] text-on-surface-variant">
                  {wf.phase ?? wf.workflowName}
                </div>
                <div className="mt-2 flex items-center justify-between font-mono text-[11px] text-on-surface-muted">
                  <span>{wf.queueName ?? 'direct'} · {wf.stepsCount} steps</span>
                  <span>{relativeTime(wf.createdAt, now)}</span>
                </div>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* System Prompt & Tuning Drawer */}
      <AgentTuningDrawer
        agent={tuningAgent}
        open={Boolean(tuningAgent)}
        activeProvider={activeProvider}
        providerName={providerMeta.name}
        availableModels={availableModels}
        selectedModelOptionId={tuningAgent ? modelPreferences[tuningAgent.id] : undefined}
        onClose={() => setTuningAgent(null)}
        onSaveConfig={handleSaveAgentConfig}
        isSaving={saveMutation.isPending}
        canTuneAllowed={canTune.allowed}
        isOffline={isOffline}
      />

      {/* DBOS Workflow Step Inspector Drawer */}
      <WorkflowInspectorDrawer
        workflowID={inspectWorkflowID}
        open={Boolean(inspectWorkflowID)}
        onClose={() => setInspectWorkflowID(null)}
        onSelectWorkflow={(id) => setInspectWorkflowID(id)}
      />
    </Page>
  );
}
