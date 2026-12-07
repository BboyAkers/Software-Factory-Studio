import { useMemo, useRef, type KeyboardEvent } from 'react';
import { Badge, Button, Icon, Kbd } from '../../../components/ui';
import { highlightCode, languageForPath } from '../highlight';

export interface CodeEditorProps {
  path: string;
  value: string;
  dirty: boolean;
  saving: boolean;
  releasing: boolean;
  onChange: (next: string) => void;
  onSave: () => void;
  onDiscard: () => void;
  onReleaseLock: () => void;
}

export function CodeEditor({
  path,
  value,
  dirty,
  saving,
  releasing,
  onChange,
  onSave,
  onDiscard,
  onReleaseLock,
}: CodeEditorProps) {
  const gutterRef = useRef<HTMLDivElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const lineCount = Math.max(1, value.split('\n').length);
  const language = languageForPath(path);
  const highlightedHtml = useMemo(
    () => `${highlightCode(value, path)}${value.endsWith('\n') ? '\n ' : ''}`,
    [value, path],
  );

  const handleScroll = () => {
    const ta = textareaRef.current;
    if (!ta) return;
    if (gutterRef.current) gutterRef.current.scrollTop = ta.scrollTop;
    if (preRef.current) {
      preRef.current.scrollTop = ta.scrollTop;
      preRef.current.scrollLeft = ta.scrollLeft;
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (dirty && !saving) onSave();
      return;
    }

    if (e.key === 'Tab') {
      e.preventDefault();
      const el = e.currentTarget;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const next = `${value.slice(0, start)}  ${value.slice(end)}`;
      onChange(next);
      requestAnimationFrame(() => {
        if (textareaRef.current) {
          textareaRef.current.selectionStart = start + 2;
          textareaRef.current.selectionEnd = start + 2;
        }
      });
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-surface-sunken">
      {/* Human lock banner */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-fluent-warning/30 bg-fluent-warning-subtle px-3 py-2 text-[12px]">
        <div className="flex items-center gap-2 min-w-0">
          <Icon name="lock" size={15} className="shrink-0 text-fluent-warning" />
          <span className="text-on-surface">
            <strong>Locked by you.</strong> Agent writes to this file are blocked until the run ends or you release it.
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {dirty && <Badge tone="warning">Unsaved</Badge>}
          <Button
            variant="ghost"
            size="sm"
            disabled={!dirty || saving}
            onClick={onDiscard}
          >
            Discard
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon="save"
            loading={saving}
            disabled={!dirty || saving}
            onClick={onSave}
          >
            Save
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon="lock_open"
            loading={releasing}
            disabled={saving || releasing}
            onClick={onReleaseLock}
          >
            Release lock
          </Button>
        </div>
      </div>

      {/* File sub-header */}
      <div className="flex items-center justify-between border-b border-fluent-border bg-surface-card px-3 py-1 text-[11px] text-on-surface-muted">
        <div className="flex items-center gap-2 min-w-0">
          <span className="truncate font-mono text-on-surface-variant">{path}</span>
          <Badge tone="neutral" mono>
            {language}
          </Badge>
        </div>
        <span className="flex shrink-0 items-center gap-1.5">
          <span>{lineCount} lines</span>
          <span>·</span>
          <Kbd>⌘S</Kbd>
          <span>save</span>
        </span>
      </div>

      {/* Monospaced editor with synchronized line numbers and highlight.js syntax underlay */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden font-mono text-[12.5px] leading-[1.6]">
        <div
          ref={gutterRef}
          aria-hidden="true"
          className="w-12 shrink-0 select-none overflow-hidden border-r border-fluent-border bg-surface-card/60 py-3 pr-2.5 text-right tabular-nums text-on-surface-muted"
        >
          {Array.from({ length: lineCount }, (_, idx) => (
            <div key={idx}>{idx + 1}</div>
          ))}
        </div>

        <div className="relative min-h-0 flex-1 overflow-hidden">
          <pre
            ref={preRef}
            aria-hidden="true"
            className="hljs pointer-events-none absolute inset-0 m-0 overflow-hidden px-3 py-3 font-mono text-[12.5px] leading-[1.6] whitespace-pre"
            // highlight.js escapes all HTML entities in source text and emits only <span class="hljs-*"> tokens
            dangerouslySetInnerHTML={{ __html: highlightedHtml }}
          />
          <textarea
            ref={textareaRef}
            aria-label={`Editor for ${path}`}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onScroll={handleScroll}
            onKeyDown={handleKeyDown}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            className="relative z-10 h-full w-full resize-none overflow-auto bg-transparent px-3 py-3 font-mono text-[12.5px] leading-[1.6] text-transparent caret-on-surface selection:bg-fluent-blue/35 outline-none whitespace-pre"
          />
        </div>
      </div>
    </div>
  );
}
