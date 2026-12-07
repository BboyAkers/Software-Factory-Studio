import { useEffect, useMemo, useState } from 'react';
import type { DiffLine, Run, WorkpackDetail } from '../../../contracts';
import { useLockFile, useSaveFile, useUnlockFile } from '../../../api/mutations';
import { useDiff, useFile, useMe } from '../../../api/queries';
import { useCan } from '../../../app/session';
import {
  Badge,
  Button,
  EmptyState,
  Icon,
  SegmentedControl,
  Spinner,
  StatusDot,
  Tooltip,
  cx,
} from '../../../components/ui';
import { buildSplitRows } from '../diffModel';
import { highlightDiffLines, languageForPath } from '../highlight';
import { CodeEditor } from './CodeEditor';

export interface DiffEditorPaneProps {
  workpack: WorkpackDetail;
  run: Run | null;
  selectedFile: string | null;
  onSelectFile: (path: string) => void;
}

type DiffMode = 'unified' | 'split';

function basenameOf(path: string): string {
  const parts = path.split('/');
  return parts[parts.length - 1] ?? path;
}

function UnifiedDiffView({
  lines,
  filePath,
}: {
  lines: readonly DiffLine[];
  filePath: string | null;
}) {
  const highlighted = useMemo(() => highlightDiffLines(lines, filePath), [lines, filePath]);

  if (lines.length === 0) {
    return (
      <div className="p-6 text-center text-[13px] text-on-surface-variant">
        No changes recorded for this file yet.
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto font-mono text-[12px] leading-[1.55]">
      <table className="w-full border-collapse">
        <tbody>
          {lines.map((line, idx) => {
            if (line.type === 'hunk') {
              return (
                <tr key={idx} className="bg-fluent-blue/10 text-fluent-blue-light">
                  <td colSpan={3} className="border-y border-fluent-border px-3 py-1 text-[11px] font-semibold">
                    {line.text}
                  </td>
                </tr>
              );
            }
            const rowClass =
              line.type === 'added'
                ? 'bg-fluent-success/10 text-on-surface'
                : line.type === 'removed'
                  ? 'bg-fluent-error/12 text-on-surface'
                  : 'text-on-surface-variant';
            const prefix = line.type === 'added' ? '+' : line.type === 'removed' ? '−' : ' ';
            const prefixClass =
              line.type === 'added'
                ? 'text-fluent-success'
                : line.type === 'removed'
                  ? 'text-fluent-danger-text'
                  : 'text-on-surface-muted';
            const html = highlighted.get(line);

            return (
              <tr key={idx} className={rowClass}>
                <td className="w-11 select-none border-r border-fluent-border/60 px-2 text-right tabular-nums text-on-surface-muted">
                  {line.oldNumber ?? ''}
                </td>
                <td className="w-11 select-none border-r border-fluent-border/60 px-2 text-right tabular-nums text-on-surface-muted">
                  {line.newNumber ?? ''}
                </td>
                <td className="px-3 whitespace-pre">
                  <span className={cx('mr-2 inline-block w-3 select-none', prefixClass)}>{prefix}</span>
                  {html !== undefined ? (
                    <span className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
                  ) : (
                    <span>{line.text}</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function SplitDiffView({
  lines,
  filePath,
}: {
  lines: readonly DiffLine[];
  filePath: string | null;
}) {
  const rows = useMemo(() => buildSplitRows(lines), [lines]);
  const highlighted = useMemo(() => highlightDiffLines(lines, filePath), [lines, filePath]);

  if (rows.length === 0) {
    return (
      <div className="p-6 text-center text-[13px] text-on-surface-variant">
        No changes recorded for this file yet.
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto font-mono text-[12px] leading-[1.55]">
      <table className="w-full table-fixed border-collapse">
        <colgroup>
          <col className="w-11" />
          <col className="w-[calc(50%-2.75rem)]" />
          <col className="w-11" />
          <col className="w-[calc(50%-2.75rem)]" />
        </colgroup>
        <tbody>
          {rows.map((row, idx) => {
            if (row.kind === 'hunk') {
              return (
                <tr key={idx} className="bg-fluent-blue/10 text-fluent-blue-light">
                  <td colSpan={4} className="border-y border-fluent-border px-3 py-1 text-[11px] font-semibold">
                    {row.text}
                  </td>
                </tr>
              );
            }

            const leftRemoved = row.left?.type === 'removed';
            const rightAdded = row.right?.type === 'added';
            const leftHtml = row.left ? highlighted.get(row.left) : undefined;
            const rightHtml = row.right ? highlighted.get(row.right) : undefined;

            return (
              <tr key={idx}>
                {/* Left (Old) */}
                <td
                  className={cx(
                    'select-none border-r border-fluent-border/60 px-2 text-right tabular-nums text-on-surface-muted',
                    leftRemoved ? 'bg-fluent-error/15' : !row.left ? 'bg-white/2' : '',
                  )}
                >
                  {row.left?.oldNumber ?? ''}
                </td>
                <td
                  className={cx(
                    'overflow-x-hidden border-r border-fluent-border px-2.5 whitespace-pre-wrap break-all',
                    leftRemoved
                      ? 'bg-fluent-error/12 text-on-surface'
                      : !row.left
                        ? 'bg-white/2'
                        : 'text-on-surface-variant',
                  )}
                >
                  {row.left ? (
                    <>
                      <span
                        className={cx(
                          'mr-1.5 inline-block w-2.5 select-none',
                          leftRemoved ? 'text-fluent-danger-text' : 'text-on-surface-muted',
                        )}
                      >
                        {leftRemoved ? '−' : ' '}
                      </span>
                      {leftHtml !== undefined ? (
                        <span className="hljs" dangerouslySetInnerHTML={{ __html: leftHtml }} />
                      ) : (
                        row.left.text
                      )}
                    </>
                  ) : null}
                </td>

                {/* Right (New) */}
                <td
                  className={cx(
                    'select-none border-r border-fluent-border/60 px-2 text-right tabular-nums text-on-surface-muted',
                    rightAdded ? 'bg-fluent-success/15' : !row.right ? 'bg-white/2' : '',
                  )}
                >
                  {row.right?.newNumber ?? ''}
                </td>
                <td
                  className={cx(
                    'overflow-x-hidden px-2.5 whitespace-pre-wrap break-all',
                    rightAdded
                      ? 'bg-fluent-success/10 text-on-surface'
                      : !row.right
                        ? 'bg-white/2'
                        : 'text-on-surface-variant',
                  )}
                >
                  {row.right ? (
                    <>
                      <span
                        className={cx(
                          'mr-1.5 inline-block w-2.5 select-none',
                          rightAdded ? 'text-fluent-success' : 'text-on-surface-muted',
                        )}
                      >
                        {rightAdded ? '+' : ' '}
                      </span>
                      {rightHtml !== undefined ? (
                        <span className="hljs" dangerouslySetInnerHTML={{ __html: rightHtml }} />
                      ) : (
                        row.right.text
                      )}
                    </>
                  ) : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function DiffEditorPane({
  workpack: wp,
  run,
  selectedFile,
  onSelectFile,
}: DiffEditorPaneProps) {
  const [diffMode, setDiffMode] = useState<DiffMode>('unified');
  const [followAgent, setFollowAgent] = useState(true);
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [draft, setDraft] = useState<string>('');
  const [draftPath, setDraftPath] = useState<string | null>(null);

  const meQuery = useMe();
  const editCan = useCan('editor.write');
  const diffQuery = useDiff(wp.id, selectedFile);
  const files = diffQuery.data?.files ?? [];

  const activePath =
    selectedFile && files.some((f) => f.path === selectedFile)
      ? selectedFile
      : (diffQuery.data?.file?.path ?? files[0]?.path ?? null);

  const activeFileMeta = files.find((f) => f.path === activePath) ?? null;
  const runActive = Boolean(run && !run.endedAt);
  const currentUserName = meQuery.data?.name ?? '';
  const isLockedByMe = Boolean(activeFileMeta?.locked && activeFileMeta.lockedBy === currentUserName);
  const isLockedByOther = Boolean(activeFileMeta?.locked && activeFileMeta.lockedBy && activeFileMeta.lockedBy !== currentUserName);

  const isEditingCurrent = Boolean(editingPath && editingPath === activePath && runActive && isLockedByMe);
  const fileContentQuery = useFile(wp.id, isEditingCurrent ? activePath : null);

  const lockMutation = useLockFile();
  const unlockMutation = useUnlockFile();
  const saveMutation = useSaveFile();

  // Follow agent: automatically switch to whichever file the agent is actively writing
  useEffect(() => {
    if (!followAgent || isEditingCurrent) return;
    const writing = files.find((f) => f.writing);
    if (writing && writing.path !== activePath) {
      onSelectFile(writing.path);
    }
  }, [followAgent, isEditingCurrent, files, activePath, onSelectFile]);

  // Hydrate editor draft when file content arrives for the locked file
  useEffect(() => {
    if (isEditingCurrent && fileContentQuery.data && draftPath !== fileContentQuery.data.path) {
      setDraft(fileContentQuery.data.content);
      setDraftPath(fileContentQuery.data.path);
    }
  }, [isEditingCurrent, fileContentQuery.data, draftPath]);

  // Exit edit mode if the run ends
  useEffect(() => {
    if (!runActive && editingPath) {
      setEditingPath(null);
      setDraftPath(null);
    }
  }, [runActive, editingPath]);

  const handleStartEdit = () => {
    if (!activePath || !run || !runActive || !editCan.allowed || isLockedByOther) return;
    if (isLockedByMe) {
      setEditingPath(activePath);
      setDraftPath(null);
      return;
    }
    lockMutation.mutate(
      { runId: run.id, workpackId: wp.id, path: activePath },
      {
        onSuccess: () => {
          setEditingPath(activePath);
          setDraftPath(null);
        },
      },
    );
  };

  const handleSave = () => {
    if (!activePath) return;
    saveMutation.mutate({ workpackId: wp.id, path: activePath, content: draft });
  };

  const handleDiscard = () => {
    if (fileContentQuery.data) {
      setDraft(fileContentQuery.data.content);
    }
  };

  const handleReleaseLock = () => {
    if (!activePath || !run) return;
    unlockMutation.mutate(
      { runId: run.id, workpackId: wp.id, path: activePath },
      {
        onSuccess: () => {
          setEditingPath(null);
          setDraftPath(null);
        },
      },
    );
  };

  const editDisabledReason = !editCan.allowed
    ? editCan.reason
    : !runActive
      ? 'Run has ended — locks apply to active runs'
      : isLockedByOther
        ? `Locked by ${activeFileMeta?.lockedBy}`
        : undefined;

  const isDirty = Boolean(fileContentQuery.data && draft !== fileContentQuery.data.content);

  return (
    <section className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface-base">
      {/* Top File Tabs + Diff Controls */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-fluent-border bg-surface-card px-2 py-1.5">
        <div
          role="tablist"
          aria-label="Changed files"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pb-0.5"
        >
          {files.map((file) => {
            const selected = file.path === activePath;
            return (
              <Tooltip key={file.path} content={file.path}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => {
                    if (file.path !== activePath) {
                      setFollowAgent(false);
                      onSelectFile(file.path);
                    }
                  }}
                  className={cx(
                    'focus-ring inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] transition-colors',
                    selected
                      ? 'border-fluent-border-high bg-white/10 font-medium text-on-surface'
                      : 'border-transparent text-on-surface-variant hover:bg-white/5 hover:text-on-surface',
                  )}
                >
                  {file.writing && <StatusDot tone="info" pulse />}
                  {file.locked && (
                    <Icon
                      name="lock"
                      size={13}
                      className="text-fluent-warning"
                    />
                  )}
                  <span className="font-mono">{basenameOf(file.path)}</span>
                  <span className="font-mono text-[11px] text-fluent-success">+{file.additions}</span>
                  <span className="font-mono text-[11px] text-fluent-danger-text">−{file.deletions}</span>
                </button>
              </Tooltip>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {!isEditingCurrent && (
            <>
              <SegmentedControl<DiffMode>
                label="Diff layout"
                size="sm"
                value={diffMode}
                onChange={setDiffMode}
                options={[
                  { value: 'unified', label: 'Unified' },
                  { value: 'split', label: 'Split' },
                ]}
              />

              <Tooltip content="Automatically select whichever file the agent is currently writing">
                <button
                  type="button"
                  role="switch"
                  aria-checked={followAgent}
                  onClick={() => setFollowAgent((v) => !v)}
                  className={cx(
                    'focus-ring inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-[12px] font-medium transition-colors',
                    followAgent
                      ? 'border-primary/50 bg-fluent-blue/15 text-fluent-blue-light'
                      : 'border-fluent-border bg-white/4 text-on-surface-variant hover:text-on-surface',
                  )}
                >
                  <Icon name="my_location" size={14} />
                  <span className="hidden sm:inline">Follow agent</span>
                </button>
              </Tooltip>

              <Tooltip content={editDisabledReason ?? 'Acquire human lock and edit this file'}>
                <span>
                  <Button
                    variant={isLockedByMe ? 'primary' : 'secondary'}
                    size="sm"
                    icon={isLockedByMe ? 'edit' : 'lock'}
                    loading={lockMutation.isPending}
                    disabled={!activePath || Boolean(editDisabledReason) || lockMutation.isPending}
                    onClick={handleStartEdit}
                  >
                    {isLockedByMe ? 'Resume edit' : 'Edit'}
                  </Button>
                </span>
              </Tooltip>
            </>
          )}

          {isEditingCurrent && (
            <Button
              variant="ghost"
              size="sm"
              icon="difference"
              onClick={() => setEditingPath(null)}
            >
              View diff
            </Button>
          )}
        </div>
      </div>

      {/* Sub-bar showing full path, language badge, and lock notice when not actively in CodeEditor */}
      {activePath && !isEditingCurrent && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-fluent-border bg-surface-sunken px-3 py-1 text-[11px]">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate font-mono text-on-surface-variant">{activePath}</span>
            <Badge tone="neutral" mono>
              {languageForPath(activePath)}
            </Badge>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {activeFileMeta?.writing && <Badge tone="info">Agent writing…</Badge>}
            {isLockedByMe && (
              <Badge tone="warning">
                Locked by you · Agent writes blocked
              </Badge>
            )}
            {isLockedByOther && (
              <Badge tone="warning">
                Locked by {activeFileMeta?.lockedBy}
              </Badge>
            )}
          </div>
        </div>
      )}

      {/* Main Content Area: Diff or CodeEditor */}
      {diffQuery.isLoading ? (
        <div className="flex flex-1 items-center justify-center p-10">
          <Spinner />
        </div>
      ) : files.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-8">
          <EmptyState
            icon="description"
            title="No files modified yet"
            description="Target file diffs will stream here as soon as CodeCraft starts synthesizing this workpack."
          />
        </div>
      ) : isEditingCurrent && activePath ? (
        fileContentQuery.isLoading && draftPath !== activePath ? (
          <div className="flex flex-1 items-center justify-center p-10">
            <Spinner />
          </div>
        ) : (
          <CodeEditor
            path={activePath}
            value={draft}
            dirty={isDirty}
            saving={saveMutation.isPending}
            releasing={unlockMutation.isPending}
            onChange={setDraft}
            onSave={handleSave}
            onDiscard={handleDiscard}
            onReleaseLock={handleReleaseLock}
          />
        )
      ) : diffMode === 'split' ? (
        <SplitDiffView lines={diffQuery.data?.file?.lines ?? []} filePath={activePath} />
      ) : (
        <UnifiedDiffView lines={diffQuery.data?.file?.lines ?? []} filePath={activePath} />
      )}
    </section>
  );
}
