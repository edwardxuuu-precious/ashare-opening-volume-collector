import { observeRulerSelection } from './video-space-selection.ts';
import { authRead } from './auth-fetch.ts';
import {
  observeAutoPlatform,
  observeAutoFamily,
  observeStructuralWaves,
  type WaveCandidate,
  type AutoResult,
  type LowerPlatform,
} from './video-space-auto.ts';

export type VideoCode = '300502' | '300308' | '300394';
export type VideoIndexCode = 'sh000001' | 'sz399006';
export type VideoEtfCode = '588170';
export type VideoSymbolKind = 'pilot' | 'index' | 'etf' | 'stock';
export type VideoSymbolEntry = {
  readonly code: string;
  readonly name: string;
  readonly kind: VideoSymbolKind;
  readonly group: 'pilot' | 'index' | 'requested' | 'rising';
  readonly note?: string;
};
export type StockCatalogItem = {
  readonly code: string;
  readonly name: string;
};
type Endpoint = { readonly date: string; readonly field: 'high' | 'low' };
export type VideoScenario = {
  readonly id: string;
  readonly code: string;
  readonly label: string;
  readonly high: Endpoint;
  readonly low: Endpoint;
  readonly reason: string;
  readonly primary: boolean;
};
export const VIDEO_RULE_VERSION = 'video-space.fixed-candidates.v1';
export const FROZEN_DATASET = '31c3b953170dd239';
const FROZEN_SOURCE = 'b6b7196f317c4f9f';
const PREFIX = '/data/golden-projection/daily/';
export const videoStocks = [
  {
    code: '300502',
    name: '新易盛',
    sourceSha:
      'dd6c48621feaf3b5a2c5c9d59167c070ad9236fa41256d111767ea198c42d48c',
    historySha:
      'aeda0950b1036f20504d971c7261c2b5d9b46a6ed5ec2fc40ae51244cd57c0d9',
  },
  {
    code: '300308',
    name: '中际旭创',
    sourceSha:
      '157dbb29d02e352d76d679c39c043da5f9199d1f563d85faa35f779a374f7e16',
    historySha:
      '93055d42af059ebbf8203f889ad8167c124bd823bb3c20602a61326ce6b1f984',
  },
  {
    code: '300394',
    name: '天孚通信',
    sourceSha:
      '25ce1df8b90a1fbfac2f6e0599ec19b2152f39554ffecce60aa16853ab4dc59e',
    historySha:
      '5f5b4938e188db880e9a4a1ecbc51b41443c631b64025d99473ff492df29c94f',
  },
] satisfies readonly {
  code: VideoCode;
  name: string;
  sourceSha: string;
  historySha: string;
}[];
const high = (date: string): Endpoint => ({ date, field: 'high' });
const low = (date: string): Endpoint => ({ date, field: 'low' });
export const videoScenarios: readonly VideoScenario[] = [
  {
    id: 'XY_SUPP_PRIMARY',
    code: '300502',
    label: '补片较早波段 · 主候选',
    high: high('2026-08-18'),
    low: low('2026-07-30'),
    primary: true,
    reason: '按补片较早波段人工固定7/30低点与8/18高点，保留相邻高点差异。',
  },
  {
    id: 'XY_SUPP_H0817',
    code: '300502',
    label: '补片较早波段 · 8/17高点替代',
    high: high('2026-08-17'),
    low: low('2026-07-30'),
    primary: false,
    reason: '相邻8/17高点作为独立候选，不按后续贴线程度替换主候选。',
  },
  {
    id: 'XY_FIRST_L0902',
    code: '300502',
    label: '第一片近期空间 · 9/2低点',
    high: high('2026-09-22'),
    low: low('2026-09-02'),
    primary: false,
    reason: '第一片9月平台候选，保留9/2至9/4低点的取点差异。',
  },
  {
    id: 'XY_FIRST_L0903',
    code: '300502',
    label: '第一片近期空间 · 9/3低点',
    high: high('2026-09-22'),
    low: low('2026-09-03'),
    primary: false,
    reason: '第一片9月平台的9/3低点替代，独立展示同尺变化。',
  },
  {
    id: 'XY_FIRST_L0904',
    code: '300502',
    label: '第一片近期空间 · 9/4低点',
    high: high('2026-09-22'),
    low: low('2026-09-04'),
    primary: false,
    reason: '第一片9月平台的9/4低点替代，独立展示同尺变化。',
  },
  {
    id: 'ZJ_SUPP_PRIMARY',
    code: '300308',
    label: '补片较早标尺 · 主候选',
    high: high('2026-08-04'),
    low: low('2026-07-30'),
    primary: true,
    reason: '按补片另一把较早标尺人工固定7/30低点与8/4高点。',
  },
  {
    id: 'ZJ_FIRST_RECENT',
    code: '300308',
    label: '第一片近期空间 · 替代候选',
    high: high('2026-09-22'),
    low: low('2026-09-03'),
    primary: false,
    reason:
      '第一片9月平台另场景；9/3原片属性价与保存源存在差异，沿用同一不复权源，不混用或平移价格。',
  },
  {
    id: 'TF_PLATFORM_PRIMARY',
    code: '300394',
    label: '平台主候选 · 晚峰与早谷',
    high: high('2026-09-18'),
    low: low('2026-08-24'),
    primary: true,
    reason:
      '人工固定平台较新上沿与较早回撤，保留另外三组端点组合，半格读数可能对端点敏感。',
  },
  {
    id: 'TF_PLATFORM_H0818',
    code: '300394',
    label: '平台替代 · 早峰与早谷',
    high: high('2026-08-18'),
    low: low('2026-08-24'),
    primary: false,
    reason: '平台早峰与早谷候选，不因后续价格更贴线提升为主候选。',
  },
  {
    id: 'TF_PLATFORM_L0902',
    code: '300394',
    label: '平台替代 · 晚峰与刺破低点',
    high: high('2026-09-18'),
    low: low('2026-09-02'),
    primary: false,
    reason: '保留9/2刺破低点作为独立替代，检查半格判读敏感性。',
  },
  {
    id: 'TF_PLATFORM_H0818_L0902',
    code: '300394',
    label: '平台替代 · 早峰与刺破低点',
    high: high('2026-08-18'),
    low: low('2026-09-02'),
    primary: false,
    reason: '早峰与刺破低点组合，保留端点差异，不按结果筛选。',
  },
];
export const videoExtendedScenarios: readonly VideoScenario[] = [
  {
    id: 'SZ399006_PDF_NOV21',
    code: 'sz399006',
    label: '11/21 复现基线 · 7/30低至8/18高',
    high: high('2026-08-18'),
    low: low('2026-07-30'),
    primary: true,
    reason:
      '按 11/21 创业板指日线分段复现文档人工固定 7/30 低点 3158.1393 与 8/18 高点 3747.5284。',
  },
];
export const videoExtendedSymbols: readonly VideoSymbolEntry[] = [
  {
    code: 'sh000001',
    name: '上证指数',
    kind: 'index',
    group: 'index',
    note: '大盘基准 · 每日更新',
  },
  {
    code: 'sz399006',
    name: '创业板指',
    kind: 'index',
    group: 'index',
    note: '含11/21基线 · 每日更新',
  },
  {
    code: '588170',
    name: '科创半导体ETF',
    kind: 'etf',
    group: 'index',
    note: '420根不复权日线',
  },
  {
    code: '300386',
    name: '飞天诚信',
    kind: 'stock',
    group: 'requested',
    note: '近期强势 · 20日+45%',
  },
  {
    code: '300579',
    name: '数字认证',
    kind: 'stock',
    group: 'requested',
    note: '近期强势 · 20日+39%',
  },
  {
    code: '301229',
    name: '纽泰格',
    kind: 'stock',
    group: 'requested',
    note: '近期强势 · 20日+43%',
  },
  {
    code: '603926',
    name: '铁流股份',
    kind: 'stock',
    group: 'rising',
    note: '4涨停 · 60日+75%',
  },
  {
    code: '002212',
    name: '天融信',
    kind: 'stock',
    group: 'rising',
    note: '4涨停 · 20日+59%',
  },
  {
    code: '002104',
    name: '恒宝股份',
    kind: 'stock',
    group: 'rising',
    note: '4涨停 · 20日+58%',
  },
  {
    code: '002101',
    name: '广东鸿图',
    kind: 'stock',
    group: 'rising',
    note: '4连板 · 20日+50%',
  },
];
export function scenariosForSymbol(code: string): readonly VideoScenario[] {
  return [...videoScenarios, ...videoExtendedScenarios].filter(
    (s) => s.code === code,
  );
}
export function isPilotCode(code: string): code is VideoCode {
  return videoStocks.some((s) => s.code === code);
}
export function isIndexCode(code: string): code is VideoIndexCode {
  return code === 'sh000001' || code === 'sz399006';
}
export function isEtfCode(code: string): code is VideoEtfCode {
  return code === '588170';
}
export function resolveSymbolName(
  code: string,
  catalog: readonly StockCatalogItem[] = [],
): string {
  return (
    videoStocks.find((s) => s.code === code)?.name ??
    videoExtendedSymbols.find((s) => s.code === code)?.name ??
    catalog.find((s) => s.code === code)?.name ??
    code
  );
}
export type VideoBar = {
  readonly date: string;
  readonly open: string;
  readonly high: string;
  readonly low: string;
  readonly close: string;
  readonly volume_shares: string;
};
export type VideoManifest = {
  readonly dataset: string;
  readonly sourceDataset: string;
  readonly asOf: string;
};
type Frame = VideoManifest & {
  readonly code: string;
  readonly history: readonly VideoBar[];
  readonly sourceSha: string;
  readonly provider: 'THS_UNADJUSTED' | 'BAOSTOCK_INDEX';
};
export type VerifiedVideoStock = {
  readonly code: string;
  readonly name?: string;
  readonly symbolKind?: VideoSymbolKind;
  readonly provider?: 'THS_UNADJUSTED' | 'BAOSTOCK_INDEX';
  readonly asOf: string;
  readonly dataset: string;
  readonly sourceDataset: string;
  readonly frozen: Frame | null;
  readonly history: readonly VideoBar[];
  readonly autoHistory?:
    | { kind: 'ready'; history: readonly VideoBar[]; historyStartDate: string }
    | { kind: 'pending'; reason: string };
};
export type SpaceRuler = { readonly H: number; readonly L: number };
export type SpaceLine = { readonly k: number; readonly price: number };
export type PriceRelation = {
  readonly side: 'ABOVE' | 'ON' | 'BELOW';
  readonly inBand: boolean;
  readonly distancePercent: number;
};
export type ReferenceSelection =
  | { readonly kind: 'AUTO_PREVIOUS_CLOSE' }
  | { readonly kind: 'FIXED'; readonly k: number };
