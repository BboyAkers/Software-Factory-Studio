import type { DiffLine, SteeringHint } from '../../contracts';
import type { Tone } from '../../components/ui';

export type SplitDiffRow =
  | { kind: 'hunk'; text: string }
  | { kind: 'pair'; left: DiffLine | null; right: DiffLine | null };

/**
 * Converts unified diff lines into side-by-side split rows, pairing adjacent
 * removed/added blocks line-for-line while keeping hunks full-width.
 */
export function buildSplitRows(lines: readonly DiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.type === 'hunk') {
      rows.push({ kind: 'hunk', text: line.text });
      i += 1;
      continue;
    }
    if (line.type === 'context') {
      rows.push({ kind: 'pair', left: line, right: line });
      i += 1;
      continue;
    }

    const removed: DiffLine[] = [];
    while (i < lines.length && lines[i]!.type === 'removed') {
      removed.push(lines[i]!);
      i += 1;
    }
    const added: DiffLine[] = [];
    while (i < lines.length && lines[i]!.type === 'added') {
      added.push(lines[i]!);
      i += 1;
    }

    const span = Math.max(removed.length, added.length);
    for (let k = 0; k < span; k++) {
      rows.push({
        kind: 'pair',
        left: removed[k] ?? null,
        right: added[k] ?? null,
      });
    }
  }

  return rows;
}

export interface HintPillInfo {
  label: string;
  tone: Tone;
}

export function hintDeliveryBadge(hint: SteeringHint, nextTurnInSec: number | null): HintPillInfo {
  if (hint.acknowledgedAt) {
    return { label: 'Acknowledged', tone: 'success' };
  }
  if (hint.deliveredAt) {
    if (hint.turnsSinceDelivery >= 2) {
      return { label: 'ack missed', tone: 'warning' };
    }
    return { label: 'Delivered', tone: 'info' };
  }
  if (hint.undelivered) {
    return { label: 'Undelivered', tone: 'neutral' };
  }
  if (nextTurnInSec !== null && nextTurnInSec > 0) {
    return { label: `Queued · ~${Math.max(1, Math.round(nextTurnInSec))}s`, tone: 'purple' };
  }
  return { label: 'Queued', tone: 'purple' };
}

export function clampSplit(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
