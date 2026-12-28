import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SECTOR_POOLS,
  parseCodeInput,
  sanitizeStoredPools,
  uniquePoolCodes,
} from '../../src/lib/sector-pools.ts';
import {
  analyzeSectorMember,
  isNearBottomCandidate,
  summarizeFullMarketGolden,
  summarizeHedgeBarometer,
  summarizeSectorPool,
} from '../../src/lib/sectors.ts';
import { sitePagePath, sitePaths } from '../../src/lib/site-routes.ts';

function makePlatformHistory(length = 70) {
  const data = Array.from({ length }, (_, i) => ({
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

test('sitePaths includes /sectors route cleanly', () => {
  assert.ok(sitePaths.includes('/sectors'));
  assert.equal(sitePagePath('/sectors'), '/sectors');
  assert.equal(sitePagePath('/sectors/'), '/sectors');
});

test('default sector pools contain 82 unique verified codes with core and hedge pools', () => {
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

test('analyzeSectorMember computes MA5/MA10, 2x/3x volume, rising extension, and 50%/bottom metrics', () => {
  const data = makePlatformHistory(35);
  // Surge upward past H=100 on days 28-34 to retire root and enter risingExtended
  for (let i = 28; i < 35; i++) {
    const c = 104 + (i - 28) * 5;
    data[i] = {
      ...data[i],
      open: String(c - 1),
      high: String(c + 1),
      low: String(c - 2),
      close: String(c),
      volume_shares: i === 34 ? '3200' : '1000',
    };
  }
  const m = analyzeSectorMember({
    code: '002724',
    name: '海洋王',
    history: data,
    chipRow: null,
  });
  assert.equal(m.rulerReady, true);
  assert.equal(m.risingExtended, true);
  assert.equal(m.aboveMa5, true);
  assert.equal(m.aboveMa10, true);
  assert.equal(m.belowBothMa, false);
  assert.equal(m.isVol3x, true);
  assert.equal(m.isVol2x, true);
  assert.ok(m.volRatio1d > 3.1 && m.volRatio1d < 3.3);
  assert.ok(m.floorK !== null && m.floorK < 0);
  assert.ok(m.rulerAmplitudePct !== null && m.rulerAmplitudePct >= 10);
});

test('summarizeSectorPool and isNearBottomCandidate aggregate breadth and bottom distance', () => {
  const data = makePlatformHistory(35);
  // Day 34 pulls right back to L=90 (within 1.5% of lower boundary)
  data[33] = { ...data[33], open: '92', high: '93', low: '90.5', close: '91' };
  data[34] = {
    ...data[34],
    open: '91',
    high: '92',
    low: '89.8',
    close: '91.2',
    volume_shares: '2200',
  };
  const m1 = analyzeSectorMember({ code: '300502', name: '新易盛', history: data });
  assert.equal(m1.rulerReady, true);
  assert.equal(isNearBottomCandidate(m1, 3), true);

  const summary = summarizeSectorPool(
    {
      id: 'test',
      name: '测试池',
      role: 'core',
      description: '',
      codes: ['300502'],
    },
    [m1],
    3,
  );
  assert.equal(summary.loaded, 1);
  assert.equal(summary.vol2xCount, 1);
  assert.equal(summary.nearBottomCount, 1);
});

test('summarizeHedgeBarometer classifies RISK_OFF, RISK_ON, and NEUTRAL accurately', () => {
  const makeMember = (code, returnPct) => ({
    code,
    name: code,
    date: '2026-12-25',
    close: 10,
    open: 10,
    high: 10.2,
    low: 9.8,
    returnPct,
    ret3dPct: 0,
    ret20dPct: 0,
    isLimitUp: false,
    isBigDrop: false,
    down3Days: false,
    ma5: 10,
    ma10: 10,
    aboveMa5: true,
    aboveMa10: true,
    belowBothMa: false,
    volRatio1d: 1,
    volRatioMa5: 1,
    volRatio5d5d: 1,
    volSignal: 'NORMAL',
    isVol2x: false,
    isVol3x: false,
    isKeyVol12x: false,
    isShrink12x: false,
    gentleExpand: false,
    rulerReady: false,
    risingExtended: false,
    scale: null,
    rulerAmplitudePct: null,
    isEffectiveK: false,
    floorK: null,
    floorLabel: '',
    upperPrice: null,
    midPrice: null,
    lowerPrice: null,
    referenceK: null,
    referencePrice: null,
    above50: false,
    above50TwoDays: false,
    distToMidPct: null,
    distToBottomPct: null,
    lowDistToBottomPct: null,
    openConfirmLabel: '',
    pokeStatus: '',
    t1Confirmed: false,
    recentLimitUpCount: 0,
    chipScreenPass: false,
    chipStablePass: false,
  });

  const riskOff = summarizeHedgeBarometer(
    [1, 1, 1, 1, 1, 1, -1, -1, -1].map((r, i) => makeMember(`60000${i}`, r)),
    9,
  );
  assert.equal(riskOff.status, 'RISK_OFF');
  assert.equal(riskOff.redCount, 6);

  const riskOn = summarizeHedgeBarometer(
    [1, 1, -1, -1, -1, -1, -1, -1, -1].map((r, i) => makeMember(`60000${i}`, r)),
    9,
  );
  assert.equal(riskOn.status, 'RISK_ON');
  assert.equal(riskOn.redCount, 2);

  const neutral = summarizeHedgeBarometer(
    [1, 1, 1, 1, -1, -1, -1, -1, -1].map((r, i) => makeMember(`60000${i}`, r)),
    9,
  );
  assert.equal(neutral.status, 'NEUTRAL');
});

test('summarizeFullMarketGolden counts categories and sorts near-bottom tightly', () => {
  const row = (code, category, distL, distM, distH, newCrossing = 'NONE') => ({
    code,
    name: `股${code}`,
    as_of: '2026-12-25',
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
  const summary = summarizeFullMarketGolden({
    schema: 'stock.golden-projection.daily.screen.v1',
    dataset_id: '0123456789abcdef',
    source_dataset_id: '0123456789abcdef',
    as_of: '2026-12-25',
    rule_id: 'GOLDEN_V21_HYBRID_DAILY_V4',
    policy_sha256: 'a'.repeat(64),
    universe_total: 4,
    rows: [
      row('000001', 'NEAR_L', '1.80', '-8.0', '-16.0'),
      row('000002', 'NEAR_L', '0.45', '-9.0', '-17.0'),
      row('000003', 'NEAR_M', '9.0', '0.30', '-8.0'),
      row('000004', 'ABOVE', '25.0', '12.0', '1.50', 'UP'),
    ],
  });
  assert.ok(summary);
  assert.equal(summary.counts.nearL, 2);
  assert.equal(summary.counts.nearM, 1);
  assert.equal(summary.counts.above, 1);
  assert.equal(summary.nearBottomRows[0].code, '000002');
  assert.equal(summary.breakoutRows[0].code, '000004');
});
