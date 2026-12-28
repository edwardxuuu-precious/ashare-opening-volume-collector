import { authRead } from './auth-fetch.ts';
import {
  parseMarketManifest,
  parseMarketScreen,
  type MarketManifest,
  type MarketScreenRow,
} from './chip-market.ts';
import {
  parseProjectionManifest,
  parseProjectionScreening,
  type ProjectionManifest,
  type ProjectionRow,
  type ProjectionScreening,
} from './golden-projection.ts';
import {
  analyzeDayStructure,
  computeVolumeMetrics,
  ETF_DATASET,
  isEtfCode,
  observeVideoLayers,
  parseMarketStockFrame,
  parseStockCatalog,
  resolveSymbolName,
  verifyEtfStock,
  type StockCatalogItem,
  type VerifiedVideoStock,
  type VideoBar,
  type VideoManifest,
  type VolumeSignal,
} from './video-space.ts';
import { uniquePoolCodes, type SectorPool } from './sector-pools.ts';

export type SectorMemberMetrics = {
  readonly code: string;
  readonly name: string;
  readonly date: string;
  readonly close: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly returnPct: number | null;
  readonly ret3dPct: number | null;
  readonly ret20dPct: number | null;
  readonly isLimitUp: boolean;
  readonly isBigDrop: boolean;
  readonly down3Days: boolean;
  readonly ma5: number | null;
  readonly ma10: number | null;
  readonly aboveMa5: boolean | null;
  readonly aboveMa10: boolean | null;
  readonly belowBothMa: boolean;
  readonly volRatio1d: number | null;
  readonly volRatioMa5: number | null;
  readonly volRatio5d5d: number | null;
  readonly volSignal: VolumeSignal;
  readonly isVol2x: boolean;
  readonly isVol3x: boolean;
  readonly isKeyVol12x: boolean;
  readonly isShrink12x: boolean;
  readonly gentleExpand: boolean;
  readonly rulerReady: boolean;
  readonly risingExtended: boolean;
  readonly scale: 'PARENT' | 'HALF' | null;
  readonly rulerAmplitudePct: number | null;
  readonly isEffectiveK: boolean;
  readonly floorK: number | null;
  readonly floorLabel: string;
  readonly upperPrice: number | null;
  readonly midPrice: number | null;
  readonly lowerPrice: number | null;
  readonly referenceK: number | null;
  readonly referencePrice: number | null;
  readonly above50: boolean;
  readonly above50TwoDays: boolean;
  readonly distToMidPct: number | null;
  readonly distToBottomPct: number | null;
  readonly lowDistToBottomPct: number | null;
  readonly openConfirmLabel: string;
  readonly pokeStatus: string;
  readonly t1Confirmed: boolean;
  readonly recentLimitUpCount: number;
  readonly chipScreenPass: boolean;
  readonly chipStablePass: boolean;
};

export type SectorRegime = '强势主升' | '稳健多头' | '分化震荡' | '转弱警戒';

export type SectorPoolSummary = {
  readonly pool: SectorPool;
  readonly total: number;
  readonly loaded: number;
  readonly avgReturnPct: number | null;
  readonly medianReturnPct: number | null;
  readonly upCount: number;
  readonly downCount: number;
  readonly limitUpCount: number;
  readonly bigDropCount: number;
  readonly down3DaysCount: number;
  readonly aboveMa5Count: number;
  readonly aboveMa5Pct: number;
  readonly aboveMa10Count: number;
  readonly aboveMa10Pct: number;
  readonly belowBothMaCount: number;
  readonly belowBothMaPct: number;
  readonly vol2xCount: number;
  readonly vol3xCount: number;
  readonly gentleExpandCount: number;
  readonly rulerReadyCount: number;
  readonly risingExtendedCount: number;
  readonly effectiveKCount: number;
  readonly above50Count: number;
  readonly above50Pct: number;
  readonly above50TwoDaysCount: number;
  readonly nearBottomCount: number;
  readonly regime: SectorRegime;
};

export type HedgeStatus = 'RISK_OFF' | 'NEUTRAL' | 'RISK_ON';

export type HedgeBarometerSummary = {
  readonly total: number;
  readonly loaded: number;
  readonly redCount: number;
  readonly greenCount: number;
  readonly flatCount: number;
  readonly avgReturnPct: number | null;
  readonly vol2xCount: number;
  readonly status: HedgeStatus;
  readonly label: string;
  readonly members: readonly SectorMemberMetrics[];
};