export type SpaceLocation = {
  readonly upper: SpaceLine;
  readonly middle: SpaceLine;
  readonly lower: SpaceLine;
  readonly onBoundary: boolean;
  readonly adjacent: {
    readonly upper: SpaceLine;
    readonly middle: SpaceLine;
    readonly lower: SpaceLine;
  } | null;
};
export type LineObservation = SpaceLine & {
  readonly open: PriceRelation;
  readonly close: PriceRelation;
  readonly rangeIncludes: boolean;
};
export type RulerEndpoints =
  | {
      readonly kind: 'REAL';
      readonly high: Endpoint & { readonly price: string };
      readonly low: Endpoint & { readonly price: string };
    }
  | {
      readonly kind: 'PARENT_BOUNDARY';
      readonly parentId: string;
      readonly high: number;
      readonly low: number;
    };
export type VideoObservation =
  | { readonly kind: 'pending'; readonly reason: string }
  | {
      readonly kind: 'ready';
      readonly date: string;
      readonly bar: VideoBar;
      readonly source:
        | {
            readonly kind: 'FIXED';
            readonly scenario: VideoScenario;
            readonly endpoints: Extract<RulerEndpoints, { kind: 'REAL' }>;
          }
        | {
            readonly kind: 'AUTO';
            readonly version: Extract<AutoResult, { kind: 'ready' }>['version'];
            readonly versions: Extract<
              AutoResult,
              { kind: 'ready' }
            >['versions'];
            readonly endpoints: Extract<RulerEndpoints, { kind: 'REAL' }>;
          }
        | {
            readonly kind: 'LOWER';
            readonly platform: LowerPlatform;
            readonly endpoints: Extract<RulerEndpoints, { kind: 'REAL' }>;
          }
        | {
            readonly kind: 'WAVE';
            readonly wave: WaveCandidate;
            readonly endpoints: Extract<RulerEndpoints, { kind: 'REAL' }>;
          }
        | {
            readonly kind: 'HALF';
            readonly activationDate: string;
            readonly endpoints: Extract<
              RulerEndpoints,
              { kind: 'PARENT_BOUNDARY' }
            >;
          };
      readonly ruler: SpaceRuler;
      readonly startDate: string;
      readonly location: SpaceLocation;
      readonly reference: LineObservation;
      readonly referenceSelection: ReferenceSelection;
      readonly previous: {
        readonly date: string;
        readonly close: string;
      } | null;
      readonly spaceLines: readonly LineObservation[];
    };

