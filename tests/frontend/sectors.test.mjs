import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SECTOR_POOLS,
  exportPoolsJson,
  importPoolsJson,
  parseCodeInput,
  sanitizeStoredPools,
  uniquePoolCodes,
} from '../../src/lib/sector-pools.ts';
import {
  SECTOR_FETCH_DEFAULTS,
  analyzeSectorMember,
  classifyBottomHit,
  isNearBottomCandidate,
  summarizeFloorDistribution,
  summarizeFullMarketGolden,
  summarizeHedgeBarometer,
  summarizeMacroGate,
  summarizeSectorPool,
} from '../../src/lib/sectors.ts';
import { sitePagePath, sitePaths } from '../../src/lib/site-routes.ts';

function makePlatformHistory(length = 36) {
  const data = Array.from({ length }, (_, i) => ({
    date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10),
    open: '95',
    high: '96',
    low: '94',
    close: '95',
    volume_shares: '1000',
    turnover_percent: '4.0',
  }));
  const pivot = (i, kind, price) => {
    data[i] =
      kind === 'H'
        ? {
            ...data[i],
            open: String(price - 1),
            close: String(price - 1),
            high: String(price),
          }
        : {
            ...data[i],
            open: String(price + 1),
            close: String(price + 1),
            low: String(price),
          };
  };
  pivot(3, 'H', 120);
  pivot(7, 'L', 85);
  pivot(11, 'H', 100);
  pivot(15, 'L', 90);
  pivot(19, 'H', 100);
  pivot(23, 'L', 90);
  return data;
}

test('sitePaths exposes streamlined active routes and excludes retired pages', () => {
  assert.deepEqual([...sitePaths], [
    '/',
    '/sectors',
    '/golden/video-space',
    '/golden/manual',
    '/golden/space-scan',
    '/chips',
    '/chips/calibration',
    '/golden/daily',
    '/opening',
  ]);
  assert.equal(sitePagePath('/sectors'), '/sectors');
  assert.equal(sitePagePath('/sectors/'), '/sectors');
  assert.equal(sitePagePath('/opening/'), '/opening');
  for (const retired of ['/triangles', '/cycle-bottom', '/golden', '/trend', '/trend/research', '/concentration']) {
    assert.equal(sitePagePath(retired), null);
  }
});

test('SECTOR_FETCH_DEFAULTS stays strictly below the 20 req/s API Gateway throttle ceiling', () => {
  assert.ok(SECTOR_FETCH_DEFAULTS.concurrency <= 4);
  assert.ok(SECTOR_FETCH_DEFAULTS.minRequestIntervalMs >= 200);
  const maxRequestsPerSecond =
    (SECTOR_FETCH_DEFAULTS.concurrency * 1000) /
    SECTOR_FETCH_DEFAULTS.minRequestIntervalMs;
  assert.ok(
    maxRequestsPerSecond < 18,
    `Expected steady rate < 18 req/s, got ${maxRequestsPerSecond.toFixed(2)}`,
  );
});

test('default sector pools contain 82 unique verified codes and JSON export/import round-trips', () => {
  const core = DEFAULT_SECTOR_POOLS.filter((p) => p.role === 'core');
  const hedge = DEFAULT_SECTOR_POOLS.filter((p) => p.role === 'hedge');
  assert.equal(core.length, 5);
  assert.equal(hedge.length, 1);
  assert.equal(hedge[0].codes.length, 9);
  for (const pool of DEFAULT_SECTOR_POOLS) {
    assert.equal(new Set(pool.codes).size, pool.codes.length);
    for (const c of pool.codes) assert.match(c, /^\d{6}$/);
  }
  assert.equal(uniquePoolCodes(DEFAULT_SECTOR_POOLS).length, 82);

  const valid = new Set(uniquePoolCodes(DEFAULT_SECTOR_POOLS));
  const exported = exportPoolsJson(DEFAULT_SECTOR_POOLS);
  const imported = importPoolsJson(exported, valid);
  assert.equal(imported.ok, true);
  assert.equal(uniquePoolCodes(imported.pools).length, 82);
  assert.equal(importPoolsJson('{bad json', valid).ok, false);
});

