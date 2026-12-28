import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_DATASET,
  ETF_DATASET,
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
