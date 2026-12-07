import { useState } from 'react';
import {
  isQueued,
  useCancelWorkflow,
  useForkWorkflow,
  useResumeWorkflow,
} from '../../../api/mutations';
import { useWorkflow } from '../../../api/queries';
import { useGo } from '../../../app/nav';
import { useCan } from '../../../app/session';
import { useNow } from '../../../app/useNow';
import {
  Badge,
  Button,
  Drawer,
  ErrorState,
  Icon,
  Spinner,
  StatusDot,
  type Tone,
} from '../../../components/ui';
import type { WorkflowStatusString } from '../../../contracts';
import { relativeTime } from '../../../domain/format';

export const WORKFLOW_STATUS_TONE: Record<WorkflowStatusString, Tone> = {
  PENDING: 'info',
  ENQUEUED: 'warning',
  DELAYED: 'warning',
  SUSPENDED: 'purple',
  SUCCESS: 'success',
  ERROR: 'danger',
  MAX_RECOVERY_ATTEMPTS_EXCEEDED: 'danger',
  CANCELLED: 'neutral',
};

export const WORKFLOW_KIND_LABEL: Record<string, string> = {
  workpack: 'Workpack',
  epic: 'Epic',
  'agent-run': 'Agent Run',
  intake: 'Intake',
};

function formatPreview(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  try {
    const str = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    return str.length > 360 ? `${str.slice(0, 360)}…` : str;
  } catch {
    return String(value);
  }
}

export interface WorkflowInspectorDrawerProps {
  workflowID: string | null;
  open: boolean;
  onClose: () => void;
  onSelectWorkflow?: (workflowID: string) => void;
}