function object(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw Error('数据对象缺失，待核。');
  return value;
}
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function text(value: unknown): string {
  if (typeof value !== 'string') throw Error('必要字段缺失，待核。');
  return value;
}
function date(value: unknown): string {
  const result = text(value);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(result) ||
    !Number.isFinite(Date.parse(result)) ||
    new Date(result).toISOString().slice(0, 10) !== result
  )
    throw Error('日期无效，待核。');
  return result;
}
function batch(value: unknown): string {
  const result = text(value);
  if (!/^[a-f0-9]{16}$/.test(result)) throw Error('批次无效，待核。');
  return result;
}
function sha(value: unknown): string {
  const result = text(value);
  if (!/^[a-f0-9]{64}$/.test(result)) throw Error('来源指纹无效，待核。');
  return result;
}
function decimal(value: unknown, zero = false): string {
  const result = text(value),
    n = Number(result);
  if (
    !/^\d+(\.\d+)?$/.test(result) ||
    !Number.isFinite(n) ||
    (zero ? n < 0 : n <= 0)
  )
    throw Error('价格或成交量无效，待核。');
  return result;
}
export function parseVideoManifest(value: unknown): VideoManifest {
  const v = object(value);
  if (v.schema !== 'stock.chips.market.manifest.v1')
    throw Error('最新行情数据格式不匹配，待核。');
  const dataset = batch(v.dataset_id);
  return { dataset, sourceDataset: dataset, asOf: date(v.as_of) };
}
export function parseGoldenManifest(value: unknown): VideoManifest {
  const v = object(value);
  if (v.schema !== 'stock.golden-projection.daily.manifest.v1')
    throw Error('指数画线批次格式不匹配，待核。');
  return {
    dataset: batch(v.dataset_id),
    sourceDataset: batch(v.index_source_dataset_id),
    asOf: date(v.as_of),
  };
}
export function parseStockCatalog(value: unknown): readonly StockCatalogItem[] {
  const v = object(value);
  if (!Array.isArray(v.rows)) throw Error('股票清单格式无效，待核。');
  const seen = new Set<string>();
  const rows: StockCatalogItem[] = [];
  for (const item of v.rows) {
    if (!isObject(item)) continue;
    const code = typeof item.code === 'string' ? item.code.trim() : '';
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!/^\d{6}$/.test(code) || !name || seen.has(code)) continue;
    seen.add(code);
    rows.push({ code, name });
  }
  return rows;
}
function parseHistoryBars(value: unknown, expectedAsOf: string): readonly VideoBar[] {
  if (!Array.isArray(value) || !value.length)
    throw Error('日线缺失，待核。');
  const history = value.map((raw: unknown): VideoBar => {
    const b = object(raw);
    const bar = {
      date: date(b.date),
      open: decimal(b.open),
      high: decimal(b.high),
      low: decimal(b.low),
      close: decimal(b.close),
      volume_shares: decimal(b.volume_shares, true),
    };
    if (
      Number(bar.low) > Math.min(Number(bar.open), Number(bar.close)) ||
      Number(bar.high) < Math.max(Number(bar.open), Number(bar.close)) ||
      Number(bar.low) > Number(bar.high)
    )
      throw Error('OHLC范围不一致，待核。');
    return bar;
  });
  if (
    history.some((b, i) => i > 0 && b.date <= history[i - 1].date) ||
    history.at(-1)?.date !== expectedAsOf
  )
    throw Error('日线日期重复、倒序或末日不一致，待核。');
  return history;
}
export function parseVideoFrame(
  value: unknown,
  code: string,
  expected: VideoManifest,
  frozen = false,
): Frame {
  const v = object(value),
    source = object(v.source);
  const identityValid = frozen
    ? v.schema === 'stock.golden-projection.daily.stock.v1' &&
      v.code === code &&
      v.source_dataset_id === expected.sourceDataset &&
      source.key ===
        `data/chips/daily/${expected.sourceDataset}/${code}.json` &&
      source.last_bar_date === expected.asOf
    : v.schema === 'stock.chips.market.stock.v1' &&
      v.security_id === code &&
      source.adjustment === '00_UNADJUSTED' &&
      source.url ===
        `https://d.10jqka.com.cn/v6/line/hs_${code}/00/last10000.js`;
  if (
    !identityValid ||
    v.dataset_id !== expected.dataset ||
    v.as_of !== expected.asOf ||
    source.provider !== 'THS_UNADJUSTED'
  )
    throw Error('股票、数据格式、批次、日期或不复权来源不一致，待核。');
  const history = parseHistoryBars(v.history, expected.asOf);
  return {
    ...expected,
    code,
    history,
    provider: source.provider,
    sourceSha: sha(source.sha256),
  };
}
export function parseIndexFrame(
  value: unknown,
  code: VideoIndexCode,
  expected: VideoManifest,
): Frame {
  const v = object(value),
    source = object(v.source);
  const identityValid =
    v.schema === 'stock.golden-projection.daily.stock.v1' &&
    v.code === code &&
    v.dataset_id === expected.dataset &&
    v.source_dataset_id === expected.sourceDataset &&
    v.as_of === expected.asOf &&
    source.provider === 'BAOSTOCK_INDEX' &&
    source.adjustment === 'INDEX_NOT_ADJUSTED' &&
    source.last_bar_date === expected.asOf &&
    source.key ===
      `data/golden-projection/daily/index-snapshots/${expected.sourceDataset}/${code}.json`;
  if (!identityValid)
    throw Error('指数代码、批次、日期或不复权来源不一致，待核。');
  const history = parseHistoryBars(v.history, expected.asOf);
  return {
    ...expected,
    code,
    history,
    provider: 'BAOSTOCK_INDEX',
    sourceSha: sha(source.sha256),
  };
}
export async function verifyVideoStock({
  code,
  frozenInput,
  latestInput,
  manifest,
}: {
  code: VideoCode;
  frozenInput: unknown;
  latestInput: unknown;
  manifest: VideoManifest;
}): Promise<VerifiedVideoStock> {
  const registry = videoStocks.find((s) => s.code === code);
  if (!registry) throw Error('股票未登记，待核。');
  const frozen = parseVideoFrame(
    frozenInput,
    code,
    {
      dataset: FROZEN_DATASET,
      sourceDataset: FROZEN_SOURCE,
      asOf: '2026-11-04',
    },
    true,
  );
  const tuples = frozen.history.map((b) => [
    b.date,
    b.open,
    b.high,
    b.low,
    b.close,
    b.volume_shares,
  ]);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(tuples)),
  );
  const historySha = Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
  if (
    frozen.sourceSha !== registry.sourceSha ||
    historySha !== registry.historySha ||
    frozen.history.length !== 120
  )
    throw Error('冻结原尺来源或历史指纹不匹配，待核。');
  const latest = parseVideoFrame(latestInput, code, manifest);
  if (latest.asOf < frozen.asOf) throw Error('最新数据早于冻结原尺，待核。');
  let overlap = 0;
  for (const b of latest.history) {
    const old = frozen.history.find((item) => item.date === b.date);
    if (!old) continue;
    overlap++;
    if (
      Number(b.open) !== Number(old.open) ||
      Number(b.high) !== Number(old.high) ||
      Number(b.low) !== Number(old.low) ||
      Number(b.close) !== Number(old.close)
    )
      throw Error('重叠历史OHLC发生修订，待核；不自动换尺。');
  }
  if (!overlap) throw Error('新旧行情无重叠，无法核对口径，待核。');
  for (const scenario of videoScenarios.filter((s) => s.code === code)) {
    for (const endpoint of [scenario.high, scenario.low]) {
      const original = frozen.history.find((b) => b.date === endpoint.date),
        current = latest.history.find((b) => b.date === endpoint.date);
      if (
        !original ||
        (current &&
          Number(current[endpoint.field]) !== Number(original[endpoint.field]))
      )
        throw Error('固定端点缺失或修订，待核。');
    }
    const h = frozen.history.find((b) => b.date === scenario.high.date),
      l = frozen.history.find((b) => b.date === scenario.low.date);
    if (!h || !l || Number(h.high) <= Number(l.low))
      throw Error('原尺高低关系无效，待核。');
  }
  return {
    code,
    name: registry.name,
    symbolKind: 'pilot',
    provider: 'THS_UNADJUSTED',
    asOf: latest.asOf,
    dataset: latest.dataset,
    sourceDataset: latest.sourceDataset,
    frozen,
    history: latest.history,
  };
}
export const AUTO_DATASET = 'd570337576bcd4a5';
const AUTO_AS_OF = '2026-11-02';
const AUTO_START_DATE = '2024-10-11';
const AUTO_PINS: Record<VideoCode, { sourceSha: string; historySha: string }> =
  {
    '300502': {
      sourceSha:
        '2652aac09fa166cf74585abdd69e1afbf673c3b7dc9d3c13101454d4efddf367',
      historySha:
        '731fb19157d67d0bed922b770b81007f0bfed7f075b2d420c5e1aa633ba44fab',
    },
    '300308': {
      sourceSha:
        '1f822d275032c3f49aab5e223e36af61a40ede379a885a659b2fcc5d50000950',
      historySha:
        'f8b2270f9794bbd389b2f6680fc27d7679ff8363af4997e5efe1d7a3d40795a1',
    },
    '300394': {
      sourceSha:
        '867b729991a538e7294943595dfc1e64a4463b66767a5a7e0e7aefcd7b6ecf78',
      historySha:
        '9d6f6cd327d542e50d16b7cfe642c3c8fcff5738ebab68d2002bf40cc0d85bba',
    },
  };
