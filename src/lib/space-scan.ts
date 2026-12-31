import {
  boundaryAt,
  computeVolumeMetrics,
  observeVideoLayers,
  type VerifiedVideoStock,
} from './video-space.ts';

export const SPACE_SCAN_SCHEMA = 'stock.video-space.scan.v1';
export const SPACE_SCAN_PUBLICATION_SCHEMA =
  'stock.video-space.scan.publication.v1';
export const SPACE_SCAN_RULE_VERSION = 'space-scan.big-grid-parent.v1';

export type SpaceScanBucket = 'FLOOR_SHRINK' | 'LINE_SURGE' | 'FLOOR_NEAR';
export type SpaceScanBoard = 'MAIN' | 'GEM' | 'STAR' | 'BSE';
export type FloorTouchKind = 'CLOSE_NEAR' | 'LOW_TOUCH' | 'NONE';
export type SurgeBand = 'SURGE_3_5X' | 'SURGE_5X_PLUS' | 'NONE';

export type SpaceScanRow = {
  readonly code: string;
  readonly name: string;
  readonly board: SpaceScanBoard;
  readonly is_st: boolean;
  readonly close: number;
  readonly pct_change: number | null;
  readonly turnover_pct: number | null;
  readonly ruler_h: number;
  readonly ruler_l: number;
  readonly ruler_source: 'AUTO' | 'LOWER' | 'WAVE' | 'FIXED';
  readonly grid_amp_pct: number;
  readonly floor_k: number;
  readonly floor_price: number;
  readonly floor_dist_pct: number;
  readonly floor_low_dist_pct: number | null;
  readonly floor_touch: FloorTouchKind;
  readonly key_line_k: number;
  readonly key_line_price: number;
  readonly key_line_is_half: boolean;
  readonly key_line_dist_pct: number;
  readonly ratio_1d: number | null;
  readonly ratio_ma5: number | null;
  readonly ratio_ma20: number | null;
  readonly vol_rank_20: number | null;
  readonly vol_rank_60: number | null;
  readonly surge_peak_ratio: number | null;
  readonly surge_band: SurgeBand;
  readonly buckets: readonly SpaceScanBucket[];
  readonly rising_extended: boolean;
};

export type SpaceScanCounts = {
  readonly universe_total: number;
  readonly evaluated_count: number;
  readonly active_ruler_count: number;
  readonly no_ruler_count: number;
  readonly suspended_count: number;
  readonly limit_down_excluded_count: number;
  readonly matched_unique_count: number;
  readonly buckets: Readonly<Record<SpaceScanBucket, number>>;
};

export type SpaceScanDocument = {
  readonly schema: typeof SPACE_SCAN_SCHEMA;
  readonly rule_version: string;
  readonly dataset_id: string;
  readonly as_of: string;
  readonly generated_at: string;
  readonly counts: SpaceScanCounts;
  readonly rows: readonly SpaceScanRow[];
};

export type SpaceScanPublication = {
  readonly schema: typeof SPACE_SCAN_PUBLICATION_SCHEMA;
  readonly rule_version: string;
  readonly dataset_id: string;
  readonly as_of: string;
  readonly generated_at: string;
  readonly payload_key: string;
  readonly payload_sha256: string;
  readonly counts: SpaceScanCounts;
};

export type SpaceScanEvaluation =
  | { readonly status: 'SUSPENDED' }
  | { readonly status: 'NO_RULER' }
  | {
      readonly status: 'SCANNED';
      readonly limitDownSealed: boolean;
      readonly row: SpaceScanRow | null;
    };

export const FLOOR_NEAR_PCT = 2.0;
export const FLOOR_LOW_TOUCH_CLOSE_MAX_PCT = 4.0;
export const KEY_LINE_SURGE_PCT = 2.5;
export const EXTREME_SHRINK_MA20_MAX = 0.55;
export const EXTREME_SHRINK_RANK20_MAX = 3;
export const EXTREME_SHRINK_MA5_MAX = 0.65;
export const SURGE_MIN_RATIO = 3.0;
export const SURGE_GOLDEN_MAX_RATIO = 5.5;

