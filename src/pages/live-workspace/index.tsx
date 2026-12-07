import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  useProjectId,
  useWorkflows,
  useWorkpack,
  useWorkpackRuns,
  useWorkpacks,
} from '../../api/queries';
import { useFactoryEvents, useRunStream } from '../../api/stream';
import { useGo, useRouteIds, useSearchState } from '../../app/nav';
import { usePageTitle } from '../../app/usePageTitle';
import { keys } from '../../domain/queryKeys';
import { Page, PageHeader } from '../../components/layout/Page';
import { Button, EmptyState, Spinner } from '../../components/ui';
import { RequestChangesDialog } from '../task-matrix/components/RequestChangesDialog';
import { clampSplit } from './diffModel';
import { SearchSchema } from './routes';
import { DiffEditorPane } from './components/DiffEditorPane';
import { SideInspector } from './components/SideInspector';
import { SteeringStrip } from './components/SteeringStrip';
import { TerminalPane } from './components/TerminalPane';
import { WorkspaceHeader } from './components/WorkspaceHeader';
import { WorkspacePicker } from './components/WorkspacePicker';

const STORAGE_RIGHT_WIDTH = 'sf.liveWorkspace.rightWidthPx';
const STORAGE_TERM_HEIGHT = 'sf.liveWorkspace.terminalHeightPx';

function readStoredNumber(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    const parsed = raw ? Number(raw) : Number.NaN;
    return Number.isFinite(parsed) ? clampSplit(parsed, min, max) : fallback;
  } catch {
    return fallback;
  }
}

