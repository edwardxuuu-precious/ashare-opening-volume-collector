import { authRead } from './auth-fetch.ts';
import {
  parseMarketManifest,
  parseMarketScreen,
  type MarketManifest,
  type MarketScreenRow,
} from './chip-market.ts';
import {
  concentrationPublicationReader,
  type ConcentrationPublication,
} from './concentration-publication.ts';
import type { ConcentrationRow } from './concentration-screen.ts';
import {
  parseProjectionManifest,
  parseProjectionScreening,
  type ProjectionManifest,
  type ProjectionRow,
  type ProjectionScreening,
} from './golden-projection.ts';
import {
  computeTechnicalSnapshot,
  type BearishShadowTrendline,
  type TechnicalSnapshot,
} from './technical-overlays.ts';
import {
  parseDailyManifest,
  parseDailyScreening,
  type DailyRow,
  type DailySignalState,
} from './trend-daily.ts';
import {
  analyzeDayStructure,
  computeVolumeMetrics,
  ETF_DATASET,
  isEtfCode,
  locateSpace,
  observeVideoLayers,
  parseGoldenManifest,
  parseIndexFrame,
  parseMarketStockFrame,
  parseStockCatalog,
  resolveSymbolName,
  verifyEtfStock,
  type EffectiveKStatus,
  type StockCatalogItem,
  type VerifiedVideoStock,
  type VideoBar,
  type VideoIndexCode,
  type VideoManifest,
  type VolumeSignal,
} from './video-space.ts';
import { uniquePoolCodes, type SectorPool } from './sector-pools.ts';

const FLOAT_EPS = 1e-9;

export type BottomHitKind = 'CLOSE_NEAR' | 'LOW_PROBE' | null;

export type SectorMemberMetrics = {
  readonly code: string;
  readonly name: string;
  readonly date: string;
  readonly marketAsOf: string;
  readonly asOfMatch: boolean;
  readonly staleReason: 'ETF_SNAPSHOT' | 'CARRIED_CLOSE' | null;
  readonly close: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly returnPct: number | null;
  readonly lastSessionReturnPct: number | null;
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
  readonly volBottom5d2x: boolean;
  readonly volSignal: VolumeSignal;
  readonly isVol2x: boolean;
  readonly isVol3x: boolean;
  readonly isKeyVol12x: boolean;
  readonly isShrink12x: boolean;
  readonly gentleExpand: boolean;
  readonly turnoverPct: number | null;
  readonly turnoverTier: TechnicalSnapshot['turnoverTier'];
  readonly boll3xBreakout: boolean;
  readonly pullbackMatched: boolean;
  readonly pullbackBreakoutDate: string | null;
  readonly trendlineStatus: BearishShadowTrendline['status'] | null;
  readonly rulerReady: boolean;
  readonly risingExtended: boolean;
  readonly scale: 'PARENT' | 'HALF' | null;
  readonly rulerAmplitudePct: number | null;
  readonly isEffectiveK: boolean;
  readonly effectiveKStatus: EffectiveKStatus;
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
  readonly closeAboveRefConfirmed: boolean;
  readonly recentLimitUpCount: number;
  readonly chipScreenPass: boolean;
  readonly chipStablePass: boolean;
  readonly chipAboveMeanCost: boolean;
  readonly concentrationStreakDays: number | null;
  readonly concentration20Pass: boolean;
  readonly trendCategory: DailySignalState | null;
};

export type SectorRegime = '强势主升' | '稳健多头' | '分化震荡' | '转弱警戒';

export type FloorBucketSummary = {
  readonly risingHigh: number; // upperK <= -2
  readonly risingFirst: number; // upperK === -1
  readonly baseBox: number; // upperK === 0
  readonly downShallow: number; // upperK 1..2
  readonly downDeep: number; // upperK >= 3
  readonly pending: number;
};

export type SectorPoolSummary = {
  readonly pool: SectorPool;
  readonly total: number;
  readonly loaded: number;
  readonly currentLoaded: number;
  readonly staleCount: number;
  readonly avgReturnPct: number | null;
  readonly medianReturnPct: number | null;
  readonly avgTurnoverPct: number | null;
  readonly upCount: number;
  readonly downCount: number;
  readonly limitUpCount: number;
  readonly bigDropCount: number;
  readonly down3DaysCount: number;
  readonly aboveMa5Count: number;
  readonly ma5Total: number;
  readonly aboveMa5Pct: number;
  readonly aboveMa10Count: number;
  readonly ma10Total: number;
  readonly aboveMa10Pct: number;
  readonly belowBothMaCount: number;
  readonly belowBothMaTotal: number;
  readonly belowBothMaPct: number;
  readonly vol2xCount: number;
  readonly vol3xCount: number;
  readonly gentleExpandCount: number;
  readonly pullbackCount: number;
  readonly boll3xCount: number;
  readonly conc20Count: number | null;
  readonly rulerReadyCount: number;
  readonly risingExtendedCount: number;
  readonly effectiveKCount: number;
  readonly above50Count: number;
  readonly above50Pct: number;
  readonly above50TwoDaysCount: number;
  readonly nearBottomCloseCount: number;
  readonly nearBottomProbeCount: number;
  readonly nearBottomCount: number;
  readonly floorBuckets: FloorBucketSummary;
  readonly regime: SectorRegime;
};