const round = (value: number, digits = 4) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

export function boardOf(code: string): SpaceScanBoard {
  if (/^(?:60|00)\d{4}$/.test(code)) return 'MAIN';
  if (/^30\d{4}$/.test(code)) return 'GEM';
  if (/^68\d{4}$/.test(code)) return 'STAR';
  return 'BSE';
}

export function isStName(name: string): boolean {
  return /^(?:\*?ST|S\*?ST)/i.test(name.trim());
}

function causalVolumeWindow(
  history: readonly VerifiedVideoStock['history'][number][],
  index: number,
) {
  const current = Number(history[index].volume_shares);
  if (!(Number.isFinite(current) && current > 0)) {
    return {
      ratioMa20: null,
      volRank20: null,
      volRank60: null,
    };
  }
  const prior20: number[] = [];
  for (let i = Math.max(0, index - 20); i < index; i++) {
    const v = Number(history[i].volume_shares);
    if (Number.isFinite(v) && v > 0) prior20.push(v);
  }
  const ratioMa20 =
    prior20.length >= 15
      ? current / (prior20.reduce((sum, v) => sum + v, 0) / prior20.length)
      : null;

  const win20: number[] = [];
  for (let i = Math.max(0, index - 19); i <= index; i++) {
    const v = Number(history[i].volume_shares);
    if (Number.isFinite(v) && v > 0) win20.push(v);
  }
  const volRank20 =
    win20.length >= 15 ? 1 + win20.filter((v) => v < current).length : null;

  const win60: number[] = [];
  for (let i = Math.max(0, index - 59); i <= index; i++) {
    const v = Number(history[i].volume_shares);
    if (Number.isFinite(v) && v > 0) win60.push(v);
  }
  const volRank60 =
    win60.length >= 40 ? 1 + win60.filter((v) => v < current).length : null;

  return { ratioMa20, volRank20, volRank60 };
}

