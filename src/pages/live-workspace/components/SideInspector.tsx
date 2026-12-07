import { useEffect, useMemo, useRef, useState } from 'react';
import type { Contract, LogEntry, LogLevel, Run } from '../../../contracts';
import { read } from '../../../api/endpoints';
import { useContracts, useProjectId, useRunLogs, useRunReasoning } from '../../../api/queries';
import { useCan } from '../../../app/session';
import { useNow } from '../../../app/useNow';
import { relativeTime } from '../../../domain/format';
import {
  Badge,
  Button,
  Icon,
  IconButton,
  Input,
  Select,
  Spinner,
  StatusDot,
  TabPanel,
  Tabs,
  Tooltip,
  cx,
  type TabItem,
  type Tone,
} from '../../../components/ui';
import { UnlockContractDialog } from '../../task-matrix/components/UnlockContractDialog';

export interface SideInspectorProps {
  workpackId: string;
  run: Run | null;
  collapsed: boolean;
  onToggleCollapse: () => void;
}

type SideTab = 'reasoning' | 'contracts' | 'logs';

const LEVEL_TONE: Record<LogLevel, Tone> = {
  info: 'neutral',
  warn: 'warning',
  error: 'danger',
  agent: 'info',
  success: 'success',
};

function isPolicyViolation(entry: LogEntry): boolean {
  return entry.tag.includes('POLICY') || /policy\.violation|blocked fs\.write/i.test(entry.message);
}

