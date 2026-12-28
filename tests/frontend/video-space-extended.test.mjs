import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_DATASET,
  ETF_DATASET,
  analyzeDayStructure,
  computeVolumeMetrics,
  isBarEffectiveK,
  observeVideoLayers,
  parseGoldenManifest,
  parseIndexFrame,
  parseStockCatalog,
  scenariosForSymbol,
  verifyExtendedStock,
  videoExtendedScenarios,
  videoExtendedSymbols,
  videoScenarios,
  videoStocks,
} from '../../src/lib/video-space.ts';

const bar = (date, open = '10', close = '11') => ({
  date,
  open,
  high: String(Math.max(+open, +close) + 1),
  low: String(Math.min(+open, +close) - 1),
  close,
  volume_shares: '1000',
});

test('auto seed dataset points to immutable non-pruned slot and preserves 3 pilot stocks', () => {
  assert.equal(AUTO_DATASET, 'd570337576bcd4a5');
  assert.equal(ETF_DATASET, 'e7f5881700000001');
  assert.equal(videoStocks.length, 3);
  assert.equal(videoScenarios.length, 11);
});

test('extended symbol registry covers indices, 588170 ETF, requested stocks, and recent rising stocks', () => {
  const codes = new Set(videoExtendedSymbols.map((s) => s.code));
  for (const expected of [
    'sh000001',
    'sz399006',
    '588170',
    '300386',
    '300579',
    '301229',
    '603926',
    '002212',
    '002104',
    '002101',
  ]) {
    assert.ok(codes.has(expected), `missing extended preset ${expected}`);
  }
  assert.equal(videoExtendedScenarios.length, 1);
  assert.equal(scenariosForSymbol('sz399006').length, 1);
  assert.equal(scenariosForSymbol('300502').length, 5);
  assert.equal(scenariosForSymbol('300386').length, 0);
});

test('golden manifest and index frame parsers validate BAOSTOCK_INDEX identity strictly', () => {
  const gm = parseGoldenManifest({
    schema: 'stock.golden-projection.daily.manifest.v1',
    dataset_id: '6232711df40a9305',
    index_source_dataset_id: '2dc490ad2051d4f2',
    as_of: '2026-12-25',
  });
  assert.deepEqual(gm, {
    dataset: '6232711df40a9305',
    sourceDataset: '2dc490ad2051d4f2',
    asOf: '2026-12-25',
  });
  const frame = parseIndexFrame(
    {
      schema: 'stock.golden-projection.daily.stock.v1',
      code: 'sz399006',
      dataset_id: gm.dataset,
      source_dataset_id: gm.sourceDataset,
      as_of: gm.asOf,
      source: {
        provider: 'BAOSTOCK_INDEX',
        adjustment: 'INDEX_NOT_ADJUSTED',
        key: `data/golden-projection/daily/index-snapshots/${gm.sourceDataset}/sz399006.json`,
        last_bar_date: gm.asOf,
        sha256: 'b'.repeat(64),
      },
      history: [bar('2026-12-24', '2200', '2210'), bar('2026-12-25', '2210', '2190')],
    },
    'sz399006',
    gm,
  );
  assert.equal(frame.provider, 'BAOSTOCK_INDEX');
  assert.equal(frame.history.length, 2);
  assert.throws(() =>
    parseIndexFrame(
      {
        schema: 'stock.golden-projection.daily.stock.v1',
        code: 'sh000001',
        dataset_id: gm.dataset,
        source_dataset_id: gm.sourceDataset,
        as_of: gm.asOf,
        source: {
          provider: 'THS_UNADJUSTED',
          adjustment: 'INDEX_NOT_ADJUSTED',
          key: `data/golden-projection/daily/index-snapshots/${gm.sourceDataset}/sh000001.json`,
          last_bar_date: gm.asOf,
          sha256: 'b'.repeat(64),
        },
        history: [bar('2026-12-25', '3500', '3550')],
      },
      'sh000001',
      gm,
    ),
  );
});

