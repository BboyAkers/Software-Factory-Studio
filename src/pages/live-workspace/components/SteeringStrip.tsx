import { useState, type FormEvent } from 'react';
import type { HintKind, Run, SteeringSuggestion } from '../../../contracts';
import {
  useApproveSuggestion,
  useInject,
  useRejectSuggestion,
  useSuggest,
} from '../../../api/mutations';
import { useSteering } from '../../../api/queries';
import { useCan } from '../../../app/session';
import { useNow } from '../../../app/useNow';
import { relativeTime } from '../../../domain/format';
import {
  Badge,
  Button,
  Icon,
  Input,
  Popover,
  Select,
  Tooltip,
} from '../../../components/ui';
import { hintDeliveryBadge } from '../diffModel';

export interface SteeringStripProps {
  run: Run | null;
}

const MAX_LEN = 1000;

function SuggestionRow({
  suggestion,
  runId,
  canApprove,
  canVeto,
  now,
}: {
  suggestion: SteeringSuggestion;
  runId: string;
  canApprove: boolean;
  canVeto: boolean;
  now: number;
}) {
  const [kind, setKind] = useState<HintKind>(suggestion.kind === 'veto' && !canVeto ? 'hint' : suggestion.kind);
  const [rejectReason, setRejectReason] = useState('');
  const [showReject, setShowReject] = useState(false);

  const approveMutation = useApproveSuggestion();
  const rejectMutation = useRejectSuggestion();

  return (
    <div className="flex flex-col gap-2 border-b border-fluent-border pb-3 last:border-b-0 last:pb-0">
      <div className="flex items-center justify-between gap-2 text-[11px] text-on-surface-variant">
        <span className="font-medium text-on-surface">{suggestion.authorName}</span>
        <span>{relativeTime(suggestion.createdAt, now)}</span>
      </div>
      <p className="text-[12px] leading-relaxed text-on-surface">{suggestion.text}</p>

      {canApprove ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <div className="w-32">
              <Select
                aria-label="Approval kind"
                value={kind}
                onChange={(e) => setKind(e.target.value as HintKind)}
              >
                <option value="hint">Hint</option>
                <option value="constraint">Constraint</option>
                <option value="veto" disabled={!canVeto}>
                  Veto {!canVeto ? '(Maintainer)' : ''}
                </option>
              </Select>
            </div>
            <Button
              variant="primary"
              size="sm"
              loading={approveMutation.isPending}
              onClick={() => approveMutation.mutate({ runId, suggestionId: suggestion.id, kind })}
            >
              Approve
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setShowReject((v) => !v)}
            >
              Reject
            </Button>
          </div>

          {showReject && (
            <div className="flex items-center gap-1.5">
              <Input
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                placeholder="Optional rejection reason…"
                maxLength={300}
              />
              <Button
                variant="danger"
                size="sm"
                loading={rejectMutation.isPending}
                onClick={() =>
                  rejectMutation.mutate({
                    runId,
                    suggestionId: suggestion.id,
                    reason: rejectReason.trim() || undefined,
                  })
                }
              >
                Confirm
              </Button>
            </div>
          )}
        </div>
      ) : (
        <Badge tone="warning">Pending engineer approval</Badge>
      )}
    </div>
  );
}