export type FullMarketGoldenSummary = {
  readonly asOf: string;
  readonly total: number;
  readonly counts: {
    readonly nearL: number;
    readonly nearM: number;
    readonly nearH: number;
    readonly above: number;
    readonly below: number;
    readonly current: number;
  };
  readonly nearBottomRows: readonly ProjectionRow[];
  readonly nearMidRows: readonly ProjectionRow[];
  readonly breakoutRows: readonly ProjectionRow[];
};

export type SectorDashboardData = {
  readonly asOf: string;
  readonly datasetId: string;
  readonly catalog: readonly StockCatalogItem[];
  readonly validCodes: ReadonlySet<string>;
  readonly membersByCode: ReadonlyMap<string, SectorMemberMetrics>;
  readonly failedCodes: readonly string[];
  readonly fullMarketGolden: FullMarketGoldenSummary | null;
  readonly goldenError: string | null;
};

function is20PctBoard(code: string): boolean {
  return code.startsWith('30') || code.startsWith('68');
}

function meanClose(history: readonly VideoBar[], count: number): number | null {
  if (history.length < count) return null;
  let sum = 0;
  for (let i = history.length - count; i < history.length; i++)
    sum += Number(history[i].close);
  return sum / count;
}

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

export function analyzeSectorMember({
  code,
  name,
  history,
  chipRow = null,
}: {
  code: string;
  name: string;
  history: readonly VideoBar[];
  chipRow?: MarketScreenRow | null;
}): SectorMemberMetrics {
  const last = history.at(-1);
  if (!last) throw Error(`标的 ${code} 缺少有效日线。`);
  const prev = history.length >= 2 ? history[history.length - 2] : null;
  const bar3Ago = history.length >= 4 ? history[history.length - 4] : null;
  const bar20Ago = history.length >= 21 ? history[history.length - 21] : null;
  const close = Number(last.close);
  const open = Number(last.open);
  const high = Number(last.high);
  const low = Number(last.low);
  const prevClose = prev ? Number(prev.close) : null;
  const returnPct =
    prevClose && prevClose > 0 ? (close / prevClose - 1) * 100 : null;
  const ret3dPct =
    bar3Ago && Number(bar3Ago.close) > 0
      ? (close / Number(bar3Ago.close) - 1) * 100
      : null;
  const ret20dPct =
    bar20Ago && Number(bar20Ago.close) > 0
      ? (close / Number(bar20Ago.close) - 1) * 100
      : null;
  const isLimitUp =
    chipRow?.recent_limit_up_dates.includes(last.date) ??
    (returnPct !== null && returnPct >= (is20PctBoard(code) ? 19.5 : 9.8));
  const isBigDrop = returnPct !== null && returnPct <= -7;
  let down3Days = false;
  if (history.length >= 4) {
    const n = history.length;
    down3Days =
      Number(history[n - 1].close) < Number(history[n - 2].close) &&
      Number(history[n - 2].close) < Number(history[n - 3].close) &&
      Number(history[n - 3].close) < Number(history[n - 4].close);
  }
  const ma5 = meanClose(history, 5);
  const ma10 = meanClose(history, 10);
  const aboveMa5 = ma5 !== null ? close >= ma5 : null;
  const aboveMa10 = ma10 !== null ? close >= ma10 : null;
  const belowBothMa = aboveMa5 === false && aboveMa10 === false;
  const volume = computeVolumeMetrics(history, last.date);

  const syntheticStock: VerifiedVideoStock = {
    code,
    name,
    symbolKind: isEtfCode(code) ? 'etf' : 'stock',
    provider: 'THS_UNADJUSTED',
    asOf: last.date,
    dataset: '0000000000000000',
    sourceDataset: '0000000000000000',
    frozen: null,
    history,
    autoHistory: {
      kind: 'ready',
      history,
      historyStartDate: history[0].date,
    },
  };
  const layer = observeVideoLayers(
    syntheticStock,
    last.date,
    { kind: 'AUTO_PREVIOUS_CLOSE' },
    { kind: 'RULE' },
  );
  const obs = layer.observation;
  if (obs.kind === 'ready') {
    const structure = analyzeDayStructure(obs);
    const upperPrice = obs.location.upper.price;
    const midPrice = obs.location.middle.price;
    const lowerPrice = obs.location.lower.price;
    const above50 = close >= midPrice;
    const above50TwoDays =
      above50 && prevClose !== null && prevClose >= midPrice;
    const distToMidPct = (close / midPrice - 1) * 100;
    const distToBottomPct = (close / lowerPrice - 1) * 100;
    const lowDistToBottomPct = (low / lowerPrice - 1) * 100;
    const t1Confirmed =
      obs.reference.open.side === 'ABOVE' &&
      obs.reference.close.side === 'ABOVE';
    return {
      code,
      name,
      date: last.date,
      close,
      open,
      high,
      low,
      returnPct,
      ret3dPct,
      ret20dPct,
      isLimitUp,
      isBigDrop,
      down3Days,
      ma5,
      ma10,
      aboveMa5,
      aboveMa10,
      belowBothMa,
      volRatio1d: volume.ratio1d,
      volRatioMa5: volume.ratioMa5,
      volRatio5d5d: volume.ratio5d5d,
      volSignal: volume.signal,
      isVol2x: volume.ratio1d !== null && volume.ratio1d >= 2,
      isVol3x: volume.ratio1d !== null && volume.ratio1d >= 3,
      isKeyVol12x: volume.ratio1d !== null && volume.ratio1d >= 1.2,
      isShrink12x: volume.ratio1d !== null && volume.ratio1d <= 1 / 1.2,
      gentleExpand: volume.gentleExpand,
      rulerReady: true,
      risingExtended: Boolean(obs.risingExtended),
      scale: obs.source.kind === 'HALF' ? 'HALF' : 'PARENT',
      rulerAmplitudePct: structure.rulerAmplitudePct,
      isEffectiveK: structure.isEffectiveK,
      floorK: obs.location.upper.k,
      floorLabel: structure.floorLabel,
      upperPrice,
      midPrice,
      lowerPrice,
      referenceK: obs.reference.k,
      referencePrice: obs.reference.price,
      above50,
      above50TwoDays,
      distToMidPct,
      distToBottomPct,
      lowDistToBottomPct,
      openConfirmLabel: structure.openConfirmLabel,
      pokeStatus: structure.pokeStatus,
      t1Confirmed,
      recentLimitUpCount: chipRow?.recent_limit_up_dates.length ?? 0,
      chipScreenPass: chipRow?.screen_status === 'PASS',
      chipStablePass: chipRow?.chip_unchanged_status === 'PASS',
    };
  }
  return {
    code,
    name,
    date: last.date,
    close,
    open,
    high,
    low,
    returnPct,
    ret3dPct,
    ret20dPct,
    isLimitUp,
    isBigDrop,
    down3Days,
    ma5,
    ma10,
    aboveMa5,
    aboveMa10,
    belowBothMa,
    volRatio1d: volume.ratio1d,
    volRatioMa5: volume.ratioMa5,
    volRatio5d5d: volume.ratio5d5d,
    volSignal: volume.signal,
    isVol2x: volume.ratio1d !== null && volume.ratio1d >= 2,
    isVol3x: volume.ratio1d !== null && volume.ratio1d >= 3,
    isKeyVol12x: volume.ratio1d !== null && volume.ratio1d >= 1.2,
    isShrink12x: volume.ratio1d !== null && volume.ratio1d <= 1 / 1.2,
    gentleExpand: volume.gentleExpand,
    rulerReady: false,
    risingExtended: false,
    scale: null,
    rulerAmplitudePct: null,
    isEffectiveK: false,
    floorK: null,
    floorLabel: '标尺待确认',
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
    openConfirmLabel: '标尺待确认',
    pokeStatus: '标尺待确认',
    t1Confirmed: false,
    recentLimitUpCount: chipRow?.recent_limit_up_dates.length ?? 0,
    chipScreenPass: chipRow?.screen_status === 'PASS',
    chipStablePass: chipRow?.chip_unchanged_status === 'PASS',
  };
}