const FROZEN_INDEX_SOURCE = '3a47e74bd5ade988';
const FROZEN_INDEX_PINS: Record<
  VideoIndexCode,
  { name: string; sourceSha: string; historySha: string }
> = {
  sh000001: {
    name: '上证指数',
    sourceSha:
      '57972493181deef3b73caba5a5d6ef0d8a2853c3e7d51a00b7e240ed87ed3a1b',
    historySha:
      'b533b9e72f71e98ce53a6b8b73a8410f541095e35b38a4f6f904d2e21262cc0a',
  },
  sz399006: {
    name: '创业板指',
    sourceSha:
      '596662f1a6189654b696cd5e217ac0c9b342686d4b63afd06fa9973916f03c01',
    historySha:
      '485cc95e666d1578453f7c711053e44c8c1e3af872189c755c7aad0ebbeb4fa3',
  },
};
export const ETF_DATASET = 'e7f5881700000001';
const ETF_AS_OF = '2026-12-25';
const ETF_PINS: Record<
  VideoEtfCode,
  { name: string; count: number; startDate: string; sourceSha: string; historySha: string }
> = {
  '588170': {
    name: '科创半导体ETF',
    count: 420,
    startDate: '2025-04-08',
    sourceSha:
      'ddacd49ad19e6fe5e177981cefe2ef66ef7b9ce159b7b58060005a1145c5bbe3',
    historySha:
      '06d470387a02926ea2fde8bffd5bc95d3b6d2906f0f7e8c825d9ad1dcc06f2b6',
  },
};
async function historyDigest(history: readonly VideoBar[]): Promise<string> {
  const tuples = history.map((b) => [
    b.date,
    b.open,
    b.high,
    b.low,
    b.close,
    b.volume_shares,
  ]);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(tuples)),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}
