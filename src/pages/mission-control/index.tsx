import { useMemo } from 'react';
import {
  useCancelWorkflow,
  useResumeWorkflow,
} from '../../api/mutations';
import { useDbosHealth, useWorkflows } from '../../api/queries';
import { useGo, useSearchState } from '../../app/nav';
import { useCan } from '../../app/session';
import { useNow } from '../../app/useNow';
import { usePageTitle } from '../../app/usePageTitle';
import { Page, PageHeader } from '../../components/layout/Page';
import {
  Badge,
  Banner,
  Button,
  Card,
  EmptyState,
  ErrorState,
  SegmentedControl,
  Skeleton,
  StatusDot,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
  cx,
} from '../../components/ui';
import { relativeTime } from '../../domain/format';
import {
  WORKFLOW_KIND_LABEL,
  WORKFLOW_STATUS_TONE,
  WorkflowInspectorDrawer,
} from './components/WorkflowInspectorDrawer';
import { SearchSchema } from './routes';

const KIND_OPTIONS = [
  { value: 'all' as const, label: 'All' },
  { value: 'workpack' as const, label: 'Workpack' },
  { value: 'epic' as const, label: 'Epic' },
  { value: 'agent-run' as const, label: 'Agent Run' },
];

const STATUS_OPTIONS = [
  { value: 'all' as const, label: 'All statuses' },
  { value: 'active' as const, label: 'Active' },
  { value: 'SUCCESS' as const, label: 'Succeeded' },
  { value: 'ERROR' as const, label: 'Errors' },
  { value: 'CANCELLED' as const, label: 'Cancelled' },
];