export type HedgeStatus = 'RISK_OFF' | 'NEUTRAL' | 'RISK_ON';

export type HedgeBarometerSummary = {
  readonly total: number;
  readonly loaded: number;
  readonly validCount: number;
  readonly staleCount: number;
  readonly hasSufficientSample: boolean;
  readonly redCount: number;
  readonly greenCount: number;
  readonly flatCount: number;
  readonly avgReturnPct: number | null;
  readonly vol2xCount: number;
  readonly status: HedgeStatus;
  readonly label: string;
  readonly members: readonly SectorMemberMetrics[];
};

export type MacroIndexSnapshot = {
  readonly code: VideoIndexCode;
  readonly name: string;
  readonly date: string;
  readonly asOfMatch: boolean;
  readonly close: number;
  readonly returnPct: number | null;
  readonly aboveMa5: boolean | null;
  readonly aboveMa10: boolean | null;
  readonly floorLabel: string;
  readonly above50: boolean | null;
};

export type MacroGateState = 'OPEN' | 'CAUTIOUS' | 'DEFENSIVE';

export type MacroGateSummary = {
  readonly state: MacroGateState;
  readonly label: string;
  readonly reason: string;
  readonly activeNonBankSectors: number;
  readonly totalCoreSectors: number;
  readonly indices: readonly MacroIndexSnapshot[];
};

export type FullMarketGoldenSummary = {
  readonly asOf: string;
  readonly total: number;
  readonly counts: {
    readonly nearL: number;
    readonly belowNear: number;
    readonly nearM: number;
    readonly nearH: number;
    readonly above: number;
    readonly below: number;
    readonly current: number;
  };
  readonly nearLRows: readonly ProjectionRow[];
  readonly belowNearRows: readonly ProjectionRow[];
  readonly nearMidRows: readonly ProjectionRow[];
  readonly breakoutRows: readonly ProjectionRow[];
};

export type CrossModuleSyncStatus = {
  readonly concentrationSynced: boolean;
  readonly concentrationNote: string | null;
  readonly trendSynced: boolean;
  readonly trendNote: string | null;
  readonly indicesSynced: boolean;
};

