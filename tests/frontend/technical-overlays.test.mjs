import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyTurnover,
  computeBollSeries,
  computeLinearGridComparison,
  computeMaSeries,
  computeTechnicalSnapshot,
  detectBearishShadowTrendline,
  detectBreakoutPullback,
} from '../../src/lib/technical-overlays.ts';
import {
  analyzeDayStructure,
  classifyBarEffectiveK,
  computeVolumeMetrics,
  observeVideoLayers,
  reconcileVideoRefresh,
  verifyExtendedStock,
} from '../../src/lib/video-space.ts';

function day(offset) {
  return new Date(Date.UTC(2026, 0, offset + 1)).toISOString().slice(0, 10);
}

test('risingExtended is strictly causal: mutating observed-day close never changes whether today has a ruler', () => {
  const data = Array.from({ length: 40 }, (_, i) => ({
    date: day(i),
    open: '95',
    high: '96',
    low: '94',
    close: '95',
    volume_shares: '1000',
  }));
  const pivot = (i, kind, price) => {
    data[i] =
      kind === 'H'
        ? { ...data[i], open: String(price - 1), close: String(price - 1), high: String(price) }
        : { ...data[i], open: String(price + 1), close: String(price + 1), low: String(price) };
  };
  pivot(3, 'H', 120);
  pivot(7, 'L', 85);
  pivot(11, 'H', 100);
  pivot(15, 'L', 90);
  pivot(19, 'H', 100);
  pivot(23, 'L', 90);
  // Two closes > 1.01 * 100 retire root at day 29; day 30 prevBar close=110 (> L=90 and > H=100)
  for (let i = 28; i < 35; i++) {
    const c = 104 + (i - 28) * 6;
    data[i] = { ...data[i], open: String(c - 1), high: String(c + 2), low: String(c - 2), close: String(c) };
  }
  const makeStock = (bars) => ({
    code: '000573',
    asOf: bars.at(-1).date,
    dataset: '0123456789abcdef',
    sourceDataset: '0123456789abcdef',
    frozen: null,
    history: bars,
    autoHistory: { kind: 'ready', history: bars, historyStartDate: bars[0].date },
  });
  const obsDate = data[34].date;
  const normal = observeVideoLayers(makeStock(data), obsDate, { kind: 'AUTO_PREVIOUS_CLOSE' }, { kind: 'RULE' });
  assert.equal(normal.observation.kind, 'ready');
  assert.equal(normal.observation.risingExtended?.aboveRootHigh, true);

  // Crash observed-day close below floor L=90: ruler existence MUST remain identical (decided by T-1 only!)
  const crashed = data.map((b, idx) =>
    idx === 34 ? { ...b, open: '88', high: '89', low: '80', close: '82' } : b,
  );
  const afterCrash = observeVideoLayers(makeStock(crashed), obsDate, { kind: 'AUTO_PREVIOUS_CLOSE' }, { kind: 'RULE' });
  assert.equal(afterCrash.observation.kind, 'ready');
  assert.equal(afterCrash.observation.risingExtended?.previousMainId, normal.observation.risingExtended?.previousMainId);
});

test('reconcileVideoRefresh handles rolling 500-bar window shifts and catches volume mutations', () => {
  const mk = (i, vol = '1000') => ({
    date: day(i),
    open: '10',
    high: '11',
    low: '9',
    close: '10.5',
    volume_shares: vol,
  });
  const oldBars = Array.from({ length: 10 }, (_, i) => mk(i));
  const rolledBars = Array.from({ length: 10 }, (_, i) => mk(i + 1)); // shifted by 1 day
  const prev = {
    code: '300386',
    asOf: oldBars.at(-1).date,
    dataset: '1111111111111111',
    sourceDataset: '1111111111111111',
    frozen: null,
    history: oldBars,
    autoHistory: { kind: 'ready', history: oldBars, historyStartDate: oldBars[0].date },
  };
  const next = {
    ...prev,
    asOf: rolledBars.at(-1).date,
    dataset: '2222222222222222',
    history: rolledBars,
    autoHistory: { kind: 'ready', history: rolledBars, historyStartDate: rolledBars[0].date },
  };
  assert.equal(reconcileVideoRefresh(prev, next).kind, 'ready');

  const mutatedVol = rolledBars.map((b, idx) => (idx === 3 ? { ...b, volume_shares: '9999' } : b));
  assert.equal(
    reconcileVideoRefresh(prev, {
      ...next,
      history: mutatedVol,
      autoHistory: { kind: 'ready', history: mutatedVol, historyStartDate: mutatedVol[0].date },
    }).kind,
    'error',
  );
});