test('stock catalog parser filters valid 6-digit entries and deduplicates', () => {
  const list = parseStockCatalog({
    rows: [
      { code: '300386', name: '飞天诚信' },
      { code: '300386', name: '重复' },
      { code: 'bad', name: '无效' },
      { code: '300579', name: '数字认证' },
    ],
  });
  assert.deepEqual(list, [
    { code: '300386', name: '飞天诚信' },
    { code: '300579', name: '数字认证' },
  ]);
});

test('verifyExtendedStock wraps 500-bar chips history directly into ready autoHistory', () => {
  const manifest = {
    dataset: 'bd9b1b017556f14e',
    sourceDataset: 'bd9b1b017556f14e',
    asOf: '2026-12-25',
  };
  const verified = verifyExtendedStock({
    code: '300386',
    name: '飞天诚信',
    manifest,
    latestInput: {
      schema: 'stock.chips.market.stock.v1',
      security_id: '300386',
      dataset_id: manifest.dataset,
      as_of: manifest.asOf,
      source: {
        provider: 'THS_UNADJUSTED',
        adjustment: '00_UNADJUSTED',
        url: 'https://d.10jqka.com.cn/v6/line/hs_300386/00/last10000.js',
        sha256: 'c'.repeat(64),
      },
      history: [bar('2026-12-24', '20', '21'), bar('2026-12-25', '21', '23')],
    },
  });
  assert.equal(verified.symbolKind, 'stock');
  assert.equal(verified.frozen, null);
  assert.equal(verified.autoHistory?.kind, 'ready');
  assert.equal(verified.autoHistory?.historyStartDate, '2026-12-24');
  assert.throws(() =>
    verifyExtendedStock({
      code: 'abc',
      manifest,
      latestInput: {},
    }),
  );
});

