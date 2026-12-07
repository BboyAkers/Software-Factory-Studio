import { describe, expect, it } from 'vitest';
import type { DiffLine, SteeringHint } from '../../contracts';
import { buildSplitRows, clampSplit, hintDeliveryBadge } from './diffModel';

const baseHint: SteeringHint = {
  id: 'hint-1',
  runId: 'run-1',
  authorId: 'u-1',
  authorName: 'Austin Akers',
  text: 'Use strict TypeScript',
  kind: 'hint',
  suggestionId: null,
  approvedAt: '2026-12-07T12:00:00.000Z',
  queuedAt: '2026-12-07T12:00:01.000Z',
  deliveredAt: null,
  acknowledgedAt: null,
  turnsSinceDelivery: 0,
  undelivered: false,
};

describe('live-workspace/diffModel', () => {
  it('aligns unified hunks, context, and adjacent removed/added blocks into side-by-side split rows', () => {
    const lines: DiffLine[] = [
      { type: 'hunk', text: '@@ -1 +1 @@', oldNumber: null, newNumber: null },
      { type: 'context', text: 'const a = 1;', oldNumber: 1, newNumber: 1 },
      { type: 'removed', text: 'const b = 2;', oldNumber: 2, newNumber: null },
      { type: 'added', text: 'const b = 3;', oldNumber: null, newNumber: 2 },
      { type: 'added', text: 'const c = 4;', oldNumber: null, newNumber: 3 },
      { type: 'context', text: 'export { a, b };', oldNumber: 3, newNumber: 4 },
    ];

    const rows = buildSplitRows(lines);
    expect(rows).toHaveLength(5);
    expect(rows[0]).toEqual({ kind: 'hunk', text: '@@ -1 +1 @@' });
    expect(rows[1]).toEqual({ kind: 'pair', left: lines[1], right: lines[1] });
    expect(rows[2]).toEqual({ kind: 'pair', left: lines[2], right: lines[3] });
    expect(rows[3]).toEqual({ kind: 'pair', left: null, right: lines[4] });
    expect(rows[4]).toEqual({ kind: 'pair', left: lines[5], right: lines[5] });
  });

  it('derives accurate steering hint delivery pills per §7.4', () => {
    expect(hintDeliveryBadge(baseHint, 12)).toEqual({ label: 'Queued · ~12s', tone: 'purple' });
    expect(hintDeliveryBadge(baseHint, null)).toEqual({ label: 'Queued', tone: 'purple' });
    expect(hintDeliveryBadge({ ...baseHint, undelivered: true }, null)).toEqual({
      label: 'Undelivered',
      tone: 'neutral',
    });
    expect(
      hintDeliveryBadge({ ...baseHint, deliveredAt: '2026-12-07T12:00:10.000Z', turnsSinceDelivery: 1 }, null),
    ).toEqual({ label: 'Delivered', tone: 'info' });
    expect(
      hintDeliveryBadge({ ...baseHint, deliveredAt: '2026-12-07T12:00:10.000Z', turnsSinceDelivery: 2 }, null),
    ).toEqual({ label: 'ack missed', tone: 'warning' });
    expect(
      hintDeliveryBadge(
        {
          ...baseHint,
          deliveredAt: '2026-12-07T12:00:10.000Z',
          acknowledgedAt: '2026-12-07T12:00:15.000Z',
        },
        null,
      ),
    ).toEqual({ label: 'Acknowledged', tone: 'success' });
  });

  it('clamps split pane sizes within bounds', () => {
    expect(clampSplit(100, 260, 560)).toBe(260);
    expect(clampSplit(400, 260, 560)).toBe(400);
    expect(clampSplit(900, 260, 560)).toBe(560);
  });
});
