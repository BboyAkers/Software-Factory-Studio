import type { Run, WorkflowSummary, Workpack, WorkpackDetail } from '../../../contracts';
import type { StreamState } from '../../../api/state';
import {
  usePauseWorkpack,
  useResumeWorkpack,
  useRunWorkpackWorkflow,
} from '../../../api/mutations';
import { useRepository } from '../../../api/queries';
import { useGo } from '../../../app/nav';
import { useCan } from '../../../app/session';
import { tokens } from '../../../domain/format';
import { isTerminal } from '../../../domain/workpackMachine';
import {
  Badge,
  Button,
  Icon,
  IconButton,
  Select,
  StatusDot,
  Tooltip,
  type Tone,
} from '../../../components/ui';

export interface WorkspaceHeaderProps {
  workpacks: readonly Workpack[];
  workpack: WorkpackDetail;
  runs: readonly Run[];
  selectedRun: Run | null;
  streamState: StreamState;
  latestWorkflow: WorkflowSummary | null;
  onSelectWorkpack: (wpId: string) => void;
  onSelectRun: (runId: string) => void;
  onOpenRequestChanges: () => void;
}

const STATUS_TONE: Record<Workpack['status'], Tone> = {
  queued: 'neutral',
  planning: 'purple',
  'in-progress': 'info',
  verification: 'warning',
  'awaiting-review': 'purple',
  done: 'success',
  failed: 'danger',
  cancelled: 'neutral',
};

const WF_TONE: Record<string, Tone> = {
  SUCCESS: 'success',
  PENDING: 'info',
  ENQUEUED: 'purple',
  ERROR: 'danger',
  CANCELLED: 'neutral',
  MAX_RECOVERY_ATTEMPTS_EXCEEDED: 'danger',
};