export type SectorDashboardData = {
  readonly asOf: string;
  readonly datasetId: string;
  readonly catalog: readonly StockCatalogItem[];
  readonly validCodes: ReadonlySet<string>;
  readonly membersByCode: ReadonlyMap<string, SectorMemberMetrics>;
  readonly failedCodes: readonly string[];
  readonly indices: readonly MacroIndexSnapshot[];
  readonly fullMarketGolden: FullMarketGoldenSummary | null;
  readonly goldenError: string | null;
  readonly syncStatus: CrossModuleSyncStatus;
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
  marketAsOf,
  previousSessionDate,
  chipRow = null,
  concentrationRow = null,
  trendRow = null,
}: {
  code: string;
  name: string;
  history: readonly VideoBar[];
  marketAsOf?: string;
  previousSessionDate?: string;
  chipRow?: MarketScreenRow | null;
  concentrationRow?: ConcentrationRow | null;
  trendRow?: DailyRow | null;
}): SectorMemberMetrics {
  const last = history.at(-1);
  if (!last) throw Error(`标的 ${code} 缺少有效日线。`);
  const effectiveAsOf = marketAsOf ?? last.date;
  const asOfMatch = last.date === effectiveAsOf;
  const staleReason: SectorMemberMetrics['staleReason'] = asOfMatch
    ? null
    : isEtfCode(code)
      ? 'ETF_SNAPSHOT'
      : 'CARRIED_CLOSE';

  const prev = history.length >= 2 ? history[history.length - 2] : null;
  const bar3Ago = history.length >= 4 ? history[history.length - 4] : null;
  const bar20Ago = history.length >= 21 ? history[history.length - 21] : null;
  const close = Number(last.close);
  const open = Number(last.open);
  const high = Number(last.high);
  const low = Number(last.low);
  const prevClose = prev ? Number(prev.close) : null;
  const lastSessionReturnPct =
    prevClose && prevClose > 0 ? (close / prevClose - 1) * 100 : null;
  const returnPct = asOfMatch ? lastSessionReturnPct : null;
  const ret3dPct =
    bar3Ago && Number(bar3Ago.close) > 0
      ? (close / Number(bar3Ago.close) - 1) * 100
      : null;
  const ret20dPct =
    bar20Ago && Number(bar20Ago.close) > 0
      ? (close / Number(bar20Ago.close) - 1) * 100
      : null;
  const isLimitUp =
    asOfMatch &&
    (chipRow?.recent_limit_up_dates.includes(last.date) ??
      (lastSessionReturnPct !== null &&
        lastSessionReturnPct >= (is20PctBoard(code) ? 19.5 : 9.8) - FLOAT_EPS));
  const isBigDrop =
    asOfMatch &&
    lastSessionReturnPct !== null &&
    lastSessionReturnPct <= -7 + FLOAT_EPS;
  let down3Days = false;
  if (asOfMatch && history.length >= 4) {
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
  const tech = computeTechnicalSnapshot(history, last.date);

  const concValid =
    concentrationRow !== null &&
    (concentrationRow.values[20] !== null ||
      concentrationRow.groups[20] !== 'UNKNOWN');
  const concentrationStreakDays = concValid ? concentrationRow.streak_days : null;
  const concentration20Pass = concentrationRow?.groups[20] === 'PASS';
  const trendCategory = trendRow?.signal_state ?? null;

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
    // Single consistent canonical cell: when closing exactly ON a boundary B(k),
    // treat it as sitting on the floor of the upper adjacent cell [B(k-1), B(k)] so
    // upper > middle > lower holds strictly, distToBottom = 0%, and above50 = false (never contradictory).
    const activeCell =
      obs.location.onBoundary && obs.location.adjacent
        ? obs.location.adjacent
        : obs.location;
    const upperPrice = activeCell.upper.price;
    const midPrice = activeCell.middle.price;
    const lowerPrice = activeCell.lower.price;
    const cellK = activeCell.upper.k;
    const above50 = close >= midPrice - 1e-10;
    const consecutivePrevSession =
      prev !== null &&
      typeof previousSessionDate === 'string' &&
      previousSessionDate.length > 0 &&
      prev.date === previousSessionDate;
    let above50TwoDays = false;
    if (above50 && consecutivePrevSession && prevClose !== null && prevClose > 0) {
      const prevLoc = locateSpace(obs.ruler, prevClose);
      const prevCell =
        prevLoc.onBoundary && prevLoc.adjacent ? prevLoc.adjacent : prevLoc;
      const prevAbove50 = prevClose >= prevCell.middle.price - 1e-10;
      // Strictly same cell + consecutive trading session + both closes >= that cell's 50% middle
      above50TwoDays = cellK === prevCell.upper.k && prevAbove50;
    }
    const distToMidPct = (close / midPrice - 1) * 100;
    const distToBottomPct = (close / lowerPrice - 1) * 100;
    const lowDistToBottomPct = (low / lowerPrice - 1) * 100;
    // Post-close confirmation: yesterday closed at/below/near reference, today opened & closed strictly above
    const closeAboveRefConfirmed =
      asOfMatch &&
      consecutivePrevSession &&
      prevClose !== null &&
      prevClose <= obs.reference.price * 1.005 &&
      obs.reference.open.side === 'ABOVE' &&
      obs.reference.close.side === 'ABOVE';
    const floorLabel =
      obs.source.kind === 'HALF'
        ? `半格 S(${cellK})–S(${activeCell.lower.k})`
        : cellK <= -4
          ? `3楼顶上方（B(${cellK + 1})–B(${cellK})）`
          : cellK === -3
            ? '3楼区间（2楼顶→3楼顶）'
            : cellK === -2
              ? '2楼区间（1楼顶→2楼顶）'
              : cellK === -1
                ? '1楼区间（箱顶→1楼顶）'
                : cellK === 0
                  ? '基准箱体（0–1层）'
                  : `下行第 ${cellK} 格`;
    return {
      code,
      name,
      date: last.date,
      marketAsOf: effectiveAsOf,
      asOfMatch,
      staleReason,
      close,
      open,
      high,
      low,
      returnPct,
      lastSessionReturnPct,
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
      volBottom5d2x: volume.ratio5d5d !== null && volume.ratio5d5d >= 2 - FLOAT_EPS,
      volSignal: volume.signal,
      isVol2x: volume.ratio1d !== null && volume.ratio1d >= 2 - FLOAT_EPS,
      isVol3x: volume.ratio1d !== null && volume.ratio1d >= 3 - FLOAT_EPS,
      isKeyVol12x: volume.ratio1d !== null && volume.ratio1d >= 1.2 - FLOAT_EPS,
      isShrink12x: volume.ratio1d !== null && volume.ratio1d <= 1 / 1.2 + FLOAT_EPS,
      gentleExpand: volume.gentleExpand,
      turnoverPct: tech.turnoverPct,
      turnoverTier: tech.turnoverTier,
      boll3xBreakout: tech.boll3xBreakout,
      pullbackMatched: tech.pullback.matched,
      pullbackBreakoutDate: tech.pullback.breakoutDate,
      trendlineStatus: tech.trendline?.status ?? null,
      rulerReady: true,
      risingExtended: Boolean(obs.risingExtended?.aboveRootHigh),
      scale: obs.source.kind === 'HALF' ? 'HALF' : 'PARENT',
      rulerAmplitudePct: structure.rulerAmplitudePct,
      isEffectiveK: structure.isEffectiveK,
      effectiveKStatus: structure.effectiveKStatus,
      floorK: cellK,
      floorLabel,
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
      closeAboveRefConfirmed,
      recentLimitUpCount: chipRow?.recent_limit_up_dates.length ?? 0,
      chipScreenPass: chipRow?.screen_status === 'PASS',
      chipStablePass: chipRow?.chip_unchanged_status === 'PASS',
      chipAboveMeanCost: chipRow?.above_mean_cost_status === 'PASS',
      concentrationStreakDays,
      concentration20Pass,
      trendCategory,
    };
  }
  return {
    code,
    name,
    date: last.date,
    marketAsOf: effectiveAsOf,
    asOfMatch,
    staleReason,
    close,
    open,
    high,
    low,
    returnPct,
    lastSessionReturnPct,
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
    volBottom5d2x: volume.ratio5d5d !== null && volume.ratio5d5d >= 2 - FLOAT_EPS,
    volSignal: volume.signal,
    isVol2x: volume.ratio1d !== null && volume.ratio1d >= 2 - FLOAT_EPS,
    isVol3x: volume.ratio1d !== null && volume.ratio1d >= 3 - FLOAT_EPS,
    isKeyVol12x: volume.ratio1d !== null && volume.ratio1d >= 1.2 - FLOAT_EPS,
    isShrink12x: volume.ratio1d !== null && volume.ratio1d <= 1 / 1.2 + FLOAT_EPS,
    gentleExpand: volume.gentleExpand,
    turnoverPct: tech.turnoverPct,
    turnoverTier: tech.turnoverTier,
    boll3xBreakout: tech.boll3xBreakout,
    pullbackMatched: tech.pullback.matched,
    pullbackBreakoutDate: tech.pullback.breakoutDate,
    trendlineStatus: tech.trendline?.status ?? null,
    rulerReady: false,
    risingExtended: false,
    scale: null,
    rulerAmplitudePct: null,
    isEffectiveK: false,
    effectiveKStatus: 'FLOATING',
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
    closeAboveRefConfirmed: false,
    recentLimitUpCount: chipRow?.recent_limit_up_dates.length ?? 0,
    chipScreenPass: chipRow?.screen_status === 'PASS',
    chipStablePass: chipRow?.chip_unchanged_status === 'PASS',
    chipAboveMeanCost: chipRow?.above_mean_cost_status === 'PASS',
    concentrationStreakDays,
    concentration20Pass,
    trendCategory,
  };
}