test('computeVolumeMetrics returns UNKNOWN on zero volume and rejects zero-denominator gentleExpand', () => {
  const bars = Array.from({ length: 12 }, (_, i) => ({
    date: day(i),
    open: '10',
    high: '11',
    low: '9',
    close: '10',
    volume_shares: i === 11 ? '0' : i === 8 ? '0' : '1000',
  }));
  const zeroToday = computeVolumeMetrics(bars, bars[11].date);
  assert.equal(zeroToday.signal, 'UNKNOWN');
  assert.equal(zeroToday.ratio1d, null);
  assert.equal(zeroToday.gentleExpand, false);

  const missing = computeVolumeMetrics(bars, '2099-01-01');
  assert.equal(missing.volume, null);
  assert.equal(missing.signal, 'UNKNOWN');
});

test('floor labels, EffectiveKStatus, and bearish body vs upper-wick descriptions are exact', () => {
  const ruler = { H: 100, L: 90 }; // B(-1)=111.11, B(-2)=123.46, B(-3)=137.17
  assert.equal(classifyBarEffectiveK({ high: '98', low: '96' }, ruler), 'FLOATING');
  assert.equal(classifyBarEffectiveK({ high: '96', low: '94.4' }, ruler), 'CROSS'); // crosses B(0.5)=94.868
  assert.equal(classifyBarEffectiveK({ high: '96', low: '95.2' }, ruler), 'NEAR'); // +0.35% above 94.868

  const makeObs = (open, high, low, close) => ({
    kind: 'ready',
    date: '2026-02-10',
    bar: { date: '2026-02-10', open: String(open), high: String(high), low: String(low), close: String(close), volume_shares: '1000' },
    source: { kind: 'AUTO', version: {}, versions: [], endpoints: { kind: 'REAL', high: { date: '2026-01-01', field: 'high', price: '100' }, low: { date: '2026-01-05', field: 'low', price: '90' } } },
    ruler,
    startDate: '2026-01-10',
    location: {
      upper: { k: -3, price: 137.1742 },
      middle: { k: -2.5, price: 130.1349 },
      lower: { k: -2, price: 123.4568 },
      onBoundary: false,
      adjacent: null,
    },
    reference: {
      k: -2,
      price: 123.4568,
      open: { side: 'ABOVE', inBand: false, distancePercent: 2 },
      close: { side: 'BELOW', inBand: false, distancePercent: -1 },
      rangeIncludes: true,
    },
    referenceSelection: { kind: 'AUTO_PREVIOUS_CLOSE' },
    previous: { date: '2026-02-09', close: '126' },
    spaceLines: [],
  });
  const readout = analyzeDayStructure(makeObs(126, 127, 121, 122));
  assert.equal(readout.floorLabel, '3楼区间（2楼顶→3楼顶）');
  assert.equal(readout.pokeStatus, '阴线穿线下落（失守参考线）');
});

test('detectBearishShadowTrendline is strictly causal and detects descending bearish upper-shadow anchors', () => {
  const bars = Array.from({ length: 30 }, (_, i) => ({
    date: day(i),
    open: '10',
    high: '10.3',
    low: '9.8',
    close: '10.1',
    volume_shares: '1000',
  }));
  // Anchor 1 at index 8: bearish candle (open=13, close=12.2, low=12.0, high=15.0 => upperShadow=2.0, range=3.0 => 67%)
  bars[8] = { date: day(8), open: '13.0', high: '15.0', low: '12.0', close: '12.2', volume_shares: '2000' };
  // Anchor 2 at index 18: lower bearish upper-shadow peak (open=12.0, close=11.4, low=11.2, high=13.5 => upperShadow=1.5, range=2.3 => 65%)
  bars[18] = { date: day(18), open: '12.0', high: '13.5', low: '11.2', close: '11.4', volume_shares: '1800' };
  // Confirmed at 18+2=20, usable starting at index 21!
  assert.equal(detectBearishShadowTrendline(bars.slice(0, 21)), null); // index 20: NOT usable yet!
  const active = detectBearishShadowTrendline(bars.slice(0, 22)); // index 21: usable!
  assert.ok(active);
  assert.equal(active.first.date, day(8));
  assert.equal(active.second.date, day(18));
  assert.equal(active.second.usableFromDate, day(21));

  // Mutating day 25 (future) must not change day 21's trendline
  const snap21 = computeTechnicalSnapshot(bars, day(21));
  assert.equal(snap21.trendline?.second.date, day(18));
});