export function WorkflowInspectorDrawer({
  workflowID,
  open,
  onClose,
  onSelectWorkflow,
}: WorkflowInspectorDrawerProps) {
  const go = useGo();
  const now = useNow();
  const [forkingStep, setForkingStep] = useState<number | null>(null);

  const workflowQuery = useWorkflow(open ? workflowID : null);
  const cancelMutation = useCancelWorkflow();
  const resumeMutation = useResumeWorkflow();
  const forkMutation = useForkWorkflow();

  const canCancel = useCan('workpack.cancel');
  const canPause = useCan('workpack.pause');
  const canFork = useCan('workpack.fork');

  if (!open) return null;

  const wf = workflowQuery.data;
  const isActive = Boolean(
    wf && ['PENDING', 'ENQUEUED', 'DELAYED', 'SUSPENDED'].includes(wf.status),
  );
  const canResumeStatus = Boolean(
    wf && ['CANCELLED', 'ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED', 'SUSPENDED'].includes(wf.status),
  );

  const handleForkFromStep = async (stepID: number) => {
    if (!wf || !canFork.allowed) return;
    setForkingStep(stepID);
    try {
      const forked = await forkMutation.mutateAsync({
        workflowID: wf.workflowID,
        body: { startStep: stepID },
      });
      if (!isQueued(forked) && onSelectWorkflow) {
        onSelectWorkflow(forked.workflowID);
      }
    } finally {
      setForkingStep(null);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      size="lg"
      title={
        <div className="flex flex-wrap items-center gap-2">
          <Icon name="account_tree" size={18} className="text-fluent-blue-light" />
          <span className="font-mono text-[14px] font-semibold text-white">
            {workflowID ?? 'Workflow'}
          </span>
          {wf && (
            <>
              <Badge tone={WORKFLOW_STATUS_TONE[wf.status] ?? 'neutral'} mono>
                {wf.status}
              </Badge>
              <Badge tone="neutral">{WORKFLOW_KIND_LABEL[wf.kind] ?? wf.kind}</Badge>
            </>
          )}
        </div>
      }
      description={wf ? `${wf.workflowName} · ${wf.phase ?? 'Durable DBOS workflow'}` : 'DBOS Workflow Inspector'}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {isActive && wf && (
              <Button
                variant="danger"
                size="sm"
                loading={cancelMutation.isPending}
                disabled={!canCancel.allowed || cancelMutation.isPending}
                disabledReason={canCancel.reason}
                onClick={() => cancelMutation.mutate(wf.workflowID)}
              >
                Cancel workflow
              </Button>
            )}
            {canResumeStatus && wf && (
              <Button
                variant="primary"
                size="sm"
                icon="play_arrow"
                loading={resumeMutation.isPending}
                disabled={!canPause.allowed || resumeMutation.isPending}
                disabledReason={canPause.reason}
                onClick={() => resumeMutation.mutate(wf.workflowID)}
              >
                Resume from checkpoint
              </Button>
            )}
            {wf && wf.steps.length > 0 && (
              <Button
                variant="secondary"
                size="sm"
                icon="fork_right"
                loading={forkMutation.isPending && forkingStep === wf.steps.length}
                disabled={!canFork.allowed || forkMutation.isPending}
                disabledReason={canFork.reason}
                onClick={() => void handleForkFromStep(wf.steps.length)}
              >
                Fork from step {wf.steps.length}
              </Button>
            )}
          </div>
          <Button variant="secondary" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      }
    >
      {workflowQuery.isLoading ? (
        <div className="flex items-center justify-center py-12">
          <Spinner />
        </div>
      ) : workflowQuery.error ? (
        <ErrorState
          error={workflowQuery.error}
          title="Could not load workflow details"
          onRetry={() => void workflowQuery.refetch()}
        />
      ) : !wf ? (
        <p className="text-[13px] text-on-surface-variant">Workflow not found.</p>
      ) : (
        <div className="space-y-5 text-[13px]">
          {/* Metadata Grid */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="min-w-0 rounded-md border border-fluent-border bg-surface-sunken p-3">
              <span className="block font-mono text-[11px] uppercase text-on-surface-muted">Queue</span>
              <span className="mt-0.5 block truncate font-mono text-[12px] font-medium text-white">
                {wf.queueName ?? 'direct'}
              </span>
            </div>
            <div className="min-w-0 rounded-md border border-fluent-border bg-surface-sunken p-3">
              <span className="block font-mono text-[11px] uppercase text-on-surface-muted">Agent</span>
              <span className="mt-0.5 block truncate font-mono text-[12px] font-medium text-fluent-blue-light">
                {wf.agentId ?? 'orchestrator'}
              </span>
            </div>
            <div className="min-w-0 rounded-md border border-fluent-border bg-surface-sunken p-3">
              <span className="block font-mono text-[11px] uppercase text-on-surface-muted">Priority</span>
              <span className="mt-0.5 block font-mono text-[12px] font-semibold text-white">
                {wf.priority}
              </span>
            </div>
            <div className="min-w-0 rounded-md border border-fluent-border bg-surface-sunken p-3">
              <span className="block font-mono text-[11px] uppercase text-on-surface-muted">Recoveries</span>
              <span className="mt-0.5 block font-mono text-[12px] font-semibold text-white">
                {wf.recoveryAttempts}
              </span>
            </div>
          </div>

          {/* Linked Entities & Lineage */}
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-fluent-border bg-white/[0.02] p-3 text-[12px]">
            {wf.workpackId && (
              <Button
                variant="secondary"
                size="sm"
                icon="view_kanban"
                onClick={() => {
                  onClose();
                  void go(`matrix/${wf.workpackId}`);
                }}
              >
                {wf.workpackId}
              </Button>
            )}
            {wf.epicId && (
              <Badge tone="purple" mono>
                {wf.epicId}
              </Badge>
            )}
            {wf.parentWorkflowID && onSelectWorkflow && (
              <button
                type="button"
                onClick={() => onSelectWorkflow(wf.parentWorkflowID!)}
                className="font-mono text-[12px] text-brand hover:underline"
              >
                Parent: {wf.parentWorkflowID}
              </button>
            )}
            {wf.forkedFrom && onSelectWorkflow && (
              <button
                type="button"
                onClick={() => onSelectWorkflow(wf.forkedFrom!)}
                className="font-mono text-[12px] text-fluent-purple-text hover:underline"
              >
                Forked from: {wf.forkedFrom}
              </button>
            )}
            <span className="ml-auto font-mono text-[11px] text-on-surface-muted">
              Started {relativeTime(wf.createdAt, now)}
            </span>
          </div>

          {/* Error Box */}
          {wf.error && (
            <div className="rounded-lg border border-fluent-error/40 bg-fluent-error-subtle p-3 text-[12px] text-fluent-danger-text">
              <div className="font-semibold">Workflow Error</div>
              <pre className="mt-1 overflow-x-auto font-mono whitespace-pre-wrap">{wf.error}</pre>
            </div>
          )}

          {/* Checkpointed Steps Timeline */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="font-mono text-[12px] font-semibold uppercase tracking-wider text-on-surface-variant">
                Durable Steps ({wf.steps.length})
              </h3>
              <span className="text-[12px] text-on-surface-muted">
                Each step is checkpointed once and replayed on recovery or fork
              </span>
            </div>

            {wf.steps.length === 0 ? (
              <div className="rounded-lg border border-dashed border-fluent-border p-6 text-center text-[12px] text-on-surface-variant">
                Waiting in queue — no steps checkpointed yet.
              </div>
            ) : (
              <ol className="space-y-2">
                {wf.steps.map((step) => {
                  const preview = formatPreview(step.output);
                  const stepTone: Tone =
                    step.status === 'completed'
                      ? 'success'
                      : step.status === 'failed'
                        ? 'danger'
                        : 'info';

                  return (
                    <li
                      key={step.functionID}
                      className="rounded-lg border border-fluent-border bg-surface-sunken p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="inline-flex size-5 shrink-0 items-center justify-center rounded bg-white/8 font-mono text-[11px] font-semibold text-on-surface-variant">
                            {step.functionID}
                          </span>
                          <StatusDot tone={stepTone} pulse={step.status === 'running'} />
                          <span className="font-mono text-[12px] font-semibold text-white truncate">
                            {step.name}
                          </span>
                          <Badge tone={stepTone} mono className="h-4 px-1.5 text-[10px]">
                            {step.status}
                          </Badge>
                        </div>

                        <div className="flex items-center gap-2">
                          {step.childWorkflowID && onSelectWorkflow && (
                            <Button
                              variant="ghost"
                              size="sm"
                              icon="subdirectory_arrow_right"
                              onClick={() => onSelectWorkflow(step.childWorkflowID!)}
                            >
                              Child workflow
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="sm"
                            icon="fork_right"
                            loading={forkMutation.isPending && forkingStep === step.functionID}
                            disabled={!canFork.allowed || forkMutation.isPending}
                            disabledReason={canFork.reason}
                            onClick={() => void handleForkFromStep(step.functionID)}
                          >
                            Fork here
                          </Button>
                        </div>
                      </div>

                      {step.error && (
                        <p className="mt-2 rounded bg-fluent-error-subtle px-2.5 py-1.5 font-mono text-[11px] text-fluent-danger-text">
                          {step.error}
                        </p>
                      )}

                      {preview && (
                        <pre className="mt-2 max-h-36 overflow-auto rounded border border-fluent-border/60 bg-black/30 p-2 font-mono text-[11px] leading-relaxed text-on-surface-variant">
                          {preview}
                        </pre>
                      )}
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        </div>
      )}
    </Drawer>
  );
}