test('parseCodeInput and sanitizeStoredPools reject invalid codes and preserve hedge pool', () => {
  const valid = new Set(['300502', '002724', '601288', '588170']);
  const parsed = parseCodeInput('300502, 999999，002724; abc 300502', valid);
  assert.deepEqual(parsed.accepted, ['300502', '002724']);
  assert.deepEqual(parsed.invalid, ['999999', 'abc']);

  const sanitized = sanitizeStoredPools(
    [
      {
        id: 'custom-1',
        name: '我的主线',
        role: 'core',
        description: 'test',
        codes: ['300502', '999999', '002724'],
        custom: true,
      },
    ],
    valid,
  );
  assert.equal(sanitized.length, 2);
  assert.deepEqual(sanitized[0].codes, ['300502', '002724']);
  assert.equal(sanitized[1].role, 'hedge');
});

test('analyzeSectorMember handles exact boundary bottom (0%), float epsilon (92.7 vs 90), and prevents breakdown above50TwoDays false positive', () => {
  // 1) Breakdown below L=90 (92 -> 89.9) MUST NOT claim above50TwoDays!
  const breakdown = makePlatformHistory(35);
  breakdown[33] = { ...breakdown[33], open: '92', high: '93', low: '91.5', close: '92' };
  breakdown[34] = { ...breakdown[34], open: '91', high: '91.5', low: '89.5', close: '89.9' };
  const mBreak = analyzeSectorMember({ code: '300502', name: '新易盛', history: breakdown });
  assert.equal(mBreak.rulerReady, true);
  assert.equal(mBreak.above50TwoDays, false);

  // 2) Exact boundary close === 90.00 sits on bottom of [100, 90]: upper>mid>lower intact, dist=0%, above50=false!
  const exact = makePlatformHistory(35);
  exact[34] = { ...exact[34], open: '91', high: '92', low: '90', close: '90' };
  const mExact = analyzeSectorMember({ code: '300502', name: '新易盛', history: exact });
  assert.equal(mExact.rulerReady, true);
  assert.ok(mExact.upperPrice > mExact.midPrice && mExact.midPrice > mExact.lowerPrice);
  assert.equal(mExact.above50, false);
  assert.ok(Math.abs(mExact.distToBottomPct) < 1e-8);
  assert.equal(classifyBottomHit(mExact, 3), 'CLOSE_NEAR');

  // 3) Float tolerance: 92.7 relative to 90 is 3.0000000000000027% -> MUST match <= 3%!
  const edge3 = makePlatformHistory(35);
  edge3[34] = { ...edge3[34], open: '92.5', high: '93', low: '92.4', close: '92.7' };
  const mEdge = analyzeSectorMember({ code: '300502', name: '新易盛', history: edge3 });
  assert.equal(classifyBottomHit(mEdge, 3), 'CLOSE_NEAR');
  assert.equal(isNearBottomCandidate(mEdge, 3), true);

  // 4) Float tolerance on -7% big drop (93 / 100 - 1 = -6.999999999999995%)
  const drop7 = makePlatformHistory(35);
  drop7[33] = { ...drop7[33], open: '100', high: '101', low: '99', close: '100' };
  drop7[34] = { ...drop7[34], open: '99', high: '99', low: '92.5', close: '93' };
  const mDrop = analyzeSectorMember({ code: '300502', name: '新易盛', history: drop7 });
  assert.equal(mDrop.isBigDrop, true);

  // 5) Strict trading-session continuity: without authoritative previousSessionDate, above50TwoDays stays false!
  const hold = makePlatformHistory(35);
  hold[33] = { ...hold[33], open: '96', high: '98', low: '95.5', close: '97' };
  hold[34] = { ...hold[34], open: '97', high: '99', low: '96.5', close: '98' };
  const withoutPrevDate = analyzeSectorMember({ code: '300502', name: '新易盛', history: hold });
  assert.equal(withoutPrevDate.above50, true);
  assert.equal(withoutPrevDate.above50TwoDays, false);
  const withPrevDate = analyzeSectorMember({
    code: '300502',
    name: '新易盛',
    history: hold,
    marketAsOf: hold[34].date,
    previousSessionDate: hold[33].date,
  });
  assert.equal(withPrevDate.above50TwoDays, true);
});