export function isNearBottomCandidate(
  member: SectorMemberMetrics,
  thresholdPct: number,
): boolean {
  if (!member.rulerReady || member.distToBottomPct === null) return false;
  const closeNear =
    member.distToBottomPct >= -1.5 && member.distToBottomPct <= thresholdPct;
  const lowNear =
    member.lowDistToBottomPct !== null &&
    member.lowDistToBottomPct >= -2.5 &&
    member.lowDistToBottomPct <= thresholdPct &&
    member.distToBottomPct <= thresholdPct + 2.5;
  return closeNear || lowNear;
}

export function summarizeSectorPool(
  pool: SectorPool,
  members: readonly SectorMemberMetrics[],
  bottomThresholdPct = 3,
): SectorPoolSummary {
  const loaded = members.length;
  const returns = members
    .map((m) => m.returnPct)
    .filter((v): v is number => v !== null);
  const avgReturnPct = returns.length
    ? returns.reduce((sum, v) => sum + v, 0) / returns.length
    : null;
  const medianReturnPct = median(returns);
  const upCount = returns.filter((v) => v > 0).length;
  const downCount = returns.filter((v) => v < 0).length;
  const limitUpCount = members.filter((m) => m.isLimitUp).length;
  const bigDropCount = members.filter((m) => m.isBigDrop).length;
  const down3DaysCount = members.filter((m) => m.down3Days).length;
  const ma5Ready = members.filter((m) => m.aboveMa5 !== null);
  const aboveMa5Count = ma5Ready.filter((m) => m.aboveMa5).length;
  const ma10Ready = members.filter((m) => m.aboveMa10 !== null);
  const aboveMa10Count = ma10Ready.filter((m) => m.aboveMa10).length;
  const belowBothMaCount = members.filter((m) => m.belowBothMa).length;
  const aboveMa5Pct = ma5Ready.length
    ? (aboveMa5Count / ma5Ready.length) * 100
    : 0;
  const aboveMa10Pct = ma10Ready.length
    ? (aboveMa10Count / ma10Ready.length) * 100
    : 0;
  const belowBothMaPct = loaded ? (belowBothMaCount / loaded) * 100 : 0;
  const vol2xCount = members.filter((m) => m.isVol2x).length;
  const vol3xCount = members.filter((m) => m.isVol3x).length;
  const gentleExpandCount = members.filter((m) => m.gentleExpand).length;
  const rulerReady = members.filter((m) => m.rulerReady);
  const rulerReadyCount = rulerReady.length;
  const risingExtendedCount = rulerReady.filter((m) => m.risingExtended).length;
  const effectiveKCount = rulerReady.filter((m) => m.isEffectiveK).length;
  const above50Count = rulerReady.filter((m) => m.above50).length;
  const above50Pct = rulerReadyCount
    ? (above50Count / rulerReadyCount) * 100
    : 0;
  const above50TwoDaysCount = rulerReady.filter((m) => m.above50TwoDays).length;
  const nearBottomCount = rulerReady.filter((m) =>
    isNearBottomCandidate(m, bottomThresholdPct),
  ).length;

  let regime: SectorRegime = '分化震荡';
  if (aboveMa5Pct >= 65 && above50Pct >= 55 && bigDropCount === 0)
    regime = '强势主升';
  else if (aboveMa5Pct >= 50 && belowBothMaPct < 35) regime = '稳健多头';
  else if (belowBothMaPct >= 50 || (loaded > 0 && down3DaysCount / loaded >= 0.35))
    regime = '转弱警戒';

  return {
    pool,
    total: pool.codes.length,
    loaded,
    avgReturnPct,
    medianReturnPct,
    upCount,
    downCount,
    limitUpCount,
    bigDropCount,
    down3DaysCount,
    aboveMa5Count,
    aboveMa5Pct,
    aboveMa10Count,
    aboveMa10Pct,
    belowBothMaCount,
    belowBothMaPct,
    vol2xCount,
    vol3xCount,
    gentleExpandCount,
    rulerReadyCount,
    risingExtendedCount,
    effectiveKCount,
    above50Count,
    above50Pct,
    above50TwoDaysCount,
    nearBottomCount,
    regime,
  };
}