export default function MissionControlPage() {
  usePageTitle('Mission Control');

  const go = useGo();
  const now = useNow();
  const [search, setSearch] = useSearchState(SearchSchema);

  const canCancel = useCan('workpack.cancel');
  const canPause = useCan('workpack.pause');

  const healthQuery = useDbosHealth();
  const workflowsQuery = useWorkflows({
    kind: search.kind !== 'all' ? search.kind : undefined,
    status: search.status !== 'all' ? search.status : undefined,
    epicId: search.epic || undefined,
    queueName: search.queue || undefined,
    limit: 100,
  });

  const cancelMutation = useCancelWorkflow();
  const resumeMutation = useResumeWorkflow();

  const health = healthQuery.data;
  const workflows = useMemo(() => workflowsQuery.data ?? [], [workflowsQuery.data]);
  const isPostgres = health?.mode === 'dbos-postgres';

  return (
    <Page scroll="page">
      <PageHeader
        title="Mission Control"
        description="DBOS durable agent workflows, per-specialist queues, checkpointed step history, and recovery controls."
        meta={
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              tone={isPostgres ? 'success' : 'warning'}
              icon={isPostgres ? 'database' : 'storage'}
            >
              {isPostgres ? 'DBOS · PostgreSQL' : 'DBOS · SQLite Fallback'}
            </Badge>
            {health && (
              <Badge tone="neutral" mono>
                v{health.appVersion}
              </Badge>
            )}
          </div>
        }
        actions={
          <Button
            variant="secondary"
            size="sm"
            icon="refresh"
            onClick={() => {
              void healthQuery.refetch();
              void workflowsQuery.refetch();
            }}
          >
            Refresh
          </Button>
        }
      />

      <div className="space-y-6">
        {/* PostgreSQL Setup Hint when running in fallback mode */}
        {health && !isPostgres && health.fallbackReason && (
          <Banner tone="info" icon="info" title="DBOS SQLite fallback active">
            {health.fallbackReason}
          </Banner>
        )}

        {/* Engine Status KPIs */}
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Card className="p-4">
            <div className="flex items-center justify-between text-[12px] text-on-surface-variant">
              <span>Running</span>
              <StatusDot tone="info" pulse={(health?.counts.pending ?? 0) > 0} />
            </div>
            <div className="mt-1.5 font-mono text-2xl font-semibold text-white">
              {health?.counts.pending ?? 0}
            </div>
          </Card>
          <Card className="p-4">
            <div className="flex items-center justify-between text-[12px] text-on-surface-variant">
              <span>Enqueued</span>
              <StatusDot tone="warning" />
            </div>
            <div className="mt-1.5 font-mono text-2xl font-semibold text-white">
              {health?.counts.enqueued ?? 0}
            </div>
          </Card>
          <Card className="p-4">
            <div className="flex items-center justify-between text-[12px] text-on-surface-variant">
              <span>Succeeded</span>
              <StatusDot tone="success" />
            </div>
            <div className="mt-1.5 font-mono text-2xl font-semibold text-fluent-success">
              {health?.counts.success ?? 0}
            </div>
          </Card>
          <Card className="p-4">
            <div className="flex items-center justify-between text-[12px] text-on-surface-variant">
              <span>Errors / Cancelled</span>
              <StatusDot tone={(health?.counts.error ?? 0) > 0 ? 'danger' : 'neutral'} />
            </div>
            <div className="mt-1.5 font-mono text-2xl font-semibold text-white">
              {(health?.counts.error ?? 0) + (health?.counts.cancelled ?? 0)}
            </div>
          </Card>
        </div>

        {/* DBOS Specialist Queues */}
        <section className="space-y-2.5">
          <div className="flex items-center justify-between">
            <h2 className="font-mono text-[12px] font-medium uppercase tracking-[0.14em] text-on-surface-variant">
              <span className="text-on-surface-muted">// </span>
              <span className="text-fluent-success">DBOS SPECIALIST QUEUES</span>
            </h2>
            {search.queue && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setSearch({ queue: '' })}
              >
                Clear queue filter ({search.queue})
              </Button>
            )}
          </div>

          {healthQuery.isLoading ? (
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
              {Array.from({ length: 7 }, (_, i) => (
                <Card key={i} className="p-3 space-y-2">
                  <Skeleton className="h-4 w-24" />
                  <Skeleton className="h-3 w-16" />
                </Card>
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2.5 md:grid-cols-4 xl:grid-cols-7">
              {(health?.queues ?? []).map((queue) => {
                const selected = search.queue === queue.name;
                return (
                  <button
                    key={queue.name}
                    type="button"
                    onClick={() =>
                      setSearch({ queue: selected ? '' : queue.name })
                    }
                    className={cx(
                      'focus-ring flex flex-col justify-between rounded-lg border p-3 text-left transition-colors',
                      selected
                        ? 'border-brand bg-brand/10'
                        : 'border-fluent-border bg-surface-card hover:border-fluent-border-hover',
                    )}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate font-mono text-[12px] font-semibold text-white">
                        {queue.name}
                      </span>
                      <StatusDot
                        tone={queue.activeCount > 0 ? 'info' : 'success'}
                        pulse={queue.activeCount > 0}
                      />
                    </div>
                    <div className="mt-1 text-[11px] text-on-surface-muted truncate">
                      {queue.agentId ?? 'Workpack admission'}
                    </div>
                    <div className="mt-2 flex items-center justify-between font-mono text-[11px] text-on-surface-variant">
                      <span>
                        {queue.activeCount}/{queue.globalConcurrency ?? '∞'} active
                      </span>
                      {queue.enqueuedCount > 0 && (
                        <span className="text-fluent-warning">+{queue.enqueuedCount}q</span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Workflows Table */}
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-mono text-[12px] font-medium uppercase tracking-[0.14em] text-on-surface-variant">
              <span className="text-on-surface-muted">// </span>
              <span className="text-fluent-blue-light">DURABLE WORKFLOWS</span>
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl
                label="Filter by workflow kind"
                size="sm"
                value={search.kind}
                onChange={(kind) => setSearch({ kind })}
                options={KIND_OPTIONS}
              />
              <SegmentedControl
                label="Filter by workflow status"
                size="sm"
                value={search.status}
                onChange={(status) => setSearch({ status })}
                options={STATUS_OPTIONS}
              />
            </div>
          </div>

          {workflowsQuery.isLoading ? (
            <Card className="p-6 space-y-3">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
            </Card>
          ) : workflowsQuery.error ? (
            <Card className="p-6">
              <ErrorState
                error={workflowsQuery.error}
                title="Could not load DBOS workflows"
                onRetry={() => void workflowsQuery.refetch()}
              />
            </Card>
          ) : workflows.length === 0 ? (
            <Card className="p-10">
              <EmptyState
                icon="account_tree"
                title="No workflows match these filters"
                description="Run an agent from Fleet & Tuning or start a workpack from the Task Matrix to see durable DBOS executions here."
                action={
                  <Button
                    variant="primary"
                    icon="view_kanban"
                    onClick={() => void go('matrix')}
                  >
                    Open Task Matrix
                  </Button>
                }
              />
            </Card>
          ) : (
            <Card className="overflow-hidden">
              <div className="overflow-x-auto">
                <Table label="DBOS durable workflows">
                  <THead>
                    <Tr>
                      <Th>Workflow</Th>
                      <Th>Kind</Th>
                      <Th>Target / Agent</Th>
                      <Th>Queue</Th>
                      <Th>Status</Th>
                      <Th>Steps</Th>
                      <Th>Started</Th>
                      <Th className="text-right">Actions</Th>
                    </Tr>
                  </THead>
                  <TBody>
                    {workflows.map((wf) => {
                      const active = ['PENDING', 'ENQUEUED', 'DELAYED', 'SUSPENDED'].includes(
                        wf.status,
                      );
                      const resumable = [
                        'CANCELLED',
                        'ERROR',
                        'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
                        'SUSPENDED',
                      ].includes(wf.status);

                      return (
                        <Tr
                          key={wf.workflowID}
                          className="cursor-pointer hover:bg-white/[0.03]"
                          onClick={() => setSearch({ wf: wf.workflowID })}
                        >
                          <Td>
                            <div className="font-mono text-[12px] font-semibold text-brand">
                              {wf.workflowID}
                            </div>
                            {wf.phase && (
                              <div className="text-[11px] text-on-surface-muted truncate max-w-[240px]">
                                {wf.phase}
                              </div>
                            )}
                          </Td>
                          <Td>
                            <Badge tone="neutral">
                              {WORKFLOW_KIND_LABEL[wf.kind] ?? wf.kind}
                            </Badge>
                          </Td>
                          <Td>
                            <div className="flex items-center gap-1.5 font-mono text-[12px]">
                              {wf.workpackId && (
                                <span className="text-white">{wf.workpackId}</span>
                              )}
                              {wf.epicId && !wf.workpackId && (
                                <span className="text-fluent-purple-text">{wf.epicId}</span>
                              )}
                              {wf.agentId && (
                                <span className="text-on-surface-variant">
                                  {wf.workpackId ? `· ${wf.agentId}` : wf.agentId}
                                </span>
                              )}
                            </div>
                          </Td>
                          <Td>
                            <span className="font-mono text-[12px] text-on-surface-variant">
                              {wf.queueName ?? 'direct'}
                            </span>
                          </Td>
                          <Td>
                            <Badge tone={WORKFLOW_STATUS_TONE[wf.status] ?? 'neutral'} mono>
                              {wf.status}
                            </Badge>
                          </Td>
                          <Td>
                            <span className="font-mono text-[12px] text-on-surface">
                              {wf.stepsCount}
                            </span>
                          </Td>
                          <Td>
                            <span className="text-[12px] text-on-surface-variant">
                              {relativeTime(wf.createdAt, now)}
                            </span>
                          </Td>
                          <Td
                            className="text-right"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <div className="inline-flex items-center gap-1">
                              <Button
                                variant="ghost"
                                size="sm"
                                icon="visibility"
                                onClick={() => setSearch({ wf: wf.workflowID })}
                              >
                                Steps
                              </Button>
                              {active && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  icon="cancel"
                                  disabled={!canCancel.allowed || cancelMutation.isPending}
                                  disabledReason={canCancel.reason}
                                  onClick={() => cancelMutation.mutate(wf.workflowID)}
                                >
                                  Cancel
                                </Button>
                              )}
                              {resumable && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  icon="play_arrow"
                                  disabled={!canPause.allowed || resumeMutation.isPending}
                                  disabledReason={canPause.reason}
                                  onClick={() => resumeMutation.mutate(wf.workflowID)}
                                >
                                  Resume
                                </Button>
                              )}
                            </div>
                          </Td>
                        </Tr>
                      );
                    })}
                  </TBody>
                </Table>
              </div>
            </Card>
          )}
        </section>
      </div>

      {/* Step-level DBOS Workflow Inspector Drawer */}
      <WorkflowInspectorDrawer
        workflowID={search.wf || null}
        open={Boolean(search.wf)}
        onClose={() => setSearch({ wf: '' })}
        onSelectWorkflow={(id) => setSearch({ wf: id })}
      />
    </Page>
  );
}