test('stale ETF / carried-close stocks are isolated from current-day sector breadth and hedge barometer requires minimum valid sample', () => {
  const currentHist = makePlatformHistory(35);
  currentHist[34] = { ...currentHist[34], open: '95', high: '100', low: '95', close: '99', volume_shares: '2500' };
  const marketAsOf = currentHist[34].date;
  const staleHist = currentHist.slice(0, 32); // Ends 3 days earlier!

  const currentMember = analyzeSectorMember({
    code: '300502',
    name: '新易盛',
    history: currentHist,
    marketAsOf,
  });
  const staleEtf = analyzeSectorMember({
    code: '588170',
    name: '科创半导体ETF',
    history: staleHist,
    marketAsOf,
  });
  assert.equal(currentMember.asOfMatch, true);
  assert.equal(staleEtf.asOfMatch, false);
  assert.equal(staleEtf.staleReason, 'ETF_SNAPSHOT');
  assert.equal(staleEtf.returnPct, null);
  assert.equal(classifyBottomHit(staleEtf, 4), null); // Stale ETF never enters bottom scanner!

  const summary = summarizeSectorPool(
    { id: 'cpo', name: 'CPO', role: 'core', description: '', codes: ['300502', '588170'] },
    [currentMember, staleEtf],
    3,
    false,
  );
  assert.equal(summary.loaded, 2);
  assert.equal(summary.currentLoaded, 1);
  assert.equal(summary.staleCount, 1);
  assert.equal(summary.ma5Total, 1);
  assert.equal(summary.upCount, 1);
  assert.equal(summary.conc20Count, null); // Unsynced concentration must report null, not 0!
  assert.ok(summarizeFloorDistribution([currentMember]).baseBox >= 0);

  // Hedge barometer with only 1 loaded stock out of 9 MUST stay NEUTRAL; all-flat 9/9 MUST stay NEUTRAL!
  const tinyHedge = summarizeHedgeBarometer([{ ...currentMember, returnPct: -2 }], 9);
  assert.equal(tinyHedge.status, 'NEUTRAL');
  assert.equal(tinyHedge.hasSufficientSample, false);
  const flatHedge = summarizeHedgeBarometer(
    Array.from({ length: 9 }, (_, i) => ({ ...currentMember, code: `60000${i}`, returnPct: 0 })),
    9,
  );
  assert.equal(flatHedge.status, 'NEUTRAL');
  assert.equal(flatHedge.hasSufficientSample, true);
});