export function summarizeHedgeBarometer(
  members: readonly SectorMemberMetrics[],
  total: number,
): HedgeBarometerSummary {
  const loaded = members.length;
  const returns = members
    .map((m) => m.returnPct)
    .filter((v): v is number => v !== null);
  const redCount = returns.filter((v) => v > 0).length;
  const greenCount = returns.filter((v) => v < 0).length;
  const flatCount = loaded - redCount - greenCount;
  const avgReturnPct = returns.length
    ? returns.reduce((sum, v) => sum + v, 0) / returns.length
    : null;
  const vol2xCount = members.filter((m) => m.isVol2x).length;
  let status: HedgeStatus = 'NEUTRAL';
  let label = '避险中性 · 正常观察';
  if (loaded > 0 && redCount >= Math.ceil(loaded * 0.56)) {
    status = 'RISK_OFF';
    label = '避险偏强 · 题材谨慎';
  } else if (loaded > 0 && redCount <= Math.floor(loaded * 0.34)) {
    status = 'RISK_ON';
    label = '避险回落 · 利好题材';
  }
  return {
    total,
    loaded,
    redCount,
    greenCount,
    flatCount,
    avgReturnPct,
    vol2xCount,
    status,
    label,
    members,
  };
}

function absDist(raw: string | null): number {
  if (raw === null) return Number.POSITIVE_INFINITY;
  const n = Math.abs(Number(raw));
  return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
}