export function classifyBottomHit(
  member: SectorMemberMetrics,
  thresholdPct: number,
): BottomHitKind {
  if (!member.asOfMatch || !member.rulerReady || member.distToBottomPct === null)
    return null;
  if (
    member.distToBottomPct >= -1.5 - FLOAT_EPS &&
    member.distToBottomPct <= thresholdPct + FLOAT_EPS
  )
    return 'CLOSE_NEAR';
  if (
    member.lowDistToBottomPct !== null &&
    member.lowDistToBottomPct >= -2.5 - FLOAT_EPS &&
    member.lowDistToBottomPct <= thresholdPct + FLOAT_EPS &&
    member.distToBottomPct <= thresholdPct + 2.5 + FLOAT_EPS
  )
    return 'LOW_PROBE';
  return null;
}

export function isNearBottomCandidate(
  member: SectorMemberMetrics,
  thresholdPct: number,
): boolean {
  return classifyBottomHit(member, thresholdPct) !== null;
}

export function summarizeFloorDistribution(
  members: readonly SectorMemberMetrics[],
): FloorBucketSummary {
  let risingHigh = 0;
  let risingFirst = 0;
  let baseBox = 0;
  let downShallow = 0;
  let downDeep = 0;
  let pending = 0;
  for (const m of members) {
    if (!m.rulerReady || m.floorK === null) {
      pending++;
    } else if (m.floorK <= -2) {
      risingHigh++;
    } else if (m.floorK === -1) {
      risingFirst++;
    } else if (m.floorK === 0) {
      baseBox++;
    } else if (m.floorK <= 2) {
      downShallow++;
    } else {
      downDeep++;
    }
  }
  return { risingHigh, risingFirst, baseBox, downShallow, downDeep, pending };
}

