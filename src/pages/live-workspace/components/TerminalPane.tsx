import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTerminal } from '../../../api/terminal';
import { useCan } from '../../../app/session';
import { checkCommand, MAX_COMMAND_LENGTH } from '../../../domain/terminalPolicy';
import {
  Badge,
  Button,
  Icon,
  IconButton,
  StatusDot,
  Tooltip,
  cx,
  type Tone,
} from '../../../components/ui';

export interface TerminalPaneProps {
  runId: string | null;
  collapsed: boolean;
  onToggleCollapse: () => void;
}

const QUICK_COMMANDS = [
  'git status',
  'git diff --stat',
  'tsc --noEmit',
  'vitest run',
  'logs --tail 25',
  'ls',
] as const;

export function TerminalPane({ runId, collapsed, onToggleCollapse }: TerminalPaneProps) {
  const terminal = useTerminal(runId);
  const execCan = useCan('terminal.exec');

  const [input, setInput] = useState('');
  const [clientError, setClientError] = useState<{ rule: string; message: string } | null>(null);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState<number>(-1);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to latest terminal output
  useEffect(() => {
    if (!collapsed && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [terminal.lines.length, collapsed]);

  const statusTone: Tone =
    !runId
      ? 'neutral'
      : terminal.status === 'open'
        ? 'success'
        : terminal.status === 'connecting'
          ? 'info'
          : 'warning';

  const statusLabel = !runId
    ? 'No run'
    : terminal.status === 'open'
      ? 'Connected'
      : terminal.status === 'connecting'
        ? 'Connecting…'
        : terminal.status === 'closed'
          ? 'Reconnecting…'
          : 'Idle';

  const serverAllowsWrite = terminal.ready ? terminal.ready.canWrite && terminal.ready.runActive : execCan.allowed;
  const canType = Boolean(runId && terminal.status === 'open' && execCan.allowed && serverAllowsWrite);

  const disabledReason = !runId
    ? 'Select or launch a run to attach the sandbox terminal.'
    : !execCan.allowed
      ? execCan.reason ?? 'Requires Engineer'
      : terminal.ready && !terminal.ready.runActive
        ? 'The run has ended, so its sandbox is gone.'
        : terminal.status !== 'open'
          ? 'Waiting for WebSocket connection…'
          : undefined;

  const submitCommand = (rawCommand: string) => {
    if (!canType || terminal.running) return;
    const check = checkCommand(rawCommand);
    if (!check.ok) {
      setClientError({ rule: check.rule, message: check.message });
      return;
    }
    setClientError(null);
    setHistory((prev) => [check.normalized, ...prev.filter((c) => c !== check.normalized)].slice(0, 40));
    setHistoryIdx(-1);
    setInput('');
    terminal.send(check.normalized);
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    submitCommand(input);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp' && history.length > 0) {
      e.preventDefault();
      const nextIdx = Math.min(history.length - 1, historyIdx + 1);
      setHistoryIdx(nextIdx);
      setInput(history[nextIdx] ?? '');
      setClientError(null);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (historyIdx <= 0) {
        setHistoryIdx(-1);
        setInput('');
      } else {
        const nextIdx = historyIdx - 1;
        setHistoryIdx(nextIdx);
        setInput(history[nextIdx] ?? '');
      }
      setClientError(null);
    }
  };

  return (
    <section
      aria-label="Sandbox terminal"
      className="flex min-h-0 flex-1 flex-col overflow-hidden border-t border-fluent-border bg-[#0c0e14]"
    >
      {/* Terminal Header Bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-fluent-border bg-surface-card px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <Icon name="terminal" size={15} className="shrink-0 text-on-surface-variant" />
          <span className="text-[12px] font-semibold text-on-surface">Sandbox Terminal</span>

          <div className="inline-flex items-center gap-1.5 rounded-full border border-fluent-border bg-surface-sunken px-2 py-0.5 text-[11px] text-on-surface-variant">
            <StatusDot tone={statusTone} pulse={terminal.status === 'connecting'} />
            <span>{statusLabel}</span>
          </div>

          {terminal.ready && (
            <span className="hidden md:inline truncate font-mono text-[11px] text-on-surface-muted">
              {terminal.ready.cwd} ({terminal.ready.branch})
            </span>
          )}

          {terminal.lastExit && (
            <Badge tone={terminal.lastExit.code === 0 ? 'success' : 'danger'} mono>
              exit {terminal.lastExit.code}
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!collapsed && canType && (
            <div className="hidden lg:flex items-center gap-1 mr-1">
              {QUICK_COMMANDS.map((cmd) => (
                <button
                  key={cmd}
                  type="button"
                  disabled={terminal.running}
                  onClick={() => submitCommand(cmd)}
                  className="focus-ring rounded border border-fluent-border bg-white/4 px-1.5 py-0.5 font-mono text-[10.5px] text-on-surface-variant hover:bg-white/10 hover:text-on-surface disabled:opacity-40 transition-colors"
                >
                  {cmd}
                </button>
              ))}
            </div>
          )}

          <IconButton
            icon={collapsed ? 'expand_less' : 'expand_more'}
            label={collapsed ? 'Expand terminal' : 'Collapse terminal'}
            onClick={onToggleCollapse}
            className="size-6 text-on-surface-variant hover:text-on-surface"
          />
        </div>
      </div>

      {!collapsed && (
        <>
          {/* Terminal Scrollback */}
          <div
            ref={scrollRef}
            className="min-h-0 flex-1 overflow-y-auto px-3 py-2 font-mono text-[12px] leading-[1.55]"
          >
            {terminal.lines.length === 0 ? (
              <div className="text-on-surface-muted">
                {runId
                  ? 'Read-only sandbox attached. Allowed commands: vitest, git diff|status|log, tsc --noEmit, ls, cat, logs.'
                  : 'Attach to a run to stream sandbox terminal output.'}
              </div>
            ) : (
              terminal.lines.map((line) => (
                <div
                  key={line.id}
                  className={cx(
                    'whitespace-pre-wrap break-words',
                    line.stream === 'command' && 'mt-1 font-semibold text-fluent-blue-light',
                    line.stream === 'stdout' && 'text-on-surface',
                    line.stream === 'stderr' && 'text-fluent-danger-text',
                    line.stream === 'system' && 'italic text-on-surface-muted',
                  )}
                >
                  {line.text}
                </div>
              ))
            )}
          </div>

          {/* Client-side or server-side command rejection */}
          {(clientError || terminal.rejection) && (
            <div
              role="alert"
              className="flex shrink-0 items-center justify-between gap-2 border-t border-fluent-error/30 bg-fluent-error-subtle px-3 py-1.5 text-[11.5px] text-fluent-danger-text"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <Icon name="block" size={14} className="shrink-0" />
                <span className="truncate">
                  <strong className="font-mono">
                    {clientError ? clientError.rule : (terminal.rejection?.rule ?? terminal.rejection?.code)}
                  </strong>
                  : {clientError ? clientError.message : terminal.rejection?.message}
                </span>
              </div>
              {clientError && (
                <button
                  type="button"
                  onClick={() => setClientError(null)}
                  className="shrink-0 text-[11px] underline hover:no-underline"
                >
                  Dismiss
                </button>
              )}
            </div>
          )}

          {/* Command Input Bar */}
          <form
            onSubmit={handleSubmit}
            className="flex shrink-0 items-center gap-2 border-t border-fluent-border bg-surface-card/70 px-3 py-1.5"
          >
            <span className="select-none font-mono text-[12px] font-semibold text-fluent-blue-light">
              $
            </span>
            <Tooltip content={disabledReason}>
              <div className="min-w-0 flex-1">
                <input
                  type="text"
                  aria-label="Terminal command"
                  value={input}
                  onChange={(e) => {
                    setInput(e.target.value);
                    if (clientError) setClientError(null);
                  }}
                  onKeyDown={handleKeyDown}
                  maxLength={MAX_COMMAND_LENGTH}
                  disabled={!canType || terminal.running}
                  placeholder={
                    disabledReason ??
                    'Run read-only command (git status, git diff, tsc --noEmit, vitest run, ls, cat, logs)…'
                  }
                  className="w-full bg-transparent font-mono text-[12px] text-on-surface placeholder:text-on-surface-muted outline-none disabled:cursor-not-allowed disabled:opacity-50"
                />
              </div>
            </Tooltip>

            <Button
              type="submit"
              variant="secondary"
              size="sm"
              loading={terminal.running}
              disabled={!canType || terminal.running || input.trim().length === 0}
            >
              Run
            </Button>
          </form>
        </>
      )}
    </section>
  );
}