export function evaluateSpaceScanStock(
  stock: VerifiedVideoStock,
  asOf: string,
  stockName?: string,
): SpaceScanEvaluation {
  const history =
    stock.autoHistory?.kind === 'ready'
      ? stock.autoHistory.history
      : stock.history;
  const index = history.findIndex((b) => b.date === asOf);
  if (index < 0) return { status: 'SUSPENDED' };

  const bar = history[index];
  const open = Number(bar.open);
  const high = Number(bar.high);
  const low = Number(bar.low);
  const close = Number(bar.close);
  const volume = Number(bar.volume_shares);
  if (
    !(
      Number.isFinite(open) &&
      open > 0 &&
      Number.isFinite(high) &&
      high > 0 &&
      Number.isFinite(low) &&
      low > 0 &&
      Number.isFinite(close) &&
      close > 0 &&
      Number.isFinite(volume) &&
      volume > 0
    )
  ) {
    return { status: 'SUSPENDED' };
  }

  const layers = observeVideoLayers(
    stock,
    asOf,
    { kind: 'AUTO_PREVIOUS_CLOSE' },
    { kind: 'RULE' },
  );
  if (layers.observation.kind !== 'ready') return { status: 'NO_RULER' };

  const obs = layers.observation;
  if (obs.source.kind === 'HALF') return { status: 'NO_RULER' };

  const { ruler } = obs;
  const lnRatio = Math.log(ruler.H / ruler.L);
  if (!(Number.isFinite(lnRatio) && lnRatio > 0)) return { status: 'NO_RULER' };

  const prevClose = index > 0 ? Number(history[index - 1].close) : null;
  const pctChange =
    prevClose !== null && Number.isFinite(prevClose) && prevClose > 0
      ? ((close - prevClose) / prevClose) * 100
      : null;

  const isLimitDownSealed =
    open === high &&
    high === low &&
    low === close &&
    pctChange !== null &&
    pctChange <= -9.5;

  const uClose = Math.log(ruler.H / close) / lnRatio;
  const uLow = Math.log(ruler.H / low) / lnRatio;
  const uHigh = Math.log(ruler.H / high) / lnRatio;

  // Downward big-grid floor target (k >= 1: B(1)=L, B(2)=1st floor below box, B(3)=2nd floor...)
  const kCloseFloor = Math.max(1, Math.round(uClose));
  const pCloseFloor = boundaryAt(ruler, kCloseFloor);
  const closeToFloorPct = (close / pCloseFloor - 1) * 100;

  const kLowFloor = Math.max(1, Math.round(uLow));
  const pLowFloor = boundaryAt(ruler, kLowFloor);
  const lowToFloorPct = (low / pLowFloor - 1) * 100;
  const closeFromLowFloorPct = (close / pLowFloor - 1) * 100;

  const closeNearFloor = Math.abs(closeToFloorPct) <= FLOOR_NEAR_PCT;
  const lowTouchFloor =
    Math.abs(lowToFloorPct) <= FLOOR_NEAR_PCT &&
    closeFromLowFloorPct >= -FLOOR_NEAR_PCT &&
    closeFromLowFloorPct <= FLOOR_LOW_TOUCH_CLOSE_MAX_PCT;

  let floorK = kCloseFloor;
  let floorPrice = pCloseFloor;
  let floorDistPct = closeToFloorPct;
  let floorLowDistPct: number | null =
    kLowFloor === kCloseFloor ? lowToFloorPct : null;
  let floorTouch: FloorTouchKind = 'NONE';
  if (closeNearFloor) {
    floorTouch = 'CLOSE_NEAR';
  } else if (lowTouchFloor) {
    floorK = kLowFloor;
    floorPrice = pLowFloor;
    floorDistPct = closeFromLowFloorPct;
    floorLowDistPct = lowToFloorPct;
    floorTouch = 'LOW_TOUCH';
  }
  const nearFloor2Pct = floorTouch !== 'NONE';

  // Nearest big-grid integer OR 50% midline (including rising negative k) for 3-5x surge hits
  const sClose = Math.round(uClose * 2) / 2;
  const pKeyClose = boundaryAt(ruler, sClose);
  const closeToKeyPct = (close / pKeyClose - 1) * 100;

  const sLow = Math.round(uLow * 2) / 2;
  const pKeyLow = boundaryAt(ruler, sLow);
  const lowToKeyPct = (low / pKeyLow - 1) * 100;

  const crossedHalfIndex = Math.floor(uLow * 2);
  const highHalfIndex = Math.floor(uHigh * 2);
  const straddlesKeyLine = crossedHalfIndex > highHalfIndex;

  let keyLineK = sClose;
  let keyLinePrice = pKeyClose;
  let keyLineDistPct = closeToKeyPct;
  if (
    Math.abs(closeToKeyPct) > KEY_LINE_SURGE_PCT &&
    Math.abs(lowToKeyPct) <= KEY_LINE_SURGE_PCT
  ) {
    keyLineK = sLow;
    keyLinePrice = pKeyLow;
    keyLineDistPct = (close / pKeyLow - 1) * 100;
  } else if (
    Math.abs(closeToKeyPct) > KEY_LINE_SURGE_PCT &&
    straddlesKeyLine
  ) {
    keyLineK = crossedHalfIndex / 2;
    keyLinePrice = boundaryAt(ruler, keyLineK);
    keyLineDistPct = (close / keyLinePrice - 1) * 100;
  }
  const nearOrCrossKeyLine =
    Math.abs(closeToKeyPct) <= KEY_LINE_SURGE_PCT ||
    Math.abs(lowToKeyPct) <= KEY_LINE_SURGE_PCT ||
    straddlesKeyLine;

  const vol = computeVolumeMetrics(history, asOf);
  const { ratioMa20, volRank20, volRank60 } = causalVolumeWindow(
    history,
    index,
  );

  const isExtremeShrink =
    !isLimitDownSealed &&
    ratioMa20 !== null &&
    ratioMa20 <= EXTREME_SHRINK_MA20_MAX &&
    ((volRank20 !== null && volRank20 <= EXTREME_SHRINK_RANK20_MAX) ||
      (vol.ratioMa5 !== null && vol.ratioMa5 <= EXTREME_SHRINK_MA5_MAX));

  const peakCandidates = [vol.ratio1d, vol.ratioMa5].filter(
    (v): v is number => v !== null && Number.isFinite(v),
  );
  const surgePeakRatio = peakCandidates.length
    ? Math.max(...peakCandidates)
    : null;
  const isSurge3x =
    !isLimitDownSealed &&
    surgePeakRatio !== null &&
    surgePeakRatio >= SURGE_MIN_RATIO &&
    close >= open * 0.995;
  const surgeBand: SurgeBand = !isSurge3x
    ? 'NONE'
    : surgePeakRatio <= SURGE_GOLDEN_MAX_RATIO
      ? 'SURGE_3_5X'
      : 'SURGE_5X_PLUS';

  const buckets: SpaceScanBucket[] = [];
  if (nearFloor2Pct && isExtremeShrink) buckets.push('FLOOR_SHRINK');
  if (nearOrCrossKeyLine && isSurge3x) buckets.push('LINE_SURGE');
  if (nearFloor2Pct && !isLimitDownSealed) buckets.push('FLOOR_NEAR');

  if (!buckets.length) {
    return {
      status: 'SCANNED',
      limitDownSealed: isLimitDownSealed,
      row: null,
    };
  }

  const name = stockName || stock.name || stock.code;
  const rawTurnover =
    bar.turnover_percent !== undefined ? Number(bar.turnover_percent) : null;
  const turnoverPct =
    rawTurnover !== null && Number.isFinite(rawTurnover)
      ? round(rawTurnover, 2)
      : null;

  return {
    status: 'SCANNED',
    limitDownSealed: false,
    row: {
      code: stock.code,
      name,
      board: boardOf(stock.code),
      is_st: isStName(name),
      close: round(close, 4),
      pct_change: pctChange !== null ? round(pctChange, 2) : null,
      turnover_pct: turnoverPct,
      ruler_h: round(ruler.H, 4),
      ruler_l: round(ruler.L, 4),
      ruler_source: obs.source.kind,
      grid_amp_pct: round((ruler.H / ruler.L - 1) * 100, 2),
      floor_k: floorK,
      floor_price: round(floorPrice, 4),
      floor_dist_pct: round(floorDistPct, 2),
      floor_low_dist_pct:
        floorLowDistPct !== null ? round(floorLowDistPct, 2) : null,
      floor_touch: floorTouch,
      key_line_k: keyLineK,
      key_line_price: round(keyLinePrice, 4),
      key_line_is_half: !Number.isInteger(keyLineK),
      key_line_dist_pct: round(keyLineDistPct, 2),
      ratio_1d: vol.ratio1d !== null ? round(vol.ratio1d, 2) : null,
      ratio_ma5: vol.ratioMa5 !== null ? round(vol.ratioMa5, 2) : null,
      ratio_ma20: ratioMa20 !== null ? round(ratioMa20, 2) : null,
      vol_rank_20: volRank20,
      vol_rank_60: volRank60,
      surge_peak_ratio:
        surgePeakRatio !== null ? round(surgePeakRatio, 2) : null,
      surge_band: surgeBand,
      buckets,
      rising_extended: Boolean(obs.risingExtended),
    },
  };
}