export function summarizeFullMarketGolden(
  screening: ProjectionScreening | null,
): FullMarketGoldenSummary | null {
  if (!screening) return null;
  const rows = screening.rows;
  let nearL = 0;
  let nearM = 0;
  let nearH = 0;
  let above = 0;
  let below = 0;
  let current = 0;
  const nearBottom: ProjectionRow[] = [];
  const nearMid: ProjectionRow[] = [];
  const breakout: ProjectionRow[] = [];
  for (const row of rows) {
    if (row.drawing_state === 'CURRENT') current++;
    if (row.category === 'NEAR_L') {
      nearL++;
      nearBottom.push(row);
    } else if (row.category === 'NEAR_M') {
      nearM++;
      nearMid.push(row);
    } else if (row.category === 'NEAR_H') {
      nearH++;
    } else if (row.category === 'ABOVE') {
      above++;
      breakout.push(row);
    } else if (row.category === 'BELOW') {
      below++;
      const dL = row.distance_percent.L !== null ? Number(row.distance_percent.L) : null;
      if (dL !== null && dL >= -2) nearBottom.push(row);
    }
  }
  nearBottom.sort(
    (a, b) =>
      absDist(a.distance_percent.L) - absDist(b.distance_percent.L) ||
      a.code.localeCompare(b.code),
  );
  nearMid.sort(
    (a, b) =>
      absDist(a.distance_percent.M) - absDist(b.distance_percent.M) ||
      a.code.localeCompare(b.code),
  );
  breakout.sort((a, b) => {
    const aNew = a.new_crossing === 'UP' ? 0 : 1;
    const bNew = b.new_crossing === 'UP' ? 0 : 1;
    if (aNew !== bNew) return aNew - bNew;
    return (
      absDist(a.distance_percent.H) - absDist(b.distance_percent.H) ||
      a.code.localeCompare(b.code)
    );
  });
  return {
    asOf: screening.as_of,
    total: screening.universe_total,
    counts: { nearL, nearM, nearH, above, below, current },
    nearBottomRows: nearBottom.slice(0, 60),
    nearMidRows: nearMid.slice(0, 60),
    breakoutRows: breakout.slice(0, 60),
  };
}

const historyCache = new Map<string, readonly VideoBar[]>();

function readAuthedJson(path: string, signal: AbortSignal): Promise<unknown> {
  const base = (process.env.NEXT_PUBLIC_DATA_BASE || '').replace(/\/$/, '');
  return authRead(base + path, { signal, cache: 'no-store' }, async (response) => {
    if (!response.ok)
      throw Error(
        response.status === 401
          ? '登录已失效，请重新登录。'
          : response.status === 404
            ? `行情端点不存在（${path}）。`
            : `行情读取失败（HTTP ${response.status}）。`,
      );
    const input: unknown = await response.json();
    return input;
  });
}