function stitchVerifiedHistory(
  seed: Frame,
  latest: Frame,
  errorPrefix: string,
): readonly VideoBar[] {
  if (latest.asOf < seed.asOf) throw Error(`${errorPrefix}最新数据早于种子日，待核。`);
  const first = latest.history[0].date;
  const oldOverlap = seed.history.filter((b) => b.date >= first);
  const newOverlap = latest.history.filter((b) => b.date <= seed.asOf);
  if (
    !oldOverlap.length ||
    oldOverlap.length !== newOverlap.length ||
    oldOverlap.at(-1)?.date !== seed.asOf
  )
    throw Error(`${errorPrefix}种子与最新数据无法连续衔接，待核。`);
  for (let i = 0; i < oldOverlap.length; i++) {
    const a = oldOverlap[i],
      b = newOverlap[i];
    if (
      a.date !== b.date ||
      Number(a.open) !== Number(b.open) ||
      Number(a.high) !== Number(b.high) ||
      Number(a.low) !== Number(b.low) ||
      Number(a.close) !== Number(b.close)
    )
      throw Error(`${errorPrefix}重叠历史缺日或修订，待核。`);
  }
  return [...seed.history, ...latest.history.filter((b) => b.date > seed.asOf)];
}
export async function verifyAutoHistory(
  code: VideoCode,
  seedInput: unknown,
  latestInput: unknown,
  manifest: VideoManifest,
): Promise<readonly VideoBar[]> {
  const seed = parseVideoFrame(seedInput, code, {
    dataset: AUTO_DATASET,
    sourceDataset: AUTO_DATASET,
    asOf: AUTO_AS_OF,
  });
  const latest = parseVideoFrame(latestInput, code, manifest);
  const hash = await historyDigest(seed.history);
  const pin = AUTO_PINS[code];
  if (
    seed.sourceSha !== pin.sourceSha ||
    hash !== pin.historySha ||
    seed.history.length !== 500 ||
    seed.history[0].date !== AUTO_START_DATE
  )
    throw Error('自动平台种子来源或历史指纹不符，待核。');
  return stitchVerifiedHistory(seed, latest, '自动平台');
}
export async function verifyIndexStock({
  code,
  frozenInput,
  latestInput,
  manifest,
}: {
  code: VideoIndexCode;
  frozenInput: unknown;
  latestInput: unknown;
  manifest: VideoManifest;
}): Promise<VerifiedVideoStock> {
  const pin = FROZEN_INDEX_PINS[code];
  const frozen = parseIndexFrame(frozenInput, code, {
    dataset: FROZEN_DATASET,
    sourceDataset: FROZEN_INDEX_SOURCE,
    asOf: '2026-11-04',
  });
  const hash = await historyDigest(frozen.history);
  if (
    frozen.sourceSha !== pin.sourceSha ||
    hash !== pin.historySha ||
    frozen.history.length !== 120
  )
    throw Error('冻结指数来源或历史指纹不匹配，待核。');
  const latest = parseIndexFrame(latestInput, code, manifest);
  const stitched = stitchVerifiedHistory(frozen, latest, '指数日线');
  for (const scenario of scenariosForSymbol(code)) {
    const h = frozen.history.find((b) => b.date === scenario.high.date);
    const l = frozen.history.find((b) => b.date === scenario.low.date);
    if (!h || !l || Number(h.high) <= Number(l.low))
      throw Error('指数固定端点缺失或高低关系无效，待核。');
  }
  return {
    code,
    name: pin.name,
    symbolKind: 'index',
    provider: 'BAOSTOCK_INDEX',
    asOf: latest.asOf,
    dataset: latest.dataset,
    sourceDataset: latest.sourceDataset,
    frozen,
    history: stitched,
    autoHistory: {
      kind: 'ready',
      history: stitched,
      historyStartDate: stitched[0].date,
    },
  };
}
export async function verifyEtfStock(
  code: VideoEtfCode,
  input: unknown,
): Promise<VerifiedVideoStock> {
  const pin = ETF_PINS[code];
  const frame = parseVideoFrame(input, code, {
    dataset: ETF_DATASET,
    sourceDataset: ETF_DATASET,
    asOf: ETF_AS_OF,
  });
  const hash = await historyDigest(frame.history);
  if (
    frame.sourceSha !== pin.sourceSha ||
    hash !== pin.historySha ||
    frame.history.length !== pin.count ||
    frame.history[0].date !== pin.startDate
  )
    throw Error('ETF 来源或历史指纹不匹配，待核。');
  return {
    code,
    name: pin.name,
    symbolKind: 'etf',
    provider: 'THS_UNADJUSTED',
    asOf: frame.asOf,
    dataset: frame.dataset,
    sourceDataset: frame.sourceDataset,
    frozen: null,
    history: frame.history,
    autoHistory: {
      kind: 'ready',
      history: frame.history,
      historyStartDate: frame.history[0].date,
    },
  };
}
export function verifyExtendedStock({
  code,
  name,
  latestInput,
  manifest,
}: {
  code: string;
  name?: string;
  latestInput: unknown;
  manifest: VideoManifest;
}): VerifiedVideoStock {
  if (!/^\d{6}$/.test(code)) throw Error('股票代码格式无效，请输入 6 位 A 股代码。');
  const latest = parseVideoFrame(latestInput, code, manifest);
  return {
    code,
    name: name || resolveSymbolName(code),
    symbolKind: 'stock',
    provider: 'THS_UNADJUSTED',
    asOf: latest.asOf,
    dataset: latest.dataset,
    sourceDataset: latest.sourceDataset,
    frozen: null,
    history: latest.history,
    autoHistory: {
      kind: 'ready',
      history: latest.history,
      historyStartDate: latest.history[0].date,
    },
  };
}
export function reconcileVideoRefresh(
  previous: VerifiedVideoStock | null,
  incoming: VerifiedVideoStock,
):
  | { kind: 'ready'; stock: VerifiedVideoStock }
  | { kind: 'error'; previous: VerifiedVideoStock; message: string } {
  if (
    !previous ||
    previous.code !== incoming.code ||
    previous.autoHistory?.kind !== 'ready'
  )
    return { kind: 'ready', stock: incoming };
  if (incoming.autoHistory?.kind !== 'ready')
    return {
      kind: 'error',
      previous,
      message: `自动历史待核：${incoming.autoHistory?.reason ?? '自动历史不可用'}。请重试。`,
    };
  const oldBars = previous.autoHistory.history;
  const newBars = incoming.autoHistory.history;
  if (
    incoming.asOf < previous.asOf ||
    newBars.length < oldBars.length ||
    oldBars.some((a, i) => {
      const b = newBars[i];
      return (
        !b ||
        a.date !== b.date ||
        (['open', 'high', 'low', 'close'] as const).some(
          (field) => Number(a[field]) !== Number(b[field]),
        )
      );
    })
  )
    return {
      kind: 'error',
      previous,
      message: '自动历史倒退、缺日或 OHLC 修订，待核。请重试。',
    };
  return { kind: 'ready', stock: incoming };
}
function readAuthedJson(path: string, signal: AbortSignal): Promise<unknown> {
  const base = (process.env.NEXT_PUBLIC_DATA_BASE || '').replace(/\/$/, '');
  return authRead(base + path, { signal, cache: 'no-store' }, async (response) => {
    if (!response.ok)
      throw Error(
        response.status === 401
          ? '登录已失效，请重新登录。'
          : response.status === 404
            ? '必要行情端点不存在，待核。'
            : `行情读取失败（HTTP ${response.status}），待核。`,
      );
    const input: unknown = await response.json();
    return input;
  });
}
export async function loadStockCatalog({
  signal,
}: {
  signal: AbortSignal;
}): Promise<readonly StockCatalogItem[]> {
  return parseStockCatalog(await readAuthedJson('/data/stocks.json', signal));
}
export async function loadVideoSpace(
  code: string,
  { signal, name }: { signal: AbortSignal; name?: string },
): Promise<VerifiedVideoStock> {
  const read = (path: string) => readAuthedJson(path, signal);
  if (isIndexCode(code)) {
    const manifest = parseGoldenManifest(
      await read(`${PREFIX}manifest.json`),
    );
    const [frozenInput, latestInput] = await Promise.all([
      read(`${PREFIX}${FROZEN_DATASET}/${code}.json`),
      manifest.dataset === FROZEN_DATASET
        ? read(`${PREFIX}${FROZEN_DATASET}/${code}.json`)
        : read(`${PREFIX}${manifest.dataset}/${code}.json`),
    ]);
    return verifyIndexStock({ code, frozenInput, latestInput, manifest });
  }
  if (isEtfCode(code)) {
    const etfInput = await read(`${PREFIX}${ETF_DATASET}/${code}.json`);
    return verifyEtfStock(code, etfInput);
  }
  const manifest = parseVideoManifest(
    await read('/data/chips/daily/manifest.json'),
  );
  if (!isPilotCode(code)) {
    const latestInput = await read(
      `/data/chips/daily/${manifest.dataset}/${code}.json`,
    );
    return verifyExtendedStock({ code, name, latestInput, manifest });
  }
  const [frozenInput, latestInput] = await Promise.all([
    read(`${PREFIX}${FROZEN_DATASET}/${code}.json`),
    read(`/data/chips/daily/${manifest.dataset}/${code}.json`),
  ]);
  const stock = await verifyVideoStock({
    code,
    manifest,
    frozenInput,
    latestInput,
  });
  try {
    const seedInput =
      manifest.dataset === AUTO_DATASET
        ? latestInput
        : await read(`${PREFIX}${AUTO_DATASET}/${code}.json`);
    const history = await verifyAutoHistory(
      code,
      seedInput,
      latestInput,
      manifest,
    );
    return {
      ...stock,
      autoHistory: {
        kind: 'ready',
        history,
        historyStartDate: history[0].date,
      },
    };
  } catch (error: unknown) {
    if (signal.aborted) throw error;
    return {
      ...stock,
      autoHistory: {
        kind: 'pending',
        reason:
          error instanceof Error ? error.message : '自动平台种子不可用，待核。',
      },
    };
  }
}
export function boundaryAt(ruler: SpaceRuler, k: number): number {
  return ruler.H * Math.pow(ruler.L / ruler.H, k);
}
function coordinate(ruler: SpaceRuler, price: number): number {
  return Math.log(price / ruler.H) / Math.log(ruler.L / ruler.H);
}
const EPS = 1e-10;
function line(ruler: SpaceRuler, k: number): SpaceLine {
  return { k, price: boundaryAt(ruler, k) };
}
function cell(ruler: SpaceRuler, k: number) {
  return {
    upper: line(ruler, k),
    middle: line(ruler, k + 0.5),
    lower: line(ruler, k + 1),
  };
}
export function locateSpace(ruler: SpaceRuler, price: number): SpaceLocation {
  const u = coordinate(ruler, price),
    rounded = Math.round(u),
    onBoundary = Math.abs(u - rounded) <= EPS,
    k = onBoundary ? rounded : Math.floor(u);
  return {
    ...cell(ruler, k),
    onBoundary,
    adjacent: onBoundary ? cell(ruler, k - 1) : null,
  };
}
export function relate(
  price: number,
  reference: number,
  bandPercent = 0.5,
): PriceRelation {
  const distancePercent = (price / reference - 1) * 100;
  return {
    side:
      Math.abs(distancePercent) <= EPS
        ? 'ON'
        : distancePercent > 0
          ? 'ABOVE'
          : 'BELOW',
    inBand: Math.abs(distancePercent) <= bandPercent + EPS,
    distancePercent,
  };
}
export function nearestReference(
  ruler: SpaceRuler,
  previousClose: number,
): SpaceLine {
  const u = coordinate(ruler, previousClose) * 2,
    lower = Math.floor(u),
    upper = Math.ceil(u);
  const k = (u - lower <= upper - u + EPS ? lower : upper) / 2;
  return line(ruler, k);
}
export function observeVideoDay(
  stock: VerifiedVideoStock,
  scenarioId: string,
  selectedDate: string,
  selection: ReferenceSelection,
): VideoObservation {
  const scenario = scenariosForSymbol(stock.code).find(
    (s) => s.id === scenarioId,
  );
  if (!scenario) return { kind: 'pending', reason: '场景未登记，待核。' };
  if (!stock.frozen) return { kind: 'pending', reason: '该标的未设固定冻结基线。' };
  const h = stock.frozen.history.find((b) => b.date === scenario.high.date),
    l = stock.frozen.history.find((b) => b.date === scenario.low.date);
  if (!h || !l) return { kind: 'pending', reason: '冻结端点缺失，待核。' };
  const later =
    scenario.high.date > scenario.low.date
      ? scenario.high.date
      : scenario.low.date;
  const startDate = stock.frozen.history.find((b) => b.date > later)?.date;
  if (!startDate || selectedDate < startDate)
    return {
      kind: 'pending',
      reason: '原尺尚未形成；晚端点后的下一实际交易日起才判读。',
    };
  return observeResolved(
    stock.history,
    {
      kind: 'FIXED',
      scenario,
      endpoints: {
        kind: 'REAL',
        high: { ...scenario.high, price: h.high },
        low: { ...scenario.low, price: l.low },
      },
    },
    startDate,
    selectedDate,
    selection,
  );
}
export function observeAutomaticVideoDay(
  stock: VerifiedVideoStock,
  selectedDate: string,
  selection: ReferenceSelection,
): VideoObservation {
  if (!stock.autoHistory || stock.autoHistory.kind === 'pending')
    return {
      kind: 'pending',
      reason: stock.autoHistory?.reason ?? '自动平台种子不可用，待核。',
    };
  const result = observeAutoPlatform(stock.autoHistory.history, selectedDate);
  if (result.kind === 'pending') return result;
  const v = result.version;
  return observeResolved(
    stock.autoHistory.history,
    automaticSource(v, result.versions),
    v.activationDate ?? selectedDate,
    selectedDate,
    selection,
  );
}
function automaticSource(
  version: Extract<AutoResult, { kind: 'ready' }>['version'],
  versions: Extract<AutoResult, { kind: 'ready' }>['versions'],
): Extract<
  Extract<VideoObservation, { kind: 'ready' }>['source'],
  { kind: 'AUTO' }