export type SpaceScanSort =
  | 'SHRINK'
  | 'SURGE'
  | 'CLOSEST'
  | 'DEPTH'
  | 'AMPLITUDE';

export function sortSpaceScanRows(
  rows: readonly SpaceScanRow[],
  sort: SpaceScanSort,
): SpaceScanRow[] {
  const copy = [...rows];
  copy.sort((a, b) => {
    if (sort === 'SHRINK') {
      const ra = a.ratio_ma20 ?? 99;
      const rb = b.ratio_ma20 ?? 99;
      if (ra !== rb) return ra - rb;
      const rka = a.vol_rank_20 ?? 99;
      const rkb = b.vol_rank_20 ?? 99;
      if (rka !== rkb) return rka - rkb;
      return Math.abs(a.floor_dist_pct) - Math.abs(b.floor_dist_pct);
    }
    if (sort === 'SURGE') {
      const bandA = a.surge_band === 'SURGE_3_5X' ? 0 : 1;
      const bandB = b.surge_band === 'SURGE_3_5X' ? 0 : 1;
      if (bandA !== bandB) return bandA - bandB;
      const sa = a.surge_peak_ratio ?? 0;
      const sb = b.surge_peak_ratio ?? 0;
      if (sa !== sb) return sb - sa;
      return Math.abs(a.key_line_dist_pct) - Math.abs(b.key_line_dist_pct);
    }
    if (sort === 'DEPTH') {
      if (a.floor_k !== b.floor_k) return b.floor_k - a.floor_k;
      return Math.abs(a.floor_dist_pct) - Math.abs(b.floor_dist_pct);
    }
    if (sort === 'AMPLITUDE') {
      if (a.grid_amp_pct !== b.grid_amp_pct)
        return b.grid_amp_pct - a.grid_amp_pct;
      return Math.abs(a.floor_dist_pct) - Math.abs(b.floor_dist_pct);
    }
    const da = Math.abs(a.floor_dist_pct);
    const db = Math.abs(b.floor_dist_pct);
    if (da !== db) return da - db;
    return a.code.localeCompare(b.code);
  });
  return copy;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v);