export function SteeringStrip({ run }: SteeringStripProps) {
  const now = useNow();
  const [text, setText] = useState('');
  const [kind, setKind] = useState<HintKind>('hint');
  const [validationError, setValidationError] = useState<string | null>(null);

  const injectCan = useCan('steering.inject');
  const approveCan = useCan('steering.approve');
  const vetoCan = useCan('steering.veto');
  const suggestCan = useCan('steering.suggest');

  const steeringQuery = useSteering(run?.id ?? null);
  const suggestMutation = useSuggest();
  const injectMutation = useInject();

  const runActive = Boolean(run && !run.endedAt);
  const isEngineer = injectCan.allowed;
  const submitting = suggestMutation.isPending || injectMutation.isPending;

  const recentHints = (steeringQuery.data?.hints ?? []).slice(-3).reverse();
  const pendingSuggestions = (steeringQuery.data?.suggestions ?? []).filter((s) => s.status === 'pending');
  const nextTurnInSec = steeringQuery.data?.nextTurnInSec ?? null;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!run || !runActive) return;
    const trimmed = text.trim();
    if (trimmed.length < 3) {
      setValidationError('Enter at least 3 characters.');
      return;
    }
    if (trimmed.length > MAX_LEN) {
      setValidationError(`Maximum ${MAX_LEN} characters.`);
      return;
    }
    setValidationError(null);

    if (isEngineer) {
      injectMutation.mutate(
        { runId: run.id, text: trimmed, kind },
        {
          onSuccess: () => setText(''),
          onError: (err) => setValidationError(err.message),
        },
      );
    } else {
      suggestMutation.mutate(
        { runId: run.id, text: trimmed },
        {
          onSuccess: () => setText(''),
          onError: (err) => setValidationError(err.message),
        },
      );
    }
  };

  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-b border-fluent-border bg-surface-sunken px-4 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <form onSubmit={handleSubmit} className="flex min-w-[260px] flex-1 items-center gap-2">
          <Icon name="campaign" size={16} className="shrink-0 text-on-surface-variant" />

          {isEngineer && (
            <div className="w-32 shrink-0">
              <Select
                aria-label="Steering kind"
                value={kind}
                onChange={(e) => setKind(e.target.value as HintKind)}
                disabled={!runActive}
              >
                <option value="hint">Hint</option>
                <option value="constraint">Constraint</option>
                <option value="veto" disabled={!vetoCan.allowed}>
                  Veto {!vetoCan.allowed ? '(Maintainer)' : ''}
                </option>
              </Select>
            </div>
          )}

          <div className="relative min-w-0 flex-1">
            <Input
              aria-label={isEngineer ? 'Steering hint' : 'Steering suggestion'}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                if (validationError) setValidationError(null);
              }}
              maxLength={MAX_LEN}
              disabled={!runActive || (!isEngineer && !suggestCan.allowed)}
              placeholder={
                !run
                  ? 'Select or start a run to steer the agent…'
                  : !runActive
                    ? 'Run has ended — steering is only available on active runs.'
                    : isEngineer
                      ? 'Steer this agent at its next turn boundary…'
                      : 'Suggest steering for an engineer to approve…'
              }
            />
            {text.length > 800 && (
              <span className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 font-mono text-[10px] text-on-surface-muted">
                {text.length}/{MAX_LEN}
              </span>
            )}
          </div>

          <Button
            type="submit"
            variant={isEngineer ? 'primary' : 'secondary'}
            size="sm"
            loading={submitting}
            disabled={!runActive || text.trim().length < 3 || submitting}
          >
            {isEngineer ? 'Inject' : 'Suggest'}
          </Button>
        </form>

        {/* Inline pending suggestions popover */}
        {run && pendingSuggestions.length > 0 && (
          <Popover
            align="end"
            label="Pending steering suggestions"
            className="w-96 p-3"
            trigger={(props) => (
              <button
                {...props}
                type="button"
                className="focus-ring inline-flex h-7 items-center gap-1.5 rounded-full border border-fluent-warning/40 bg-fluent-warning-subtle px-2.5 text-[11px] font-medium text-fluent-warning hover:brightness-110"
              >
                <Icon name="pending_actions" size={14} />
                <span>{pendingSuggestions.length} pending</span>
              </button>
            )}
          >
            {() => (
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between">
                  <span className="text-[12px] font-semibold text-on-surface">
                    Pending suggestions ({pendingSuggestions.length})
                  </span>
                  <span className="text-[11px] text-on-surface-muted">
                    {approveCan.allowed ? 'Engineer review' : 'Read-only'}
                  </span>
                </div>
                <div className="max-h-72 space-y-3 overflow-y-auto pr-1">
                  {pendingSuggestions.map((s) => (
                    <SuggestionRow
                      key={s.id}
                      suggestion={s}
                      runId={run.id}
                      canApprove={approveCan.allowed}
                      canVeto={vetoCan.allowed}
                      now={now}
                    />
                  ))}
                </div>
              </div>
            )}
          </Popover>
        )}

        {/* Last 3 hints with live state pills */}
        {recentHints.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {recentHints.map((hint) => {
              const pill = hintDeliveryBadge(hint, nextTurnInSec);
              return (
                <Tooltip
                  key={hint.id}
                  content={`${hint.authorName} (${hint.kind}): ${hint.text}`}
                >
                  <div className="inline-flex max-w-[230px] items-center gap-1.5 rounded-md border border-fluent-border bg-surface-card px-2 py-1 text-[11px]">
                    <Badge tone={pill.tone}>{pill.label}</Badge>
                    <span className="truncate text-on-surface-variant">{hint.text}</span>
                  </div>
                </Tooltip>
              );
            })}
          </div>
        )}
      </div>

      {validationError && (
        <p role="alert" className="text-[11px] text-fluent-danger-text">
          {validationError}
        </p>
      )}
    </div>
  );
}