async function fetchMemberHistory(
  code: string,
  manifest: MarketManifest,
  signal: AbortSignal,
): Promise<readonly VideoBar[]> {
  const cacheKey = isEtfCode(code)
    ? `${ETF_DATASET}:${code}`
    : `${manifest.dataset_id}:${code}`;
  const cached = historyCache.get(cacheKey);
  if (cached) return cached;
  if (isEtfCode(code)) {
    const raw = await readAuthedJson(
      `/data/golden-projection/daily/${ETF_DATASET}/${code}.json`,
      signal,
    );
    const verified = await verifyEtfStock(code, raw);
    historyCache.set(cacheKey, verified.history);
    return verified.history;
  }
  const raw = await readAuthedJson(
    `/data/chips/daily/${manifest.dataset_id}/${code}.json`,
    signal,
  );
  const videoManifest: VideoManifest = {
    dataset: manifest.dataset_id,
    sourceDataset: manifest.dataset_id,
    asOf: manifest.as_of,
  };
  const frame = parseMarketStockFrame(raw, code, videoManifest);
  historyCache.set(cacheKey, frame.history);
  return frame.history;
}

export async function loadSectorDashboard({
  pools,
  signal,
  onProgress,
  concurrency = 10,
}: {
  pools: readonly SectorPool[];
  signal: AbortSignal;
  onProgress?: (progress: { done: number; total: number }) => void;
  concurrency?: number;
}): Promise<SectorDashboardData> {
  const [chipsManifestRaw, catalogRaw, goldenManifestResult] = await Promise.all([
    readAuthedJson('/data/chips/daily/manifest.json', signal),
    readAuthedJson('/data/stocks.json', signal),
    readAuthedJson('/data/golden-projection/daily/manifest.json', signal)
      .then((raw) => ({ ok: true as const, manifest: parseProjectionManifest(raw) }))
      .catch((err: unknown) => ({
        ok: false as const,
        message: err instanceof Error ? err.message : '全市场每日画线暂不可读',
      })),
  ]);
  const chipsManifest = parseMarketManifest(chipsManifestRaw);
  const catalog = parseStockCatalog(catalogRaw);
  const validCodes = new Set<string>(catalog.map((item) => item.code));
  validCodes.add('588170');

  const [chipsRows, goldenScreeningResult] = await Promise.all([
    readAuthedJson(
      `/data/chips/daily/${chipsManifest.dataset_id}/screening.json`,
      signal,
    ).then((raw) => parseMarketScreen(raw, chipsManifest)),
    goldenManifestResult.ok
      ? readAuthedJson(
          `/data/golden-projection/daily/${goldenManifestResult.manifest.dataset_id}/screening.json`,
          signal,
        )
          .then((raw) => ({
            ok: true as const,
            screening: parseProjectionScreening(
              raw,
              goldenManifestResult.manifest as ProjectionManifest,
            ),
          }))
          .catch((err: unknown) => ({
            ok: false as const,
            message: err instanceof Error ? err.message : '全市场每日画线明细暂不可读',
          }))
      : Promise.resolve({
          ok: false as const,
          message: goldenManifestResult.message,
        }),
  ]);

  const chipMap = new Map<string, MarketScreenRow>();
  for (const row of chipsRows) chipMap.set(row.security_id, row);

  const requestedCodes = uniquePoolCodes(pools).filter((code) =>
    validCodes.has(code),
  );
  const membersByCode = new Map<string, SectorMemberMetrics>();
  const failedCodes: string[] = [];
  let done = 0;
  onProgress?.({ done: 0, total: requestedCodes.length });

  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, Math.max(1, requestedCodes.length)) },
    async () => {
      while (cursor < requestedCodes.length) {
        if (signal.aborted) return;
        const code = requestedCodes[cursor++];
        try {
          const history = await fetchMemberHistory(code, chipsManifest, signal);
          if (signal.aborted) return;
          const chipRow = chipMap.get(code) ?? null;
          const name = chipRow?.name ?? resolveSymbolName(code, catalog);
          membersByCode.set(
            code,
            analyzeSectorMember({ code, name, history, chipRow }),
          );
        } catch {
          if (signal.aborted) return;
          failedCodes.push(code);
        } finally {
          done++;
          if (!signal.aborted)
            onProgress?.({ done, total: requestedCodes.length });
        }
      }
    },
  );
  await Promise.all(workers);

  return {
    asOf: chipsManifest.as_of,
    datasetId: chipsManifest.dataset_id,
    catalog,
    validCodes,
    membersByCode,
    failedCodes,
    fullMarketGolden: goldenScreeningResult.ok
      ? summarizeFullMarketGolden(goldenScreeningResult.screening)
      : null,
    goldenError: goldenScreeningResult.ok ? null : goldenScreeningResult.message,
  };
}
