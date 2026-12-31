import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MANUAL_BOARD_SCHEMA,
  buildLinesFromTwoPoints,
  extendLogStep,
  insertMidlinesBetweenSolids,
  parseManualBoard,
  snapPriceToBar,
} from '../../src/lib/manual-board.ts';

test('manual-board module stays strictly isolated from automatic ruler selection algorithms', () => {
  const src = readFileSync(
    new URL('../../src/lib/manual-board.ts', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(src, /video-space-selection/);
  assert.doesNotMatch(src, /video-space-auto/);
  assert.doesNotMatch(src, /space-scan/);
});

test('buildLinesFromTwoPoints and insertMidlinesBetweenSolids compute exact geometric 50% midpoints', () => {
  const lines = buildLinesFromTwoPoints(10, 12);
  assert.equal(lines.length, 3);
  assert.equal(lines[0].price, 12);
  assert.equal(lines[0].style, 'major');
  assert.equal(lines[1].style, 'mid');
  assert.ok(Math.abs(lines[1].price - Math.sqrt(120)) < 0.001);
  assert.equal(lines[2].price, 10);
  assert.equal(lines[2].style, 'accent');

  // Re-running insertMidlinesBetweenSolids is idempotent
  const idempotent = insertMidlinesBetweenSolids(lines);
  assert.equal(idempotent.length, 3);
});

test('extendLogStep adds one log-ratio floor or ceiling plus its 50% orange midpoint', () => {
  const base = buildLinesFromTwoPoints(10, 12);
  const down = extendLogStep(base, 'down');
  // Next floor = 10 / (12/10) = 8.3333
  const lowest = down[down.length - 1];
  assert.ok(Math.abs(lowest.price - 10 / 1.2) < 0.001);
  assert.equal(down.filter((l) => l.style === 'mid').length, 2);

  const up = extendLogStep(base, 'up');
  // Next ceiling = 12 * 1.2 = 14.4
  assert.ok(Math.abs(up[0].price - 14.4) < 0.001);
  assert.equal(up.filter((l) => l.style === 'mid').length, 2);
});

test('snapPriceToBar snaps near OHLC within tolerance and preserves free price otherwise', () => {
  const bar = {
    date: '2026-12-31',
    open: '10.20',
    high: '10.80',
    low: '9.90',
    close: '10.50',
    volume_shares: '1000000',
  };
  const hitHigh = snapPriceToBar(10.75, bar);
  assert.equal(hitHigh.price, 10.8);
  assert.equal(hitHigh.snapped, '高');

  const free = snapPriceToBar(11.6, bar);
  assert.equal(free.price, 11.6);
  assert.equal(free.snapped, null);
});

test('parseManualBoard validates schema, codes, prices, and rejects invalid shapes', () => {
  const parsed = parseManualBoard({
    schema: MANUAL_BOARD_SCHEMA,
    revision: 2,
    updated_at: '2026-12-31T10:00:00Z',
    items: [
      {
        code: '300502',
        name: '新易盛',
        note: '手工大格观察',
        lines: [{ id: 'a1', price: 150.5, style: 'major', label: '箱底' }],
        updated_at: '2026-12-31T10:00:00Z',
        updated_by: 'edward',
      },
    ],
  });
  assert.equal(parsed.revision, 2);
  assert.equal(parsed.items[0].lines[0].price, 150.5);
  assert.throws(() => parseManualBoard({ schema: 'bad', revision: 0, updated_at: '', items: [] }));
});