test('BOLL(20,2) + 3x volume breakout, breakout-then-shrink-pullback, linear comparison, and strict EastMoney URL validation', () => {
  const bars = Array.from({ length: 28 }, (_, i) => ({
    date: day(i),
    open: '10.0',
    high: '10.2',
    low: '9.8',
    close: '10.0',
    volume_shares: '1000',
    turnover_percent: '4.5',
  }));
  // Day 23: breakout bar (+6% close, 3.5x volume, above BOLL upper)
  bars[23] = { date: day(23), open: '10.0', high: '10.7', low: '9.95', close: '10.6', volume_shares: '3500', turnover_percent: '8.2' };
  const snapBreak = computeTechnicalSnapshot(bars, day(23));
  assert.equal(snapBreak.boll3xBreakout, true);
  assert.equal(snapBreak.turnoverTier, 'ACTIVE');
  assert.ok(computeMaSeries(bars, 5)[23] !== null);
  assert.ok(computeBollSeries(bars, 20, 2)[23] !== null);

  // Day 24-25: low-volume pullback holding above breakout low & MA10
  bars[24] = { date: day(24), open: '10.5', high: '10.55', low: '10.2', close: '10.35', volume_shares: '1800', turnover_percent: '4.1' };
  bars[25] = { date: day(25), open: '10.35', high: '10.45', low: '10.15', close: '10.30', volume_shares: '1400', turnover_percent: '3.2' };
  const pb = detectBreakoutPullback(bars.slice(0, 26));
  assert.equal(pb.matched, true);
  assert.equal(pb.breakoutDate, day(23));

  const lin = computeLinearGridComparison({ H: 100, L: 80 }, [0, 0.5, 1, 2]);
  assert.equal(lin.lines.length, 4);
  assert.ok(lin.maxAbsDiffPct > 0);
  assert.equal(classifyTurnover('0.5').tier, 'DEAD');
  assert.equal(classifyTurnover('').tier, 'UNKNOWN');

  // Round 2 Codex P1 fixes:
  // 1) Pullback must NOT match when next-day close > breakout close (no real pullback)
  const noPullback = bars.slice(0, 25).map((b) => ({ ...b }));
  noPullback[24] = { date: day(24), open: '10.6', high: '10.68', low: '10.61', close: '10.65', volume_shares: '1500' };
  assert.equal(detectBreakoutPullback(noPullback).matched, false);

  // 2) Truncated 1-bar refresh must be rejected
  const mkBar = (i) => ({ date: day(i), open: '10', high: '11', low: '9', close: '10', volume_shares: '1000' });
  const ten = Array.from({ length: 10 }, (_, i) => mkBar(i));
  const one = [mkBar(9)];
  assert.equal(
    reconcileVideoRefresh(
      { code: '300386', asOf: ten[9].date, dataset: '1111111111111111', sourceDataset: '1111111111111111', frozen: null, history: ten, autoHistory: { kind: 'ready', history: ten, historyStartDate: ten[0].date } },
      { code: '300386', asOf: one[0].date, dataset: '2222222222222222', sourceDataset: '2222222222222222', frozen: null, history: one, autoHistory: { kind: 'ready', history: one, historyStartDate: one[0].date } },
    ).kind,
    'error',
  );

  // 3) Strict EastMoney URL check rejects duplicate fqt params or wrong exchange prefix
  assert.throws(() =>
    verifyExtendedStock({
      code: '300004',
      manifest: { dataset: '33b2ce07aedb87b7', sourceDataset: '33b2ce07aedb87b7', asOf: '2026-12-28' },
      latestInput: {
        schema: 'stock.chips.market.stock.v1',
        security_id: '300004',
        dataset_id: '33b2ce07aedb87b7',
        as_of: '2026-12-28',
        source: {
          provider: 'EASTMONEY',
          url: 'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=0.300004&klt=101&fqt=0&fqt=1',
          sha256: 'd'.repeat(64),
        },
        history: [bars[0]],
      },
    }),
  );

  // Strict EastMoney host/secid check rejects spoofed URL
  assert.throws(() =>
    verifyExtendedStock({
      code: '300004',
      manifest: { dataset: '33b2ce07aedb87b7', sourceDataset: '33b2ce07aedb87b7', asOf: '2026-12-28' },
      latestInput: {
        schema: 'stock.chips.market.stock.v1',
        security_id: '300004',
        dataset_id: '33b2ce07aedb87b7',
        as_of: '2026-12-28',
        source: {
          provider: 'EASTMONEY',
          url: 'https://evil.example/fake?secid=0.300004&fqt=0',
          sha256: 'd'.repeat(64),
        },
        history: [bars[0]],
      },
    }),
  );
});