const isNullNum = (v: unknown): v is number | null => v === null || isNum(v);
const isIsoDay = (v: unknown): v is string =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const isHex16 = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-f0-9]{16}$/.test(v);
const isHex64 = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

function parseCounts(raw: unknown): SpaceScanCounts {
  if (!isObj(raw) || !isObj(raw.buckets))
    throw Error('大格扫描统计字段无效。');
  const keys = [
    'universe_total',
    'evaluated_count',
    'active_ruler_count',
    'no_ruler_count',
    'suspended_count',
    'limit_down_excluded_count',
    'matched_unique_count',
  ] as const;
  for (const k of keys) {
    if (!Number.isSafeInteger(raw[k]) || (raw[k] as number) < 0)
      throw Error(`大格扫描计数 ${k} 无效。`);
  }
  const b = raw.buckets;
  for (const k of ['FLOOR_SHRINK', 'LINE_SURGE', 'FLOOR_NEAR'] as const) {
    if (!Number.isSafeInteger(b[k]) || (b[k] as number) < 0)
      throw Error(`大格扫描分组计数 ${k} 无效。`);
  }
  return {
    universe_total: raw.universe_total as number,
    evaluated_count: raw.evaluated_count as number,
    active_ruler_count: raw.active_ruler_count as number,
    no_ruler_count: raw.no_ruler_count as number,
    suspended_count: raw.suspended_count as number,
    limit_down_excluded_count: raw.limit_down_excluded_count as number,
    matched_unique_count: raw.matched_unique_count as number,
    buckets: {
      FLOOR_SHRINK: b.FLOOR_SHRINK as number,
      LINE_SURGE: b.LINE_SURGE as number,
      FLOOR_NEAR: b.FLOOR_NEAR as number,
    },
  };
}

export function parseSpaceScanPublication(raw: unknown): SpaceScanPublication {
  if (!isObj(raw) || raw.schema !== SPACE_SCAN_PUBLICATION_SCHEMA)
    throw Error('大格扫描发布索引格式无效。');
  if (
    !isHex16(raw.dataset_id) ||
    !isIsoDay(raw.as_of) ||
    typeof raw.generated_at !== 'string' ||
    typeof raw.rule_version !== 'string' ||
    typeof raw.payload_key !== 'string' ||
    !isHex64(raw.payload_sha256)
  ) {
    throw Error('大格扫描发布索引标识字段无效。');
  }
  const expectedKey = `data/chips/daily/${raw.dataset_id}/space-scan-v1.json`;
  if (raw.payload_key !== expectedKey)
    throw Error('大格扫描发布索引路径与批次不匹配。');
  return {
    schema: SPACE_SCAN_PUBLICATION_SCHEMA,
    rule_version: raw.rule_version,
    dataset_id: raw.dataset_id,
    as_of: raw.as_of,
    generated_at: raw.generated_at,
    payload_key: raw.payload_key,
    payload_sha256: raw.payload_sha256,
    counts: parseCounts(raw.counts),
  };
}