export function summarizeSectorPool(
  pool: SectorPool,
  members: readonly SectorMemberMetrics[],
  bottomThresholdPct = 3,
  concentrationSynced = true,
): SectorPoolSummary {
  const loaded = members.length;
  // Strictly compute daily breadth on current-session members only (never mix stale ETF / suspended bars)
  const currentMembers = members.filter((m) => m.asOfMatch);
  const currentLoaded = currentMembers.length;
  const staleCount = loaded - currentLoaded;

  const returns = currentMembers
    .map((m) => m.returnPct)
    .filter((v): v is number => v !== null);
  const avgReturnPct = returns.length
    ? returns.reduce((sum, v) => sum + v, 0) / returns.length
    : null;
  const medianReturnPct = median(returns);
  const turnovers = currentMembers
    .map((m) => m.turnoverPct)
    .filter((v): v is number => v !== null);
  const avgTurnoverPct = turnovers.length
    ? turnovers.reduce((sum, v) => sum + v, 0) / turnovers.length
    : null;

  const upCount = returns.filter((v) => v > 0).length;
  const downCount = returns.filter((v) => v < 0).length;
  const limitUpCount = currentMembers.filter((m) => m.isLimitUp).length;
  const bigDropCount = currentMembers.filter((m) => m.isBigDrop).length;
  const down3DaysCount = currentMembers.filter((m) => m.down3Days).length;

  const ma5Ready = currentMembers.filter((m) => m.aboveMa5 !== null);
  const aboveMa5Count = ma5Ready.filter((m) => m.aboveMa5).length;
  const ma10Ready = currentMembers.filter((m) => m.aboveMa10 !== null);
  const aboveMa10Count = ma10Ready.filter((m) => m.aboveMa10).length;
  const bothMaReady = currentMembers.filter(
    (m) => m.aboveMa5 !== null && m.aboveMa10 !== null,
  );
  const belowBothMaCount = bothMaReady.filter((m) => m.belowBothMa).length;
  const aboveMa5Pct = ma5Ready.length
    ? (aboveMa5Count / ma5Ready.length) * 100
    : 0;
  const aboveMa10Pct = ma10Ready.length
    ? (aboveMa10Count / ma10Ready.length) * 100
    : 0;
  const belowBothMaPct = bothMaReady.length
    ? (belowBothMaCount / bothMaReady.length) * 100
    : 0;

  const vol2xCount = currentMembers.filter((m) => m.isVol2x).length;
  const vol3xCount = currentMembers.filter((m) => m.isVol3x).length;
  const gentleExpandCount = currentMembers.filter((m) => m.gentleExpand).length;
  const pullbackCount = currentMembers.filter((m) => m.pullbackMatched).length;
  const boll3xCount = currentMembers.filter((m) => m.boll3xBreakout).length;
  const conc20Count = concentrationSynced
    ? currentMembers.filter((m) => m.concentration20Pass).length
    : null;

  const rulerReady = currentMembers.filter((m) => m.rulerReady);
  const rulerReadyCount = rulerReady.length;
  const risingExtendedCount = rulerReady.filter((m) => m.risingExtended).length;
  const effectiveKCount = rulerReady.filter((m) => m.isEffectiveK).length;
  const above50Count = rulerReady.filter((m) => m.above50).length;
  const above50Pct = rulerReadyCount
    ? (above50Count / rulerReadyCount) * 100
    : 0;
  const above50TwoDaysCount = rulerReady.filter((m) => m.above50TwoDays).length;
  let nearBottomCloseCount = 0;
  let nearBottomProbeCount = 0;
  for (const m of rulerReady) {
    const hit = classifyBottomHit(m, bottomThresholdPct);
    if (hit === 'CLOSE_NEAR') nearBottomCloseCount++;
    else if (hit === 'LOW_PROBE') nearBottomProbeCount++;
  }
  const nearBottomCount = nearBottomCloseCount + nearBottomProbeCount;
  const floorBuckets = summarizeFloorDistribution(currentMembers);

  let regime: SectorRegime = '分化震荡';
  if (
    ma5Ready.length > 0 &&
    bothMaReady.length > 0 &&
    rulerReadyCount > 0 &&
    aboveMa5Pct >= 65 &&
    above50Pct >= 55 &&
    bigDropCount === 0
  )
    regime = '强势主升';
  else if (
    ma5Ready.length > 0 &&
    bothMaReady.length > 0 &&
    aboveMa5Pct >= 50 &&
    belowBothMaPct < 35
  )
    regime = '稳健多头';
  else if (
    (bothMaReady.length > 0 && belowBothMaPct >= 50) ||
    (currentLoaded > 0 && down3DaysCount / currentLoaded >= 0.35)
  )
    regime = '转弱警戒';

  return {
    pool,
    total: pool.codes.length,
    loaded,
    currentLoaded,
    staleCount,
    avgReturnPct,
    medianReturnPct,
    avgTurnoverPct,
    upCount,
    downCount,
    limitUpCount,
    bigDropCount,
    down3DaysCount,
    aboveMa5Count,
    ma5Total: ma5Ready.length,
    aboveMa5Pct,
    aboveMa10Count,
    ma10Total: ma10Ready.length,
    aboveMa10Pct,
    belowBothMaCount,
    belowBothMaTotal: bothMaReady.length,
    belowBothMaPct,
    vol2xCount,
    vol3xCount,
    gentleExpandCount,
    pullbackCount,
    boll3xCount,
    conc20Count,
    rulerReadyCount,
    risingExtendedCount,
    effectiveKCount,
    above50Count,
    above50Pct,
    above50TwoDaysCount,
    nearBottomCloseCount,
    nearBottomProbeCount,
    nearBottomCount,
    floorBuckets,
    regime,
  };
}