export function WorkspaceHeader({
  workpacks,
  workpack: wp,
  runs,
  selectedRun,
  streamState,
  latestWorkflow,
  onSelectWorkpack,
  onSelectRun,
  onOpenRequestChanges,
}: WorkspaceHeaderProps) {
  const go = useGo();
  const repoQuery = useRepository();
  const pauseCan = useCan('workpack.pause');
  const runCan = useCan('agent.run');
  const requestChangesCan = useCan('workpack.requestChanges');

  const pauseMutation = usePauseWorkpack();
  const resumeMutation = useResumeWorkpack();
  const runWorkflow = useRunWorkpackWorkflow();

  const manualPaused = wp.pausedReasons.includes('manual-workpack');
  const canPause = !isTerminal(wp.status) && !manualPaused;
  const canResume = !isTerminal(wp.status) && manualPaused;

  const liveTokens = selectedRun ? selectedRun.tokens : wp.tokensConsumed;
  const streamTone: Tone =
    !selectedRun || selectedRun.endedAt
      ? 'neutral'
      : streamState === 'open'
        ? 'success'
        : streamState === 'reconnecting'
          ? 'warning'
          : 'info';

  return (
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-fluent-border bg-surface-card px-4 py-2.5">
      {/* Left: Picker back, Workpack & Run selectors, status chips */}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Tooltip content="All workspaces & runs">
          <IconButton
            icon="grid_view"
            label="Workspace picker"
            onClick={() => void go('workspace')}
            className="size-8 border border-fluent-border bg-white/4 text-on-surface-variant hover:text-on-surface"
          />
        </Tooltip>

        <div className="w-56 sm:w-64">
          <Select
            aria-label="Select workpack"
            value={wp.id}
            onChange={(e) => onSelectWorkpack(e.target.value)}
          >
            {workpacks.map((item) => (
              <option key={item.id} value={item.id}>
                {item.id} · {item.title.slice(0, 34)} [{item.status}]
              </option>
            ))}
          </Select>
        </div>

        <div className="w-56 sm:w-64">
          <Select
            aria-label="Select run"
            value={selectedRun?.id ?? ''}
            onChange={(e) => e.target.value && onSelectRun(e.target.value)}
            disabled={runs.length === 0}
          >
            {runs.length === 0 ? (
              <option value="">No runs yet</option>
            ) : (
              runs.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.id} · {r.agentId} · S{r.stage} ({r.status})
                </option>
              ))
            )}
          </Select>
        </div>

        <Badge tone={STATUS_TONE[wp.status]}>{wp.status}</Badge>
        <Badge tone="neutral" mono>
          Attempt {wp.attempt}/{wp.maxAttempts}
        </Badge>

        {wp.paused && (
          <Badge tone="warning">
            Paused: {wp.pausedReasons.join(', ') || 'manual'}
          </Badge>
        )}

        {wp.humanIntervened && (
          <Badge tone="purple">Human edited</Badge>
        )}
      </div>

      {/* Right: Token counter, DBOS chip, actions */}
      <div className="flex flex-wrap items-center gap-2">
        <Tooltip
          content={
            selectedRun
              ? `Run ${selectedRun.id} (${selectedRun.endedAt ? 'completed' : `stream ${streamState}`})`
              : 'Workpack cumulative tokens'
          }
        >
          <div className="inline-flex h-8 items-center gap-1.5 rounded-md border border-fluent-border bg-surface-sunken px-2.5 font-mono text-[12px] text-on-surface">
            <StatusDot tone={streamTone} pulse={Boolean(selectedRun && !selectedRun.endedAt && streamState === 'open')} />
            <span>{tokens(liveTokens)} tok</span>
          </div>
        </Tooltip>

        {latestWorkflow && (
          <Tooltip content={`Inspect DBOS workflow ${latestWorkflow.workflowID} in Mission Control`}>
            <button
              type="button"
              onClick={() => void go('mission', { search: { wf: latestWorkflow.workflowID } })}
              className="focus-ring inline-flex h-8 items-center gap-1.5 rounded-md border border-fluent-border bg-white/5 px-2.5 text-[12px] font-medium text-on-surface hover:bg-white/10 transition-colors"
            >
              <Icon name="account_tree" size={14} className="text-fluent-blue-light" />
              <span className="font-mono">DBOS</span>
              <Badge tone={WF_TONE[latestWorkflow.status] ?? 'neutral'} mono>
                {latestWorkflow.status}
              </Badge>
              <span className="hidden md:inline font-mono text-[11px] text-on-surface-muted">
                {latestWorkflow.stepsCount} steps
              </span>
            </button>
          </Tooltip>
        )}

        {wp.prNumber && repoQuery.data?.fullName && (
          <a
            href={`https://github.com/${repoQuery.data.fullName}/pull/${wp.prNumber}`}
            target="_blank"
            rel="noreferrer"
            className="focus-ring inline-flex h-8 items-center gap-1 rounded-md border border-fluent-border bg-white/5 px-2.5 font-mono text-[12px] text-brand hover:bg-white/10 transition-colors"
          >
            <Icon name="merge" size={14} />
            <span>PR #{wp.prNumber}</span>
          </a>
        )}

        {wp.status === 'queued' && (
          <Button
            variant="primary"
            size="sm"
            icon="play_arrow"
            loading={runWorkflow.isPending}
            disabled={!runCan.allowed || runWorkflow.isPending}
            title={runCan.reason}
            onClick={() => runWorkflow.mutate(wp.id)}
          >
            Run with DBOS
          </Button>
        )}

        {wp.status === 'awaiting-review' && (
          <Button
            variant="secondary"
            size="sm"
            icon="rate_review"
            disabled={!requestChangesCan.allowed}
            title={requestChangesCan.reason}
            onClick={onOpenRequestChanges}
          >
            Request changes
          </Button>
        )}

        {canPause && (
          <Button
            variant="secondary"
            size="sm"
            icon="pause"
            loading={pauseMutation.isPending}
            disabled={!pauseCan.allowed || pauseMutation.isPending}
            title={pauseCan.reason}
            onClick={() => pauseMutation.mutate({ id: wp.id, version: wp.version })}
          >
            Pause
          </Button>
        )}

        {canResume && (
          <Button
            variant="primary"
            size="sm"
            icon="play_arrow"
            loading={resumeMutation.isPending}
            disabled={!pauseCan.allowed || resumeMutation.isPending}
            title={pauseCan.reason}
            onClick={() => resumeMutation.mutate({ id: wp.id, version: wp.version })}
          >
            Resume
          </Button>
        )}

        <Button
          variant="ghost"
          size="sm"
          icon="verified_user"
          onClick={() => void go(`quality/${wp.id}`)}
        >
          Quality
        </Button>
      </div>
    </header>
  );
}