export function SideInspector({
  workpackId,
  run,
  collapsed,
  onToggleCollapse,
}: SideInspectorProps) {
  const projectId = useProjectId();
  const now = useNow();
  const unlockCan = useCan('contract.unlock');

  const [tab, setTab] = useState<SideTab>('reasoning');
  const [unlockTarget, setUnlockTarget] = useState<Contract | null>(null);

  // Run log filters & earlier cursor pages
  const [levelFilter, setLevelFilter] = useState<'all' | LogLevel>('all');
  const [logSearch, setLogSearch] = useState('');
  const [autoscroll, setAutoscroll] = useState(true);
  const [olderPages, setOlderPages] = useState<{ runId: string; items: LogEntry[]; nextCursor: string | null } | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const logViewportRef = useRef<HTMLDivElement>(null);

  const reasoningQuery = useRunReasoning(run?.id ?? null);
  const contractsQuery = useContracts(workpackId);
  const logsQuery = useRunLogs(run?.id ?? null);

  // Combine older cursor-loaded logs with live tail from query cache
  const allLogs = useMemo(() => {
    const live = logsQuery.data?.items ?? [];
    const older = olderPages && olderPages.runId === run?.id ? olderPages.items : [];
    if (older.length === 0) return live;
    const seen = new Set(older.map((e) => e.id));
    return [...older, ...live.filter((e) => !seen.has(e.id))];
  }, [logsQuery.data?.items, olderPages, run?.id]);

  const effectiveCursor =
    olderPages && olderPages.runId === run?.id
      ? olderPages.nextCursor
      : (logsQuery.data?.nextCursor ?? null);

  const policyViolationCount = useMemo(
    () => allLogs.filter(isPolicyViolation).length,
    [allLogs],
  );

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return allLogs.filter((entry) => {
      if (levelFilter !== 'all' && entry.level !== levelFilter) return false;
      if (q && !`${entry.tag} ${entry.message}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [allLogs, levelFilter, logSearch]);

  useEffect(() => {
    if (tab === 'logs' && autoscroll && logViewportRef.current) {
      logViewportRef.current.scrollTop = logViewportRef.current.scrollHeight;
    }
  }, [filteredLogs.length, tab, autoscroll]);

  const handleLoadEarlier = async () => {
    if (!run || !effectiveCursor || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await read.runLogs(projectId, run.id, { cursor: effectiveCursor, limit: 100 });
      setOlderPages((prev) => {
        const existing = prev && prev.runId === run.id ? prev.items : [];
        const seen = new Set(page.items.map((e) => e.id));
        return {
          runId: run.id,
          items: [...page.items, ...existing.filter((e) => !seen.has(e.id))],
          nextCursor: page.nextCursor,
        };
      });
    } finally {
      setLoadingOlder(false);
    }
  };

  if (collapsed) {
    return (
      <aside className="flex shrink-0 flex-col items-center border-l border-fluent-border bg-surface-card py-2 px-1">
        <Tooltip content="Expand inspector panel">
          <IconButton
            icon="chevron_left"
            label="Expand inspector"
            onClick={onToggleCollapse}
            className="size-7 text-on-surface-variant hover:text-on-surface"
          />
        </Tooltip>
      </aside>
    );
  }

  const reasoningSteps = reasoningQuery.data ?? [];
  const contracts = contractsQuery.data ?? [];

  const tabItems: TabItem<SideTab>[] = [
    { id: 'reasoning', label: 'Reasoning', badge: reasoningSteps.length },
    { id: 'contracts', label: 'Contracts', badge: contracts.length },
    {
      id: 'logs',
      label: 'Run Log',
      badge: policyViolationCount > 0 ? `${allLogs.length} · ${policyViolationCount}!` : allLogs.length,
    },
  ];

  return (
    <aside
      aria-label="Workspace inspector"
      className="flex min-h-0 flex-1 flex-col overflow-hidden border-l border-fluent-border bg-surface-card"
    >
      {/* Top Tabs + Collapse */}
      <div className="flex shrink-0 items-center justify-between gap-1 border-b border-fluent-border px-2 pt-1">
        <div className="min-w-0 flex-1 overflow-x-auto">
          <Tabs
            group="workspace-side"
            value={tab}
            onChange={setTab}
            items={tabItems}
            label="Inspector sections"
          />
        </div>
        <Tooltip content="Collapse inspector panel">
          <IconButton
            icon="chevron_right"
            label="Collapse inspector"
            onClick={onToggleCollapse}
            className="mb-1 size-6 shrink-0 text-on-surface-variant hover:text-on-surface"
          />
        </Tooltip>
      </div>

      {/* TAB 1: REASONING (titles + statuses + timestamps only per §7.4) */}
      <TabPanel group="workspace-side" id="reasoning" value={tab} className="min-h-0 flex-1 overflow-y-auto p-3">
        {!run ? (
          <p className="text-[12.5px] text-on-surface-variant">
            Select or launch a run to inspect reasoning steps.
          </p>
        ) : reasoningQuery.isLoading ? (
          <div className="flex justify-center p-6">
            <Spinner />
          </div>
        ) : reasoningSteps.length === 0 ? (
          <p className="text-[12.5px] text-on-surface-variant">
            No reasoning steps reported for {run.id} yet.
          </p>
        ) : (
          <ol className="flex flex-col gap-2">
            {reasoningSteps.map((step) => (
              <li
                key={step.step}
                className="flex items-start gap-2.5 rounded-lg border border-fluent-border bg-surface-sunken p-2.5"
              >
                <div className="mt-1 shrink-0">
                  <StatusDot
                    tone={step.status === 'done' ? 'success' : 'info'}
                    pulse={step.status === 'active'}
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] text-on-surface-muted">
                      Step {step.step}
                    </span>
                    <Badge tone={step.status === 'done' ? 'success' : 'info'}>
                      {step.status}
                    </Badge>
                  </div>
                  <p className="mt-0.5 text-[12.5px] font-medium leading-snug text-on-surface">
                    {step.title}
                  </p>
                  <p className="mt-1 font-mono text-[10.5px] text-on-surface-muted">
                    {relativeTime(step.ts, now)}
                  </p>
                </div>
              </li>
            ))}
          </ol>
        )}
      </TabPanel>

      {/* TAB 2: CONTRACTS */}
      <TabPanel group="workspace-side" id="contracts" value={tab} className="min-h-0 flex-1 overflow-y-auto p-3">
        {contractsQuery.isLoading ? (
          <div className="flex justify-center p-6">
            <Spinner />
          </div>
        ) : contracts.length === 0 ? (
          <p className="text-[12.5px] text-on-surface-variant">
            No locked contracts are attached to {workpackId}.
          </p>
        ) : (
          <div className="flex flex-col gap-2.5">
            {contracts.map((contract) => (
              <div
                key={contract.id}
                className="flex flex-col gap-2 rounded-lg border border-fluent-border bg-surface-sunken p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <Badge tone="neutral" mono>
                      {contract.kind}
                    </Badge>
                    <Badge tone={contract.locked ? 'success' : 'warning'}>
                      <Icon name={contract.locked ? 'lock' : 'lock_open'} size={12} />
                      <span>{contract.locked ? 'Locked' : 'Unlocked'}</span>
                    </Badge>
                  </div>

                  {contract.locked && (
                    <Tooltip content={unlockCan.allowed ? 'Unlock this contract (audit logged)' : unlockCan.reason}>
                      <span>
                        <Button
                          variant="secondary"
                          size="sm"
                          icon="lock_open"
                          disabled={!unlockCan.allowed}
                          onClick={() => setUnlockTarget(contract)}
                        >
                          Unlock
                        </Button>
                      </span>
                    </Tooltip>
                  )}
                </div>

                <div className="min-w-0">
                  <p className="truncate font-mono text-[12px] font-medium text-on-surface" title={contract.path}>
                    {contract.path}
                  </p>
                  <p className="mt-0.5 font-mono text-[11px] text-on-surface-muted">
                    sha256:{contract.hash.slice(0, 12)}
                  </p>
                </div>

                {!contract.locked && (
                  <div className="rounded border border-fluent-warning/30 bg-fluent-warning-subtle px-2.5 py-1.5 text-[11.5px] text-on-surface">
                    <p className="font-medium text-fluent-warning">
                      Unlocked by {contract.unlockedBy ?? 'Maintainer'}
                      {contract.unlockedAt ? ` · ${relativeTime(contract.unlockedAt, now)}` : ''}
                    </p>
                    {contract.unlockReason && (
                      <p className="mt-0.5 text-on-surface-variant">{contract.unlockReason}</p>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        <UnlockContractDialog
          open={unlockTarget !== null}
          contract={unlockTarget}
          workpackId={workpackId}
          onClose={() => setUnlockTarget(null)}
        />
      </TabPanel>

      {/* TAB 3: RUN LOG */}
      <TabPanel group="workspace-side" id="logs" value={tab} className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 flex-col gap-2 border-b border-fluent-border bg-surface-sunken p-2.5">
          <div className="flex items-center gap-1.5">
            <div className="w-28 shrink-0">
              <Select
                aria-label="Filter log level"
                value={levelFilter}
                onChange={(e) => setLevelFilter(e.target.value as 'all' | LogLevel)}
              >
                <option value="all">All levels</option>
                <option value="agent">Agent</option>
                <option value="info">Info</option>
                <option value="success">Success</option>
                <option value="warn">Warn</option>
                <option value="error">Error</option>
              </Select>
            </div>
            <Input
              aria-label="Filter run logs"
              value={logSearch}
              onChange={(e) => setLogSearch(e.target.value)}
              placeholder="Filter logs…"
            />
          </div>

          <div className="flex items-center justify-between gap-2 text-[11px]">
            <div className="flex items-center gap-1.5">
              {policyViolationCount > 0 && (
                <Badge tone="danger" mono>
                  {policyViolationCount} policy violation{policyViolationCount === 1 ? '' : 's'}
                </Badge>
              )}
              {effectiveCursor && (
                <Button
                  variant="ghost"
                  size="sm"
                  loading={loadingOlder}
                  onClick={() => void handleLoadEarlier()}
                >
                  Load earlier
                </Button>
              )}
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={autoscroll}
              onClick={() => setAutoscroll((v) => !v)}
              className={cx(
                'focus-ring inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors',
                autoscroll ? 'text-fluent-blue-light' : 'text-on-surface-muted hover:text-on-surface',
              )}
            >
              <Icon name="vertical_align_bottom" size={14} />
              <span>Autoscroll</span>
            </button>
          </div>
        </div>

        <div
          ref={logViewportRef}
          className="min-h-0 flex-1 overflow-y-auto p-2.5 font-mono text-[11.5px] leading-[1.5]"
        >
          {!run ? (
            <p className="font-sans text-[12.5px] text-on-surface-variant">
              Select or launch a run to inspect live logs.
            </p>
          ) : logsQuery.isLoading ? (
            <div className="flex justify-center p-6">
              <Spinner />
            </div>
          ) : filteredLogs.length === 0 ? (
            <p className="font-sans text-[12.5px] text-on-surface-variant">
              No log entries match the current filter.
            </p>
          ) : (
            <div className="flex flex-col gap-1.5">
              {filteredLogs.map((entry) => {
                const violation = isPolicyViolation(entry);
                return (
                  <div
                    key={entry.id}
                    className={cx(
                      'rounded border px-2 py-1.5',
                      violation
                        ? 'border-fluent-error/50 bg-fluent-error-subtle'
                        : 'border-fluent-border/60 bg-surface-sunken/80',
                    )}
                  >
                    <div className="flex items-center justify-between gap-2 text-[10.5px]">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <Badge tone={violation ? 'danger' : LEVEL_TONE[entry.level]} mono>
                          {entry.tag}
                        </Badge>
                        {violation && (
                          <span className="font-semibold text-fluent-danger-text">policy.violation</span>
                        )}
                      </div>
                      <span className="shrink-0 text-on-surface-muted">
                        {new Date(entry.ts).toISOString().slice(11, 19)}
                      </span>
                    </div>
                    <p className="mt-1 whitespace-pre-wrap break-words text-on-surface">
                      {entry.message}
                    </p>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </TabPanel>
    </aside>
  );
}