export function summarizeHedgeBarometer(
  members: readonly SectorMemberMetrics[],
  total: number,
): HedgeBarometerSummary {
  const loaded = members.length;
  const valid = members.filter((m) => m.asOfMatch && m.returnPct !== null);
  const validCount = valid.length;
  const staleCount = loaded - members.filter((m) => m.asOfMatch).length;
  const returns = valid.map((m) => m.returnPct as number);
  const redCount = returns.filter((v) => v > 0).length;
  const greenCount = returns.filter((v) => v < 0).length;
  const flatCount = validCount - redCount - greenCount;
  const avgReturnPct = returns.length
    ? returns.reduce((sum, v) => sum + v, 0) / returns.length
    : null;
  const vol2xCount = valid.filter((m) => m.isVol2x).length;
  const minSample = Math.max(1, Math.ceil(total * 0.56));
  const hasSufficientSample = validCount >= minSample;
  let status: HedgeStatus = 'NEUTRAL';
  let label = !hasSufficientSample
    ? '避险样本不足 · 暂不判向'
    : '避险中性 · 正常观察';
  if (hasSufficientSample) {
    if (redCount >= Math.ceil(validCount * 0.56)) {
      status = 'RISK_OFF';
      label = '避险偏强 · 题材谨慎';
    } else if (
      redCount <= Math.floor(validCount * 0.34) &&
      greenCount > redCount &&
      redCount + greenCount >= Math.ceil(validCount * 0.5)
    ) {
      status = 'RISK_ON';
      label = '避险回落 · 利好题材';
    }
  }
  return {
    total,
    loaded,
    validCount,
    staleCount,
    hasSufficientSample,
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

export function summarizeMacroGate({
  indices,
  sectorSummaries,
  hedge,
}: {
  indices: readonly MacroIndexSnapshot[];
  sectorSummaries: readonly SectorPoolSummary[];
  hedge: HedgeBarometerSummary | null;
}): MacroGateSummary {
  const eligibleSectors = sectorSummaries.filter((s) => s.ma5Total > 0);
  const totalCoreSectors = eligibleSectors.length;
  const activeNonBankSectors = eligibleSectors.filter(
    (s) => s.aboveMa5Pct >= 50,
  ).length;
  const strongSectors = eligibleSectors.filter(
    (s) => s.regime === '强势主升' || s.regime === '稳健多头',
  ).length;
  const validIndices = indices.filter(
    (i) => i.asOfMatch && i.aboveMa5 !== null,
  );
  const indexAboveMa5 = validIndices.filter((i) => i.aboveMa5 === true).length;
  const macroEvidenceReady =
    validIndices.length === 2 &&
    hedge !== null &&
    hedge.hasSufficientSample &&
    totalCoreSectors > 0;

  let state: MacroGateState = 'CAUTIOUS';
  let label = '结构分化 · 轻仓控节奏';
  let reason = `核心主线中 ${activeNonBankSectors}/${totalCoreSectors} 条板块半数以上站上 MA5`;

  if (totalCoreSectors === 0) {
    state = 'CAUTIOUS';
    label = '广度样本待就绪 · 谨慎观察';
    reason = '核心主线暂缺少有效 MA5 样本，不作开仓判向。';
  } else if (!macroEvidenceReady) {
    state = 'CAUTIOUS';
    label = '关键宏观样本未齐 · 谨慎观察';
    reason = `双指数或避险反指有效样本未齐全（当前活跃主线 ${activeNonBankSectors}/${totalCoreSectors} 条），暂降级为谨慎观察。`;
  } else if (activeNonBankSectors === 0) {
    state = 'DEFENSIVE';
    label = '防守观望 · 无非银行主线沿 MA5 推进';
    reason = `全部 ${totalCoreSectors} 条有效核心主线均不足半数站上 MA5，按纪律控仓观望。`;
  } else if (hedge.status === 'RISK_OFF') {
    state = 'CAUTIOUS';
    label = '避险偏强 · 题材切忌追高';
    reason = `避险篮子偏强（${hedge.redCount}/${hedge.validCount} 红盘），仅围绕主线有效 K 低吸。`;
  } else if (strongSectors >= 1 && indexAboveMa5 >= 1) {
    state = 'OPEN';
    label = '环境可参与 · 聚焦活跃主线';
    reason = `${activeNonBankSectors}/${totalCoreSectors} 条核心主线沿 MA5 推进，且大盘指数与避险反指未形成压制。`;
  }

  return {
    state,
    label,
    reason,
    activeNonBankSectors,
    totalCoreSectors,
    indices,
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
  const nearLRows: ProjectionRow[] = [];
  const belowNearRows: ProjectionRow[] = [];
  const nearMidRows: ProjectionRow[] = [];
  const breakoutRows: ProjectionRow[] = [];
  for (const row of rows) {
    if (row.drawing_state === 'CURRENT') current++;
    if (row.category === 'NEAR_L') {
      nearL++;
      nearLRows.push(row);
    } else if (row.category === 'NEAR_M') {
      nearM++;
      nearMidRows.push(row);
    } else if (row.category === 'NEAR_H') {
      nearH++;
    } else if (row.category === 'ABOVE') {
      above++;
      breakoutRows.push(row);
    } else if (row.category === 'BELOW') {
      below++;
      const dL =
        row.distance_percent.L !== null ? Number(row.distance_percent.L) : null;
      if (dL !== null && dL >= -2 - FLOAT_EPS) belowNearRows.push(row);
    }
  }
  nearLRows.sort(
    (a, b) =>
      absDist(a.distance_percent.L) - absDist(b.distance_percent.L) ||
      a.code.localeCompare(b.code),
  );
  belowNearRows.sort(
    (a, b) =>
      absDist(a.distance_percent.L) - absDist(b.distance_percent.L) ||
      a.code.localeCompare(b.code),
  );
  nearMidRows.sort(
    (a, b) =>
      absDist(a.distance_percent.M) - absDist(b.distance_percent.M) ||
      a.code.localeCompare(b.code),
  );
  breakoutRows.sort((a, b) => {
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
    counts: {
      nearL,
      belowNear: belowNearRows.length,
      nearM,
      nearH,
      above,
      below,
      current,
    },
    nearLRows,
    belowNearRows,
    nearMidRows,
    breakoutRows,
  };
}

const MAX_HISTORY_CACHE = 300;
const historyCache = new Map<string, readonly VideoBar[]>();

export function clearSectorHistoryCache(): void {
  historyCache.clear();
}

function setHistoryCache(key: string, bars: readonly VideoBar[]): void {
  if (historyCache.has(key)) historyCache.delete(key);
  historyCache.set(key, bars);
  if (historyCache.size > MAX_HISTORY_CACHE) {
    const oldest = historyCache.keys().next().value;
    if (oldest !== undefined) historyCache.delete(oldest);
  }
}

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

export const SECTOR_FETCH_DEFAULTS = {
  concurrency: 4,
  minRequestIntervalMs: 240,
} as const;

function waitPacing(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchMemberHistory(
  code: string,
  manifest: MarketManifest,
  signal: AbortSignal,
  forceRefresh: boolean,
): Promise<{ history: readonly VideoBar[]; fromCache: boolean }> {
  const cacheKey = isEtfCode(code)
    ? `${ETF_DATASET}:${code}`
    : `${manifest.dataset_id}:${code}`;
  if (!forceRefresh) {
    const cached = historyCache.get(cacheKey);
    if (cached) return { history: cached, fromCache: true };
  }
  if (isEtfCode(code)) {
    const raw = await readAuthedJson(
      `/data/golden-projection/daily/${ETF_DATASET}/${code}.json`,
      signal,
    );
    const verified = await verifyEtfStock(code, raw);
    setHistoryCache(cacheKey, verified.history);
    return { history: verified.history, fromCache: false };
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
  setHistoryCache(cacheKey, frame.history);
  return { history: frame.history, fromCache: false };
}

function summarizeIndexSnapshot(
  code: VideoIndexCode,
  name: string,
  history: readonly VideoBar[],
  marketAsOf: string,
): MacroIndexSnapshot {
  const last = history.at(-1)!;
  const prev = history.length >= 2 ? history[history.length - 2] : null;
  const close = Number(last.close);
  const prevClose = prev ? Number(prev.close) : null;
  const ma5 = meanClose(history, 5);
  const ma10 = meanClose(history, 10);
  const synthetic: VerifiedVideoStock = {
    code,
    name,
    symbolKind: 'index',
    provider: 'BAOSTOCK_INDEX',
    asOf: last.date,
    dataset: '0000000000000000',
    sourceDataset: '0000000000000000',
    frozen: null,
    history,
    autoHistory: { kind: 'ready', history, historyStartDate: history[0].date },
  };
  const obs = observeVideoLayers(
    synthetic,
    last.date,
    { kind: 'AUTO_PREVIOUS_CLOSE' },
    { kind: 'RULE' },
  ).observation;
  const floorLabel =
    obs.kind === 'ready' ? analyzeDayStructure(obs).floorLabel : '标尺待确认';
  const above50 =
    obs.kind === 'ready'
      ? obs.location.onBoundary || close >= obs.location.middle.price - 1e-10
      : null;
  return {
    code,
    name,
    date: last.date,
    asOfMatch: last.date === marketAsOf,
    close,
    returnPct:
      prevClose && prevClose > 0 ? (close / prevClose - 1) * 100 : null,
    aboveMa5: ma5 !== null ? close >= ma5 : null,
    aboveMa10: ma10 !== null ? close >= ma10 : null,
    floorLabel,
    above50,
  };
}

export async function loadSectorDashboard({
  pools,
  signal,
  onProgress,
  concurrency = SECTOR_FETCH_DEFAULTS.concurrency,
  minRequestIntervalMs = SECTOR_FETCH_DEFAULTS.minRequestIntervalMs,
  forceRefresh = false,
}: {
  pools: readonly SectorPool[];
  signal: AbortSignal;
  onProgress?: (progress: { done: number; total: number }) => void;
  concurrency?: number;
  minRequestIntervalMs?: number;
  forceRefresh?: boolean;
}): Promise<SectorDashboardData> {
  if (forceRefresh) clearSectorHistoryCache();

  const concReader = concentrationPublicationReader((path, s) =>
    readAuthedJson(path, s),
  );

  const [
    chipsManifestRaw,
    catalogRaw,
    goldenManifestResult,
    concManifestResult,
    trendManifestResult,
  ] = await Promise.all([
    readAuthedJson('/data/chips/daily/manifest.json', signal),
    readAuthedJson('/data/stocks.json', signal),
    readAuthedJson('/data/golden-projection/daily/manifest.json', signal)
      .then((raw) => ({
        ok: true as const,
        manifest: parseProjectionManifest(raw),
        videoIndexManifest: parseGoldenManifest(raw),
      }))
      .catch((err: unknown) => ({
        ok: false as const,
        message: err instanceof Error ? err.message : '全市场每日画线暂不可读',
      })),
    concReader
      .readManifest(signal)
      .then((pub) => ({ ok: true as const, pub }))
      .catch(() => ({ ok: false as const })),
    readAuthedJson('/data/trend-volume/daily/manifest.json', signal)
      .then((raw) => ({ ok: true as const, manifest: parseDailyManifest(raw) }))
      .catch(() => ({ ok: false as const })),
  ]);

  const chipsManifest = parseMarketManifest(chipsManifestRaw);
  const catalog = parseStockCatalog(catalogRaw);
  const validCodes = new Set<string>(catalog.map((item) => item.code));
  validCodes.add('588170');

  const concAligned =
    concManifestResult.ok &&
    concManifestResult.pub.as_of === chipsManifest.as_of &&
    concManifestResult.pub.dataset_id === chipsManifest.dataset_id;
  const trendAligned =
    trendManifestResult.ok &&
    trendManifestResult.manifest.as_of === chipsManifest.as_of &&
    trendManifestResult.manifest.source_dataset_id === chipsManifest.dataset_id &&
    !trendManifestResult.manifest.source_generation_stale;

  const [
    chipsRows,
    goldenScreeningResult,
    concScanResult,
    trendScreeningResult,
    indexSnapshots,
  ] = await Promise.all([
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
            message:
              err instanceof Error ? err.message : '全市场每日画线明细暂不可读',
          }))
      : Promise.resolve({
          ok: false as const,
          message: goldenManifestResult.message,
        }),
    concAligned
      ? concReader
          .readPayload(
            (concManifestResult as { ok: true; pub: ConcentrationPublication }).pub,
            signal,
          )
          .then((scan) => ({ ok: true as const, scan }))
          .catch(() => ({ ok: false as const }))
      : Promise.resolve({ ok: false as const }),
    trendAligned
      ? readAuthedJson(
          `/data/trend-volume/daily/${trendManifestResult.manifest.dataset_id}/screening.json`,
          signal,
        )
          .then((raw) => ({
            ok: true as const,
            screening: parseDailyScreening(raw, trendManifestResult.manifest),
          }))
          .catch(() => ({ ok: false as const }))
      : Promise.resolve({ ok: false as const }),
    goldenManifestResult.ok
      ? Promise.all(
          (
            [
              ['sh000001', '上证指数'],
              ['sz399006', '创业板指'],
            ] as const
          ).map(async ([code, name]) => {
            try {
              const raw = await readAuthedJson(
                `/data/golden-projection/daily/${goldenManifestResult.manifest.dataset_id}/${code}.json`,
                signal,
              );
              const frame = parseIndexFrame(
                raw,
                code,
                goldenManifestResult.videoIndexManifest,
              );
              return summarizeIndexSnapshot(
                code,
                name,
                frame.history,
                chipsManifest.as_of,
              );
            } catch {
              return null;
            }
          }),
        ).then((items) =>
          items.filter((i): i is MacroIndexSnapshot => i !== null),
        )
      : Promise.resolve<MacroIndexSnapshot[]>([]),
  ]);

  const chipMap = new Map<string, MarketScreenRow>();
  for (const row of chipsRows) chipMap.set(row.security_id, row);

  const concMap = new Map<string, ConcentrationRow>();
  if (concScanResult.ok) {
    for (const row of concScanResult.scan.rows) concMap.set(row.security_id, row);
  }

  const trendMap = new Map<string, DailyRow>();
  if (trendScreeningResult.ok) {
    for (const row of trendScreeningResult.screening.rows)
      trendMap.set(row.code, row);
  }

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
        const startedAt = Date.now();
        let fetchedLive = false;
        try {
          const { history, fromCache } = await fetchMemberHistory(
            code,
            chipsManifest,
            signal,
            forceRefresh,
          );
          fetchedLive = !fromCache;
          if (signal.aborted) return;
          const chipRow = chipMap.get(code) ?? null;
          const name = chipRow?.name ?? resolveSymbolName(code, catalog);
          membersByCode.set(
            code,
            analyzeSectorMember({
              code,
              name,
              history,
              marketAsOf: chipsManifest.as_of,
              previousSessionDate: chipsManifest.previous_date,
              chipRow,
              concentrationRow: concMap.get(code) ?? null,
              trendRow: trendMap.get(code) ?? null,
            }),
          );
        } catch {
          fetchedLive = true;
          if (signal.aborted) return;
          failedCodes.push(code);
        } finally {
          done++;
          if (!signal.aborted)
            onProgress?.({ done, total: requestedCodes.length });
        }
        if (fetchedLive && minRequestIntervalMs > 0 && cursor < requestedCodes.length && !signal.aborted) {
          const remaining = minRequestIntervalMs - (Date.now() - startedAt);
          if (remaining > 0) await waitPacing(remaining, signal);
        }
      }
    },
  );
  await Promise.all(workers);

  const concentrationNote = concScanResult.ok
    ? null
    : !concManifestResult.ok
      ? '集中度目录暂不可读'
      : concAligned
        ? '集中度明细读取失败，暂留空'
        : concManifestResult.pub.as_of !== chipsManifest.as_of
          ? `集中度日期（${concManifestResult.pub.as_of}）与今日行情不一致，暂留空`
          : '集中度与今日筹码批次未对齐，暂留空';
  const trendNote = trendScreeningResult.ok
    ? null
    : !trendManifestResult.ok
      ? '趋势量价目录暂不可读'
      : trendAligned
        ? '趋势量价明细读取失败，暂留空'
        : trendManifestResult.manifest.source_generation_stale
          ? '趋势量价正在等待新批次重算，暂留空'
          : trendManifestResult.manifest.as_of !== chipsManifest.as_of
            ? `趋势量价日期（${trendManifestResult.manifest.as_of}）与今日行情不一致，暂留空`
            : '趋势量价来源批次与今日行情不一致，暂留空';

  return {
    asOf: chipsManifest.as_of,
    datasetId: chipsManifest.dataset_id,
    catalog,
    validCodes,
    membersByCode,
    failedCodes,
    indices: indexSnapshots,
    fullMarketGolden: goldenScreeningResult.ok
      ? summarizeFullMarketGolden(goldenScreeningResult.screening)
      : null,
    goldenError: goldenScreeningResult.ok ? null : goldenScreeningResult.message,
    syncStatus: {
      concentrationSynced: concScanResult.ok,
      concentrationNote,
      trendSynced: trendScreeningResult.ok,
      trendNote,
      indicesSynced:
        indexSnapshots.length === 2 &&
        indexSnapshots.every((i) => i.asOfMatch),
    },
  };
}