export default function LiveWorkspacePage() {
  const projectId = useProjectId();
  const queryClient = useQueryClient();
  const go = useGo();
  const { wpId, runId } = useRouteIds();
  const [search, setSearch] = useSearchState(SearchSchema);

  const workpacksQuery = useWorkpacks({ limit: 500 });
  const workpackQuery = useWorkpack(wpId ?? null);
  const runsQuery = useWorkpackRuns(wpId ?? null);
  const workflowsQuery = useWorkflows(wpId ? { workpackId: wpId, limit: 10 } : { limit: 1 });

  const workpacks = workpacksQuery.data?.items ?? [];
  const workpack = workpackQuery.data ?? null;
  const runs = useMemo(
    () => [...(runsQuery.data ?? [])].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)),
    [runsQuery.data],
  );

  // Resolve the active or most recent run for the focused workpack
  const selectedRun = useMemo(() => {
    if (runs.length === 0) return null;
    if (runId) {
      const exact = runs.find((r) => r.id === runId);
      if (exact) return exact;
    }
    if (workpack?.activeRunId) {
      const active = runs.find((r) => r.id === workpack.activeRunId);
      if (active) return active;
    }
    return runs[0] ?? null;
  }, [runs, runId, workpack?.activeRunId]);

  const latestWorkflow = useMemo(() => {
    if (!wpId) return null;
    return (workflowsQuery.data ?? []).find((wf) => wf.workpackId === wpId) ?? null;
  }, [workflowsQuery.data, wpId]);

  usePageTitle(wpId ? `${wpId} · Live Workspace` : 'Live Workspace');

  // Hold the high-volume SSE stream open for the focused run
  const streamState = useRunStream(selectedRun?.id ?? null);

  // Keep diffs fresh as workpack.progress events arrive for the focused workpack
  useFactoryEvents((envelope) => {
    if (!wpId || !projectId) return;
    if (envelope.event.type === 'workpack.progress' && envelope.event.workpackId === wpId) {
      void queryClient.invalidateQueries({ queryKey: keys.workpackDiffs(projectId, wpId) });
    }
    if (envelope.event.type === 'run.started' && envelope.event.workpackId === wpId) {
      void queryClient.invalidateQueries({ queryKey: [...keys.runs(projectId), 'of', wpId] });
    }
  });

  // Resizable & collapsible IDE pane state
  const [rightWidth, setRightWidth] = useState(() => readStoredNumber(STORAGE_RIGHT_WIDTH, 340, 260, 560));
  const [terminalHeight, setTerminalHeight] = useState(() => readStoredNumber(STORAGE_TERM_HEIGHT, 210, 110, 480));
  const [sideCollapsed, setSideCollapsed] = useState(false);
  const [terminalCollapsed, setTerminalCollapsed] = useState(false);
  const [requestChangesOpen, setRequestChangesOpen] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const leftColumnRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_RIGHT_WIDTH, String(Math.round(rightWidth)));
    } catch {
      // ignore storage failure
    }
  }, [rightWidth]);

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_TERM_HEIGHT, String(Math.round(terminalHeight)));
    } catch {
      // ignore storage failure
    }
  }, [terminalHeight]);

  const startHorizontalResize = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    const container = containerRef.current;
    if (!container) return;

    const onMove = (moveEvt: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      const next = clampSplit(rect.right - moveEvt.clientX, 260, Math.min(560, rect.width - 360));
      setRightWidth(next);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, []);

  const startVerticalResize = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    const col = leftColumnRef.current;
    if (!col) return;

    const onMove = (moveEvt: PointerEvent) => {
      const rect = col.getBoundingClientRect();
      const next = clampSplit(rect.bottom - moveEvt.clientY, 110, Math.min(480, rect.height - 160));
      setTerminalHeight(next);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, []);

  const handleSelectWorkpack = useCallback(
    (nextWpId: string) => {
      void go(`workspace/${nextWpId}`);
    },
    [go],
  );

  const handleSelectRun = useCallback(
    (nextRunId: string) => {
      if (!wpId) return;
      void go(`workspace/${wpId}/${nextRunId}`, { search: search.file ? { file: search.file } : {} });
    },
    [go, wpId, search.file],
  );

  const handleSelectFile = useCallback(
    (path: string) => {
      setSearch({ file: path });
    },
    [setSearch],
  );

  // No workpack in URL → show Picker landing screen
  if (!wpId) {
    return (
      <Page scroll="page">
        <PageHeader
          title="Live Workspace"
          description="Attach to an active agent run, inspect live diffs, steer mid-run, lock files for direct edits, or run read-only commands in the sandbox terminal."
        />
        <WorkspacePicker workpacks={workpacks} loading={workpacksQuery.isLoading} />
      </Page>
    );
  }

  if (workpackQuery.isLoading) {
    return (
      <Page scroll="contain">
        <div className="flex flex-1 items-center justify-center">
          <Spinner />
        </div>
      </Page>
    );
  }

  if (!workpack) {
    return (
      <Page scroll="page">
        <PageHeader title="Live Workspace" />
        <EmptyState
          icon="search_off"
          title={`Workpack ${wpId} not found`}
          description="It may have been cleared or belongs to another project."
          action={
            <Button variant="primary" onClick={() => void go('workspace')}>
              Back to Workspace Picker
            </Button>
          }
        />
      </Page>
    );
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-surface-base">
      {/* Header Bar */}
      <WorkspaceHeader
        workpacks={workpacks}
        workpack={workpack}
        runs={runs}
        selectedRun={selectedRun}
        streamState={streamState}
        latestWorkflow={latestWorkflow}
        onSelectWorkpack={handleSelectWorkpack}
        onSelectRun={handleSelectRun}
        onOpenRequestChanges={() => setRequestChangesOpen(true)}
      />

      {/* Steering Strip */}
      <SteeringStrip run={selectedRun} />

      {/* Resizable IDE 3-Pane Canvas */}
      <div
        ref={containerRef}
        className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row"
      >
        {/* Left Column: Diff/Editor + Resizable Terminal Drawer */}
        <div
          ref={leftColumnRef}
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        >
          <DiffEditorPane
            workpack={workpack}
            run={selectedRun}
            selectedFile={search.file || null}
            onSelectFile={handleSelectFile}
          />

          {/* Vertical Drag Handle for Terminal */}
          {!terminalCollapsed && (
            <div
              role="separator"
              aria-orientation="horizontal"
              aria-label="Resize terminal pane"
              onPointerDown={startVerticalResize}
              className="hidden h-1.5 shrink-0 cursor-row-resize items-center justify-center bg-fluent-border/40 hover:bg-primary/60 transition-colors lg:flex"
            />
          )}

          {/* Terminal Drawer */}
          <div
            style={terminalCollapsed ? undefined : { height: terminalHeight }}
            className={terminalCollapsed ? 'shrink-0' : 'flex min-h-[110px] shrink-0 flex-col'}
          >
            <TerminalPane
              runId={selectedRun?.id ?? null}
              collapsed={terminalCollapsed}
              onToggleCollapse={() => setTerminalCollapsed((c) => !c)}
            />
          </div>
        </div>

        {/* Horizontal Drag Handle for Side Inspector */}
        {!sideCollapsed && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize inspector panel"
            onPointerDown={startHorizontalResize}
            className="hidden w-1.5 shrink-0 cursor-col-resize items-center justify-center bg-fluent-border/40 hover:bg-primary/60 transition-colors lg:flex"
          />
        )}

        {/* Right Column: Reasoning / Contracts / Run Log */}
        <div
          style={sideCollapsed ? undefined : ({ '--side-w': `${rightWidth}px` } as CSSProperties)}
          className={
            sideCollapsed
              ? 'hidden shrink-0 lg:flex'
              : 'flex h-64 w-full shrink-0 flex-col overflow-hidden border-t border-fluent-border lg:h-auto lg:w-[var(--side-w)] lg:border-t-0'
          }
        >
          <SideInspector
            workpackId={workpack.id}
            run={selectedRun}
            collapsed={sideCollapsed}
            onToggleCollapse={() => setSideCollapsed((c) => !c)}
          />
        </div>
      </div>

      {/* Request Changes Dialog (for awaiting-review workpacks) */}
      <RequestChangesDialog
        open={requestChangesOpen}
        workpack={workpack}
        onClose={() => setRequestChangesOpen(false)}
      />
    </div>
  );
}