test('summarizeMacroGate fails closed to CAUTIOUS when indices or hedge sample missing, and DEFENSIVE when zero sectors hold >=50% MA5', () => {
  const dummyPool = { id: 'p', name: '核电', role: 'core', description: '', codes: ['300502'] };
  const weakSummary = {
    pool: dummyPool,
    total: 1,
    loaded: 1,
    currentLoaded: 1,
    staleCount: 0,
    avgReturnPct: -1,
    medianReturnPct: -1,
    avgTurnoverPct: 2,
    upCount: 0,
    downCount: 1,
    limitUpCount: 0,
    bigDropCount: 0,
    down3DaysCount: 0,
    aboveMa5Count: 0,
    ma5Total: 1,
    aboveMa5Pct: 0,
    aboveMa10Count: 0,
    ma10Total: 1,
    aboveMa10Pct: 0,
    belowBothMaCount: 1,
    belowBothMaTotal: 1,
    belowBothMaPct: 100,
    vol2xCount: 0,
    vol3xCount: 0,
    gentleExpandCount: 0,
    pullbackCount: 0,
    boll3xCount: 0,
    conc20Count: 0,
    rulerReadyCount: 1,
    risingExtendedCount: 0,
    effectiveKCount: 0,
    above50Count: 0,
    above50Pct: 0,
    above50TwoDaysCount: 0,
    nearBottomCloseCount: 0,
    nearBottomProbeCount: 0,
    nearBottomCount: 0,
    floorBuckets: { risingHigh: 0, risingFirst: 0, baseBox: 1, downShallow: 0, downDeep: 0, pending: 0 },
    regime: '转弱警戒',
  };
  // Missing indices/hedge MUST fail closed to CAUTIOUS even when activeNonBankSectors === 0!
  const missingWhenWeak = summarizeMacroGate({ indices: [], sectorSummaries: [weakSummary], hedge: null });
  assert.equal(missingWhenWeak.state, 'CAUTIOUS');

  // With complete macro evidence (2 aligned indices + sufficient hedge) and 0 active sectors -> DEFENSIVE
  const twoIndices = [
    { code: 'sh000001', name: '上证指数', date: '2026-12-28', asOfMatch: true, close: 3400, returnPct: -0.5, aboveMa5: false, aboveMa10: false, floorLabel: '基准箱体', above50: false },
    { code: 'sz399006', name: '创业板指', date: '2026-12-28', asOfMatch: true, close: 2100, returnPct: -1.0, aboveMa5: false, aboveMa10: false, floorLabel: '基准箱体', above50: false },
  ];
  const fullHedge = { total: 9, loaded: 9, validCount: 9, staleCount: 0, hasSufficientSample: true, redCount: 5, greenCount: 4, flatCount: 0, avgReturnPct: 0.3, vol2xCount: 0, status: 'NEUTRAL', label: '避险中性', members: [] };
  const gate = summarizeMacroGate({ indices: twoIndices, sectorSummaries: [weakSummary], hedge: fullHedge });
  assert.equal(gate.state, 'DEFENSIVE');
  assert.equal(gate.activeNonBankSectors, 0);

  // Strong sector WITHOUT indices / hedge MUST fail closed to CAUTIOUS, NOT OPEN!
  const strongSummary = { ...weakSummary, aboveMa5Count: 1, aboveMa5Pct: 100, belowBothMaCount: 0, belowBothMaPct: 0, regime: '稳健多头' };
  const missingMacro = summarizeMacroGate({ indices: [], sectorSummaries: [strongSummary], hedge: null });
  assert.equal(missingMacro.state, 'CAUTIOUS');

  // Strict import schema check rejects mismatched schema, bare arrays, invalid roles, or unverified codes
  assert.equal(importPoolsJson(JSON.stringify({ schema: 'wrong.v1', pools: DEFAULT_SECTOR_POOLS })).ok, false);
  assert.equal(importPoolsJson(JSON.stringify(DEFAULT_SECTOR_POOLS)).ok, false);
  assert.equal(importPoolsJson(JSON.stringify({ schema: 'stock.sectors.pools.v1', pools: [{ id: 'bad', name: 'bad', role: 'invalid', codes: ['300502'] }] })).ok, false);
});

test('summarizeFullMarketGolden separates NEAR_L and BELOW_NEAR and retains full rows for search-before-slice', () => {
  const row = (code, category, distL, distM, distH, newCrossing = 'NONE') => ({
    code,
    name: `股${code}`,
    as_of: '2026-12-28',
    source_status: 'KNOWN',
    drawing_state: 'CURRENT',
    category,
    close: '10.00',
    H: '12.00',
    M: '10.00',
    L: '8.00',
    direction: 'DOWN',
    basis: 'PREVIOUS_LOCK',
    near_tags: [],
    intraday_tags: [],
    new_crossing: newCrossing,
    distance_percent: { H: distH, M: distM, L: distL },
    reasons: [],
    structure_id: 's1',
  });
  const rows = [
    ...Array.from({ length: 70 }, (_, i) =>
      row(String(100000 + i), 'NEAR_L', String((i * 0.02).toFixed(2)), '-8.0', '-16.0'),
    ),
    row('000003', 'BELOW', '-1.20', '-9.0', '-17.0'),
    row('000004', 'NEAR_M', '9.0', '0.30', '-8.0'),
    row('000005', 'ABOVE', '25.0', '12.0', '1.50', 'UP'),
  ];
  const summary = summarizeFullMarketGolden({
    schema: 'stock.golden-projection.daily.screen.v1',
    dataset_id: '0123456789abcdef',
    source_dataset_id: '0123456789abcdef',
    as_of: '2026-12-28',
    rule_id: 'GOLDEN_V21_HYBRID_DAILY_V4',
    policy_sha256: 'a'.repeat(64),
    universe_total: rows.length,
    rows,
  });
  assert.ok(summary);
  assert.equal(summary.counts.nearL, 70);
  assert.equal(summary.nearLRows.length, 70); // NOT prematurely sliced to 60!
  assert.equal(summary.counts.belowNear, 1);
  assert.equal(summary.belowNearRows[0].code, '000003');
  assert.equal(summary.breakoutRows[0].code, '000005');
});
