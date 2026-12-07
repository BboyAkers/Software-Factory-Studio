import { useMemo } from 'react';
import type { Workpack } from '../../../contracts';
import { useRunWorkpackWorkflow } from '../../../api/mutations';
import { useGo } from '../../../app/nav';
import { useCan } from '../../../app/session';
import { useNow } from '../../../app/useNow';
import { relativeTime, tokens } from '../../../domain/format';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Icon,
  ProgressBar,
  Spinner,
  StatusDot,
  type Tone,
} from '../../../components/ui';

export interface WorkspacePickerProps {
  workpacks: readonly Workpack[];
  loading: boolean;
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

export function WorkspacePicker({ workpacks, loading }: WorkspacePickerProps) {
  const go = useGo();
  const now = useNow();
  const runCan = useCan('agent.run');
  const runWorkflow = useRunWorkpackWorkflow();

  const { active, queued, recent } = useMemo(() => {
    const activeList: Workpack[] = [];
    const queuedList: Workpack[] = [];
    const recentList: Workpack[] = [];

    for (const wp of workpacks) {
      if (wp.archived) continue;
      if (wp.status === 'in-progress' || wp.status === 'verification' || wp.status === 'planning') {
        activeList.push(wp);
      } else if (wp.status === 'queued') {
        queuedList.push(wp);
      } else {
        recentList.push(wp);
      }
    }
    return { active: activeList, queued: queuedList, recent: recentList.slice(0, 12) };
  }, [workpacks]);

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center p-12">
        <Spinner />
      </div>
    );
  }

  if (active.length === 0 && queued.length === 0 && recent.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <EmptyState
          icon="terminal"
          title="No active or recent runs yet"
          description="Open Task Matrix to create or launch a workpack with DBOS, then jump back here to inspect live diffs, steer agents, and use the sandbox terminal."
          action={
            <Button variant="primary" icon="view_kanban" onClick={() => void go('matrix')}>
              Open Task Matrix
            </Button>
          }
        />
      </div>
    );
  }

  const openWorkspace = (wp: Workpack) => {
    const target = wp.activeRunId ? `workspace/${wp.id}/${wp.activeRunId}` : `workspace/${wp.id}`;
    void go(target);
  };

  const launchAndOpen = (wp: Workpack) => {
    runWorkflow.mutate(wp.id, {
      onSuccess: () => {
        void go(`workspace/${wp.id}`);
      },
    });
  };

  return (
    <div className="flex flex-col gap-6 pb-8">
      {/* Active Runs */}
      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <StatusDot tone={active.length > 0 ? 'info' : 'neutral'} pulse={active.length > 0} />
            <h2 className="text-[14px] font-semibold text-on-surface">
              Active Runs ({active.length})
            </h2>
          </div>
          <Button variant="ghost" size="sm" icon="view_kanban" onClick={() => void go('matrix')}>
            Task Matrix
          </Button>
        </div>

        {active.length === 0 ? (
          <Card className="p-4 text-[13px] text-on-surface-variant">
            No runs are actively synthesizing right now. Launch a queued workpack below or inspect a recent run.
          </Card>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {active.map((wp) => (
              <Card
                key={wp.id}
                className="flex flex-col gap-3 p-4 transition-colors hover:border-fluent-border-high"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-mono text-[12px] font-semibold text-brand">{wp.id}</span>
                    <Badge tone={STATUS_TONE[wp.status]}>{wp.status}</Badge>
                    {wp.paused && <Badge tone="warning">Paused</Badge>}
                  </div>
                  <span className="font-mono text-[11px] text-on-surface-muted">
                    {wp.assignedAgentId ?? 'orchestrator'}
                  </span>
                </div>

                <div className="min-w-0">
                  <p className="text-[13px] font-medium text-on-surface line-clamp-2">{wp.title}</p>
                  {wp.phaseName && (
                    <p className="mt-1 truncate text-[12px] text-on-surface-variant">{wp.phaseName}</p>
                  )}
                </div>

                <div className="flex flex-col gap-1">
                  <ProgressBar value={wp.completeness} label="Completeness" size="sm" />
                  <div className="flex items-center justify-between text-[11px] font-mono text-on-surface-variant">
                    <span>{Math.round(wp.completeness)}% · attempt {wp.attempt}/{wp.maxAttempts}</span>
                    <span>{tokens(wp.tokensConsumed)} tok</span>
                  </div>
                </div>

                <div className="flex items-center justify-between pt-1 border-t border-fluent-border">
                  <span className="truncate font-mono text-[11px] text-on-surface-muted max-w-[60%]">
                    {wp.branch}
                  </span>
                  <Button
                    variant="primary"
                    size="sm"
                    icon="terminal"
                    onClick={() => openWorkspace(wp)}
                  >
                    Attach
                  </Button>
                </div>
              </Card>
            ))}
          </div>
        )}
      </section>

      {/* Queued Workpacks Ready to Launch */}
      {queued.length > 0 && (
        <section className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <Icon name="schedule" size={16} className="text-on-surface-variant" />
            <h2 className="text-[14px] font-semibold text-on-surface">
              Queued Workpacks ({queued.length})
            </h2>
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {queued.map((wp) => (
              <Card key={wp.id} className="flex flex-col gap-3 p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[12px] font-semibold text-brand">{wp.id}</span>
                    <Badge tone={wp.priority === 'P0 Blocker' ? 'danger' : wp.priority === 'P1 High' ? 'warning' : 'neutral'}>
                      {wp.priority}
                    </Badge>
                  </div>
                  <span className="text-[11px] text-on-surface-muted">{relativeTime(wp.createdAt, now)}</span>
                </div>

                <div className="min-w-0">
                  <p className="text-[13px] font-medium text-on-surface line-clamp-2">{wp.title}</p>
                  <p className="mt-1 truncate font-mono text-[11px] text-on-surface-variant">
                    {wp.targetFiles.length} target file{wp.targetFiles.length === 1 ? '' : 's'} · {wp.branch}
                  </p>
                </div>

                <div className="flex items-center justify-end gap-2 pt-1 border-t border-fluent-border">
                  <Button variant="ghost" size="sm" onClick={() => openWorkspace(wp)}>
                    Inspect
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    icon="play_arrow"
                    loading={runWorkflow.isPending && runWorkflow.variables === wp.id}
                    disabled={!runCan.allowed || runWorkflow.isPending}
                    title={runCan.reason}
                    onClick={() => launchAndOpen(wp)}
                  >
                    Run with DBOS
                  </Button>
                </div>
              </Card>
            ))}
          </div>
        </section>
      )}

      {/* Recent Completed / Awaiting Review Runs */}
      {recent.length > 0 && (
        <section className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <Icon name="history" size={16} className="text-on-surface-variant" />
            <h2 className="text-[14px] font-semibold text-on-surface">
              Recent Workpacks ({recent.length})
            </h2>
          </div>

          <div className="divide-y divide-fluent-border rounded-lg border border-fluent-border bg-surface-card">
            {recent.map((wp) => (
              <div
                key={wp.id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 hover:bg-white/4 transition-colors"
              >
                <div className="flex items-center gap-2.5 min-w-0 flex-1">
                  <span className="font-mono text-[12px] font-semibold text-brand shrink-0">{wp.id}</span>
                  <Badge tone={STATUS_TONE[wp.status]}>{wp.status}</Badge>
                  <span className="truncate text-[13px] text-on-surface">{wp.title}</span>
                  {wp.prNumber && (
                    <span className="font-mono text-[11px] text-brand shrink-0">PR #{wp.prNumber}</span>
                  )}
                </div>
                <div className="flex items-center gap-3 shrink-0 text-[12px] text-on-surface-variant">
                  <span className="font-mono">
                    +{wp.linesAdded} −{wp.linesRemoved}
                  </span>
                  <span className="hidden sm:inline">{relativeTime(wp.completedAt ?? wp.endedAt ?? wp.createdAt, now)}</span>
                  <Button variant="secondary" size="sm" icon="terminal" onClick={() => openWorkspace(wp)}>
                    Open
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
