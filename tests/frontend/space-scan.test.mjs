import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SPACE_SCAN_PUBLICATION_SCHEMA,
  SPACE_SCAN_SCHEMA,
  boardOf,
  evaluateSpaceScanStock,
  isStName,
  parseSpaceScanDocument,
  parseSpaceScanPublication,
  sortSpaceScanRows,
} from '../../src/lib/space-scan.ts';

function dateSeq(count) {
  const out = [];
  const d = new Date('2026-06-01T00:00:00Z');
  while (out.length < count) {
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

function makeBar(date, open, high, low, close, volume = 2000000) {
  return {
    date,
    open: String(open),
    high: String(high),
    low: String(low),
    close: String(close),
    volume_shares: String(volume),
    amount_cny: String(Math.round(close * volume)),
    turnover_percent: '2.5',
  };
}

/**
 * Build a deterministic 45-bar history that forms a clean AUTO platform:
 *   H = 12.00, L = 10.00 -> B(0) = 12.00, B(1) = 10.00, B(2) = 8.3333, B(1.5) = 9.1287
 * Then drops down toward B(2) = 8.3333 on the final bar with caller-specified final bar.
 */
function buildPlatformHistory(finalSpec) {
  const dates = dateSeq(45);
  // Pattern inside 10.00..12.00 creating 4 clean alternating strict pivots (2 highs at 12.00, 2 lows at 10.00)
  const path = [
    [10.8, 11.1, 10.6, 10.9],
    [10.9, 11.2, 10.7, 11.0],
    [11.0, 11.5, 10.9, 11.4],
    [11.4, 12.0, 11.3, 11.8], // H1 (idx 3)
    [11.7, 11.8, 11.2, 11.3],
    [11.3, 11.4, 10.8, 10.9],
    [10.9, 11.0, 10.5, 10.6],
    [10.6, 10.7, 10.0, 10.2], // L1 (idx 7)
    [10.3, 10.8, 10.2, 10.7],
    [10.7, 11.2, 10.6, 11.1],
    [11.1, 11.6, 11.0, 11.5],
    [11.5, 12.0, 11.4, 11.7], // H2 (idx 11)
    [11.6, 11.7, 11.1, 11.2],
    [11.2, 11.3, 10.7, 10.8],
    [10.8, 10.9, 10.3, 10.4],
    [10.4, 10.5, 10.0, 10.2], // L2 (idx 15, confirmed at idx 17, active idx 18)
    [10.3, 10.7, 10.2, 10.6],
    [10.6, 11.0, 10.5, 10.9],
    [10.9, 11.2, 10.8, 11.0],
    [11.0, 11.1, 10.6, 10.7],
  ];
  const bars = [];
  for (let i = 0; i < path.length; i++) {
    const [o, h, l, c] = path[i];
    bars.push(makeBar(dates[i], o, h, l, c, 2000000));
  }
  // Controlled pullback from 10.7 down toward 8.60 across bars 20..43
  let price = 10.6;
  for (let i = path.length; i < dates.length - 1; i++) {
    const next = Math.max(8.55, +(price - 0.09).toFixed(2));
    bars.push(
      makeBar(
        dates[i],
        price,
        +(price + 0.08).toFixed(2),
        +(next - 0.05).toFixed(2),
        next,
        2000000,
      ),
    );
    price = next;
  }
  const lastDate = dates[dates.length - 1];
  bars.push(
    makeBar(
      lastDate,
      finalSpec.open,
      finalSpec.high,
      finalSpec.low,
      finalSpec.close,
      finalSpec.volume,
    ),
  );
  return {
    asOf: lastDate,
    stock: {
      code: '300123',
      name: '测试样股',
      asOf: lastDate,
      dataset: '0123456789abcdef',
      sourceDataset: '0123456789abcdef',
      provider: 'EASTMONEY_UNADJUSTED',
      frozen: null,
      history: bars,
      autoHistory: {
        kind: 'ready',
        history: bars,
        historyStartDate: bars[0].date,
      },
    },
  };
}

test('boardOf and isStName classify A-share codes and ST prefixes cleanly', () => {
  assert.equal(boardOf('600519'), 'MAIN');
  assert.equal(boardOf('000001'), 'MAIN');
  assert.equal(boardOf('300502'), 'GEM');
  assert.equal(boardOf('688981'), 'STAR');
  assert.equal(boardOf('920001'), 'BSE');
  assert.equal(isStName('*ST东易'), true);
  assert.equal(isStName('ST加加'), true);
  assert.equal(isStName('新易盛'), false);
});

test('FLOOR_SHRINK catches stocks near B(2) big-grid bottom with extreme causal volume shrink', () => {
  // B(2) = 10^2 / 12 = 8.3333; close at 8.42 is +1.04% above B(2); volume 700k = 0.35x of 20d avg (rank 1)
  const { stock, asOf } = buildPlatformHistory({
    open: 8.5,
    high: 8.56,
    low: 8.35,
    close: 8.42,
    volume: 700000,
  });
  const res = evaluateSpaceScanStock(stock, asOf);
  assert.equal(res.status, 'SCANNED');
  assert.ok(res.row);
  assert.equal(res.row.floor_k, 2);
  assert.equal(res.row.floor_touch, 'CLOSE_NEAR');
  assert.ok(Math.abs(res.row.floor_dist_pct) <= 2.0);
  assert.equal(res.row.vol_rank_20, 1);
  assert.ok(res.row.ratio_ma20 !== null && res.row.ratio_ma20 <= 0.4);
  assert.ok(res.row.buckets.includes('FLOOR_SHRINK'));
  assert.ok(res.row.buckets.includes('FLOOR_NEAR'));
});

test('sealed one-word limit-down near floor is excluded from FLOOR_SHRINK and FLOOR_NEAR', () => {
  // Prior close is ~8.55; drop > 9.5% to 7.70? Use B(2) = 8.3333 vs prior close 9.30 -> test direct limit-down sealed bar
  const { stock, asOf } = buildPlatformHistory({
    open: 8.35,
    high: 8.35,
    low: 8.35,
    close: 8.35,
    volume: 200000,
  });
  // Make previous close 9.30 so 8.35 is -10.2% sealed one-word limit-down
  const hist = stock.history.map((b, i) =>
    i === stock.history.length - 2 ? { ...b, close: '9.30' } : b,
  );
  const res = evaluateSpaceScanStock(
    {
      ...stock,
      history: hist,
      autoHistory: { kind: 'ready', history: hist, historyStartDate: hist[0].date },
    },
    asOf,
  );
  assert.equal(res.status, 'SCANNED');
  assert.equal(res.limitDownSealed, true);
  assert.equal(res.row, null);
});

test('LINE_SURGE catches 3-5x surge volume at 50% midline B(1.5) = 9.1287', () => {
  // B(1.5) = 12 * (10/12)^1.5 = 9.1287; volume 8,000,000 = 4.0x of 2,000,000 prior volume
  const { stock, asOf } = buildPlatformHistory({
    open: 8.95,
    high: 9.28,
    low: 8.9,
    close: 9.2,
    volume: 8000000,
  });
  const res = evaluateSpaceScanStock(stock, asOf);
  assert.equal(res.status, 'SCANNED');
  assert.ok(res.row);
  assert.equal(res.row.key_line_is_half, true);
  assert.equal(res.row.surge_band, 'SURGE_3_5X');
  assert.ok(res.row.buckets.includes('LINE_SURGE'));
});

test('sortSpaceScanRows orders shrink, surge, and depth deterministically and parsers enforce bindings', () => {
  const { stock, asOf } = buildPlatformHistory({
    open: 8.5,
    high: 8.56,
    low: 8.35,
    close: 8.42,
    volume: 700000,
  });
  const res = evaluateSpaceScanStock(stock, asOf);
  assert.equal(res.status, 'SCANNED');
  const rowA = res.row;
  assert.ok(rowA);
  const rowB = { ...rowA, code: '300124', ratio_ma20: 0.25, floor_k: 3 };
  assert.equal(sortSpaceScanRows([rowA, rowB], 'SHRINK')[0].code, '300124');
  assert.equal(sortSpaceScanRows([rowA, rowB], 'DEPTH')[0].code, '300124');

  const counts = {
    universe_total: 2,
    evaluated_count: 2,
    active_ruler_count: 2,
    no_ruler_count: 0,
    suspended_count: 0,
    limit_down_excluded_count: 0,
    matched_unique_count: 1,
    buckets: { FLOOR_SHRINK: 1, LINE_SURGE: 0, FLOOR_NEAR: 1 },
  };
  const pub = parseSpaceScanPublication({
    schema: SPACE_SCAN_PUBLICATION_SCHEMA,
    rule_version: 'space-scan.big-grid-parent.v1',
    dataset_id: '0123456789abcdef',
    as_of: asOf,
    generated_at: '2026-12-31T09:00:00Z',
    payload_key: 'data/chips/daily/0123456789abcdef/space-scan-v1.json',
    payload_sha256: 'a'.repeat(64),
    counts,
  });
  const doc = parseSpaceScanDocument(
    {
      schema: SPACE_SCAN_SCHEMA,
      rule_version: 'space-scan.big-grid-parent.v1',
      dataset_id: '0123456789abcdef',
      as_of: asOf,
      generated_at: '2026-12-31T09:00:00Z',
      counts,
      rows: [rowA],
    },
    pub,
  );
  assert.equal(doc.rows.length, 1);
  assert.throws(() =>
    parseSpaceScanDocument({ ...doc, dataset_id: 'fedcba9876543210' }, pub),
  );
});