> {
  return {
    kind: 'AUTO',
    version,
    versions,
    endpoints: {
      kind: 'REAL',
      high: { ...version.H, price: String(version.H.price) },
      low: { ...version.L, price: String(version.L.price) },
    },
  };
}

function observeResolved(
  history: readonly VideoBar[],
  source: Extract<VideoObservation, { kind: 'ready' }>['source'],
  startDate: string,
  selectedDate: string,
  selection: ReferenceSelection,
): VideoObservation {
  const index = history.findIndex((b) => b.date === selectedDate),
    bar = history[index],
    previous = history[index - 1] ?? null;
  if (!bar)
    return { kind: 'pending', reason: '所选交易日没有已保存行情，待核。' };
  if (selection.kind === 'AUTO_PREVIOUS_CLOSE' && !previous)
    return {
      kind: 'pending',
      reason: '缺少前一根交易日收盘，自动参考线待核。',
    };
  if (
    selection.kind === 'FIXED' &&
    (!Number.isFinite(selection.k) || !Number.isInteger(selection.k * 2))
  )
    return { kind: 'pending', reason: '固定k须为有限整数或半整数。' };
  const endpoints = source.endpoints;
  const ruler =
    endpoints.kind === 'REAL'
      ? { H: Number(endpoints.high.price), L: Number(endpoints.low.price) }
      : { H: endpoints.high, L: endpoints.low };
  const location = locateSpace(ruler, Number(bar.close));
  const reference =
    selection.kind === 'FIXED'
      ? line(ruler, selection.k)
      : nearestReference(ruler, Number(previous?.close));
  if (!(reference.price > 0 && Number.isFinite(reference.price)))
    return { kind: 'pending', reason: '参考线超出可计算价格范围，待核。' };
  const observe = (item: SpaceLine): LineObservation => ({
    ...item,
    open: relate(Number(bar.open), item.price),
    close: relate(Number(bar.close), item.price),
    rangeIncludes:
      Number(bar.low) <= item.price * (1 + Number.EPSILON * 8) &&
      Number(bar.high) >= item.price * (1 - Number.EPSILON * 8),
  });
  return {
    kind: 'ready',
    date: selectedDate,
    bar,
    source,
    ruler,
    startDate,
    location,
    reference: observe(reference),
    referenceSelection: selection,
    previous: previous ? { date: previous.date, close: previous.close } : null,
    spaceLines: [location.upper, location.middle, location.lower].map(observe),
  };
}