test('rising-stock upward retirement keeps projecting along negative k with risingExtended marker', () => {
  const data = Array.from({ length: 45 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10),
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
  // Two closes > 1.01 * 100 retire the root on day 30; day 34 surges above wave H=120
  for (let i = 28; i < 36; i++) {
    const c = 104 + (i - 28) * 6;
    data[i] = {
      ...data[i],
      open: String(c - 1),
      high: String(c + 2),
      low: String(c - 2),
      close: String(c),
      volume_shares: '1500',
    };
  }
  const stock = {
    code: '000573',
    asOf: data.at(-1).date,
    dataset: '0123456789abcdef',
    sourceDataset: '0123456789abcdef',
    frozen: null,
    history: data,
    autoHistory: { kind: 'ready', history: data, historyStartDate: data[0].date },
  };
  const layer = observeVideoLayers(
    stock,
    data[34].date,
    { kind: 'AUTO_PREVIOUS_CLOSE' },
    { kind: 'RULE' },
  );
  assert.equal(layer.selection?.kind, 'pending');
  assert.equal(layer.observation.kind, 'ready');
  assert.ok(layer.observation.risingExtended);
  assert.equal(layer.observation.risingExtended.retiredAt, data[29].date);
  assert.ok(layer.observation.location.upper.k < 0);
  const readout = analyzeDayStructure(layer.observation);
  assert.equal(readout.amplitudeClass, 'WIDE');
  assert.ok(readout.rulerAmplitudePct >= 10);
});

test('computeVolumeMetrics classifies 3x, 2x, 1.2x, shrink, and causal prior-5d MA cleanly', () => {
  const volumes = [100, 100, 100, 100, 100, 150, 150, 160, 180, 180, 540, 270, 350, 250];
  const history = volumes.map((v, i) => ({
    date: new Date(Date.UTC(2026, 2, i + 1)).toISOString().slice(0, 10),
    open: '10',
    high: '11',
    low: '9',
    close: '10.5',
    volume_shares: String(v),
  }));
  // Day 10: vol=540, prev=180 => 3.0x SURGE_3X; prior 5 bars [150,150,160,180,180] mean=164 => ratioMa5=540/164
  const surge3 = computeVolumeMetrics(history, history[10].date);
  assert.equal(surge3.signal, 'SURGE_3X');
  assert.equal(surge3.ratio1d, 3);
  assert.ok(Math.abs(surge3.ma5Volume - 164) < 1e-8);
  assert.ok(Math.abs(surge3.ratioMa5 - 540 / 164) < 1e-8);
  // Day 9: vol=180, prev=180 => NORMAL, but recent5 [150,150,160,180,180]=820 vs prior5 [100*5]=500 => 1.64x gentleExpand
  const gentle = computeVolumeMetrics(history, history[9].date);
  assert.equal(gentle.signal, 'NORMAL');
  assert.equal(gentle.gentleExpand, true);
  // Day 12: vol=350, prev=270 => 1.296x EXPAND_1_2X
  assert.equal(computeVolumeMetrics(history, history[12].date).signal, 'EXPAND_1_2X');
  // Day 13: vol=250, prev=350 => 0.714x SHRINK_1_2X
  assert.equal(computeVolumeMetrics(history, history[13].date).signal, 'SHRINK_1_2X');
});

test('isBarEffectiveK separates floating-zone bars from boundary-touching bars', () => {
  const ruler = { H: 200, L: 100 }; // B(0)=200, B(0.5)=141.421, B(1)=100
  assert.equal(isBarEffectiveK({ high: '165', low: '150' }, ruler), false);
  assert.equal(isBarEffectiveK({ high: '150', low: '141.9' }, ruler), true);
  assert.equal(isBarEffectiveK({ high: '148', low: '136' }, ruler), true);
  assert.equal(isBarEffectiveK({ high: '405', low: '395' }, ruler), true); // touches B(-1)=400
});

test('verifyExtendedStock accepts THS, EastMoney fqt=0, and BaoStock adjustflag=3 unadjusted frames', () => {
  const manifest = {
    dataset: '33b2ce07aedb87b7',
    sourceDataset: '33b2ce07aedb87b7',
    asOf: '2026-12-28',
  };
  const em = verifyExtendedStock({
    code: '300004',
    name: '南风股份',
    manifest,
    latestInput: {
      schema: 'stock.chips.market.stock.v1',
      security_id: '300004',
      dataset_id: manifest.dataset,
      as_of: manifest.asOf,
      source: {
        provider: 'EASTMONEY',
        url: 'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=0.300004&klt=101&fqt=0&lmt=10000',
        sha256: 'd'.repeat(64),
      },
      history: [bar('2026-12-25', '5.5', '5.6'), bar('2026-12-28', '5.55', '5.69')],
    },
  });
  assert.equal(em.provider, 'EASTMONEY_UNADJUSTED');

  const bs = verifyExtendedStock({
    code: '301082',
    name: '久盛电气',
    manifest,
    latestInput: {
      schema: 'stock.chips.market.stock.v1',
      security_id: '301082',
      dataset_id: manifest.dataset,
      as_of: manifest.asOf,
      source: {
        provider: 'BAOSTOCK_0.9.3',
        url: 'https://www.baostock.com/helpDocsHome?file=stockKData.md',
        adjustflag: '3',
        sha256: 'e'.repeat(64),
      },
      history: [bar('2026-12-25', '8.0', '8.1'), bar('2026-12-28', '8.01', '8.22')],
    },
  });
  assert.equal(bs.provider, 'BAOSTOCK_UNADJUSTED');

  // Rejects adjusted EastMoney (fqt=1) or BaoStock (adjustflag=2)
  assert.throws(() =>
    verifyExtendedStock({
      code: '300004',
      manifest,
      latestInput: {
        schema: 'stock.chips.market.stock.v1',
        security_id: '300004',
        dataset_id: manifest.dataset,
        as_of: manifest.asOf,
        source: {
          provider: 'EASTMONEY',
          url: 'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=0.300004&fqt=1',
          sha256: 'd'.repeat(64),
        },
        history: [bar('2026-12-28', '5.55', '5.69')],
      },
    }),
  );
});