export function parseSpaceScanDocument(
  raw: unknown,
  publication?: SpaceScanPublication,
): SpaceScanDocument {
  if (!isObj(raw) || raw.schema !== SPACE_SCAN_SCHEMA)
    throw Error('大格扫描数据格式无效。');
  if (
    !isHex16(raw.dataset_id) ||
    !isIsoDay(raw.as_of) ||
    typeof raw.generated_at !== 'string' ||
    typeof raw.rule_version !== 'string' ||
    !Array.isArray(raw.rows)
  ) {
    throw Error('大格扫描元数据字段无效。');
  }
  if (
    publication &&
    (raw.dataset_id !== publication.dataset_id ||
      raw.as_of !== publication.as_of)
  ) {
    throw Error('大格扫描数据批次与发布索引不一致。');
  }
  const validBoards = new Set<SpaceScanBoard>(['MAIN', 'GEM', 'STAR', 'BSE']);
  const validTouches = new Set<FloorTouchKind>([
    'CLOSE_NEAR',
    'LOW_TOUCH',
    'NONE',
  ]);
  const validSurges = new Set<SurgeBand>([
    'SURGE_3_5X',
    'SURGE_5X_PLUS',
    'NONE',
  ]);
  const validBuckets = new Set<SpaceScanBucket>([
    'FLOOR_SHRINK',
    'LINE_SURGE',
    'FLOOR_NEAR',
  ]);
  const validSources = new Set(['AUTO', 'LOWER', 'WAVE', 'FIXED']);

  const rows: SpaceScanRow[] = raw.rows.map((item) => {
    if (!isObj(item)) throw Error('大格扫描结果行无效。');
    if (
      typeof item.code !== 'string' ||
      !/^\d{6}$/.test(item.code) ||
      typeof item.name !== 'string' ||
      !validBoards.has(item.board as SpaceScanBoard) ||
      typeof item.is_st !== 'boolean' ||
      !isNum(item.close) ||
      !isNullNum(item.pct_change) ||
      !isNullNum(item.turnover_pct) ||
      !isNum(item.ruler_h) ||
      !isNum(item.ruler_l) ||
      !validSources.has(item.ruler_source as string) ||
      !isNum(item.grid_amp_pct) ||
      !isNum(item.floor_k) ||
      !isNum(item.floor_price) ||
      !isNum(item.floor_dist_pct) ||
      !isNullNum(item.floor_low_dist_pct) ||
      !validTouches.has(item.floor_touch as FloorTouchKind) ||
      !isNum(item.key_line_k) ||
      !isNum(item.key_line_price) ||
      typeof item.key_line_is_half !== 'boolean' ||
      !isNum(item.key_line_dist_pct) ||
      !isNullNum(item.ratio_1d) ||
      !isNullNum(item.ratio_ma5) ||
      !isNullNum(item.ratio_ma20) ||
      !isNullNum(item.vol_rank_20) ||
      !isNullNum(item.vol_rank_60) ||
      !isNullNum(item.surge_peak_ratio) ||
      !validSurges.has(item.surge_band as SurgeBand) ||
      !Array.isArray(item.buckets) ||
      !item.buckets.every((b) => validBuckets.has(b as SpaceScanBucket)) ||
      typeof item.rising_extended !== 'boolean'
    ) {
      throw Error(`大格扫描股票 ${String(item.code)} 字段格式无效。`);
    }
    return item as unknown as SpaceScanRow;
  });

  return {
    schema: SPACE_SCAN_SCHEMA,
    rule_version: raw.rule_version,
    dataset_id: raw.dataset_id,
    as_of: raw.as_of,
    generated_at: raw.generated_at,
    counts: parseCounts(raw.counts),
    rows,
  };
}