export type LayerSelection =
  | { readonly kind: 'RULE' }
  | { readonly parentId: string; readonly scale: 'PARENT' | 'HALF' };
export type LayerResult = {
  readonly selection: ReturnType<typeof observeRulerSelection>['state'] | null;
  readonly retained: readonly {
    id: string;
    label: string;
    observation: VideoObservation;
  }[];
  readonly family: ReturnType<typeof observeAutoFamily> | null;
  readonly waveCatalog: ReturnType<typeof observeStructuralWaves> | null;
  readonly options: readonly { id: string; label: string }[];
  readonly parent: VideoObservation;
  readonly rootContext: VideoObservation;
  readonly observation: VideoObservation;
  readonly half:
    | { kind: 'available'; activationDate: string }
    | { kind: 'pending'; reason: string };
};
export function observeVideoLayers(
  stock: VerifiedVideoStock,
  date: string,
  selection: ReferenceSelection,
  layer: LayerSelection,
): LayerResult {
  const unavailable: VideoObservation = {
    kind: 'pending',
    reason: (stock.autoHistory?.kind === 'ready'
      ? stock.autoHistory.history
      : stock.history
    ).some((bar) => bar.date === date)
      ? '所选父尺尚未启用。'
      : '所选交易日没有已保存行情，待核。',
  };
  const history =
    stock.autoHistory?.kind === 'ready' ? stock.autoHistory.history : null;
  const automatic =
    history && 'kind' in layer ? observeRulerSelection(history, date) : null;
  const selected = automatic?.state ?? null;
  const family =
    automatic?.family ?? (history ? observeAutoFamily(history, date) : null);
  const current = family?.root.kind === 'ready' ? family.root.version : null;
  const versions = family?.root.versions ?? [];
  const nodes =
    family?.lowerPlatforms.filter(
      (v) => v.activationDate && v.activationDate <= date,
    ) ?? [];
  const waveResult =
    automatic?.waveCatalog ??
    (history ? observeStructuralWaves(history, date) : null);
  const waves = waveResult?.kind === 'ready' ? waveResult.candidates : [];
  const options = [
    ...(current ? [{ id: current.id, label: '当前 V1 原尺' }] : []),
    ...versions
      .filter(
        (v) =>
          v.id !== current?.id && v.activationDate && v.activationDate <= date,
      )
      .map((v) => ({ id: v.id, label: `归档 V1 · ${v.confirmationDate}` })),
    ...nodes.map((v) => ({
      id: v.id,
      label: `下降平台 · ${v.confirmationDate}${v.rootLifetime === 'archived' ? ' · 归档' : ''}`,
    })),
    ...waves
      .slice()
      .reverse()
      .map((v) => ({
        id: v.id,
        label: `结构波段 · H ${v.H.date} / L ${v.L.date}`,
      })),
    ...scenariosForSymbol(stock.code).map((v) => ({
      id: v.id,
      label: `固定 · ${v.label}`,
    })),
  ];
  const parentId =
    'kind' in layer
      ? selected?.kind === 'ready'
        ? selected.current.ruler.id
        : ''
      : layer.parentId;
  const scale =
    'kind' in layer
      ? selected?.kind === 'ready'
        ? selected.current.scale
        : 'PARENT'
      : layer.scale;
  const id = parentId === 'CURRENT_ROOT' ? current?.id : parentId;
  const version = versions.find(
    (v) => v.id === id && v.activationDate && v.activationDate <= date,
  );
  const node = nodes.find((v) => v.id === id);
  const resolveParent = (id: string | undefined): VideoObservation => {
    const version = versions.find(
      (v) => v.id === id && v.activationDate && v.activationDate <= date,
    );
    const node = nodes.find((v) => v.id === id);
    const wave = waves.find((v) => v.id === id);
    let parent: VideoObservation = unavailable;
    if (history && version && version.activationDate) {
      parent = observeResolved(
        history,
        automaticSource(version, versions),
        version.activationDate,
        date,
        selection,
      );
    } else if (history && node && node.activationDate) {
      parent = observeResolved(
        history,
        {
          kind: 'LOWER',
          platform: node,
          endpoints: {
            kind: 'REAL',
            high: { ...node.realH, price: String(node.realH.price) },
            low: { ...node.realL, price: String(node.realL.price) },
          },
        },
        node.activationDate,
        date,
        selection,
      );
    } else if (history && wave) {
      parent = observeResolved(
        history,
        {
          kind: 'WAVE',
          wave,
          endpoints: {
            kind: 'REAL',
            high: { date: wave.H.date, field: 'high', price: wave.H.price },
            low: { date: wave.L.date, field: 'low', price: wave.L.price },
          },
        },
        wave.activationDate,
        date,
        selection,
      );
    } else if (
      id &&
      scenariosForSymbol(stock.code).some((v) => v.id === id)
    ) {
      parent = observeVideoDay(stock, id, date, selection);
    }
    return parent;
  };
  const parent = resolveParent(id);
  const rootVersion = node
    ? versions.find((v) => v.id === node.rootId)
    : (version ?? current);
  const rootContext =
    history && rootVersion?.activationDate
      ? observeResolved(
          history,
          automaticSource(rootVersion, versions),
          rootVersion.activationDate,
          date,
          selection,
        )
      : unavailable;
  let half: LayerResult['half'] = {
    kind: 'pending',
    reason: '父尺启用后尚无完成收盘跌破 L，或下一交易日尚未到达。',
  };
  let observation = parent;
  if (parent.kind === 'ready' && id) {
    const sourceHistory = history ?? stock.history;
    const breaking = sourceHistory.findIndex(
      (b) =>
        b.date >= parent.startDate &&
        b.date < date &&
        Number(b.close) < parent.ruler.L,
    );
    const activationDate =
      breaking >= 0 ? sourceHistory[breaking + 1]?.date : undefined;
    if (activationDate && activationDate <= date) {
      half = { kind: 'available', activationDate };
      if (scale === 'HALF') {
        const high = boundaryAt(parent.ruler, 0),
          low = boundaryAt(parent.ruler, 0.5);
        observation = observeResolved(
          sourceHistory,
          {
            kind: 'HALF',
            activationDate,
            endpoints: { kind: 'PARENT_BOUNDARY', parentId: id, high, low },
          },
          activationDate,
          date,
          selection,
        );
      }
    } else if (scale === 'HALF')
      observation = { kind: 'pending', reason: half.reason };
  }
  const retained: {
    id: string;
    label: string;
    observation: VideoObservation;
  }[] = [];
  if (selected) {
    const rootId =
      selected.kind === 'ready'
        ? selected.current.background.rootId
        : selected.kept.at(-1)?.backgroundRootId;
    const original = selected.kept.find((v) => v.backgroundRootId === rootId);
    const prior = selected.kept.findLast((v) => v.ruler.id !== id);
    for (const [item, label] of [
      [original, '本轮原自动大格'],
      [prior, '上一主尺 · 保留对照'],
    ] as const) {
      if (
        item &&
        item.ruler.id !== id &&
        !retained.some((v) => v.id === item.ruler.id)
      )
        retained.push({
          id: item.ruler.id,
          label,
          observation: resolveParent(item.ruler.id),
        });
    }
  }
  return {
    selection: selected,
    retained,
    family,
    waveCatalog: waveResult,
    options,
    parent,
    rootContext,
    observation,
    half,
  };
}
