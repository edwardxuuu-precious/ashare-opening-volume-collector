import { authRead } from './auth-fetch.ts';

export const MANUAL_BOARD_SCHEMA = 'stock.manual-board.v1';
export const MANUAL_BOARD_PATH = '/data/manual-board/board.json';
export const MAX_MANUAL_STOCKS = 200;
export const MAX_MANUAL_LINES = 24;

export type ManualLineStyle = 'major' | 'mid' | 'accent';

export type ManualLine = {
  readonly id: string;
  readonly price: number;
  readonly style: ManualLineStyle;
  readonly label?: string;
};

export type ManualStockEntry = {
  readonly code: string;
  readonly name: string;
  readonly note: string;
  readonly lines: readonly ManualLine[];
  readonly updated_at: string;
  readonly updated_by: string;
};

export type ManualBoardDocument = {
  readonly schema: typeof MANUAL_BOARD_SCHEMA;
  readonly revision: number;
  readonly updated_at: string;
  readonly items: readonly ManualStockEntry[];
};

export type ManualBar = {
  readonly date: string;
  readonly open: string;
  readonly high: string;
  readonly low: string;
  readonly close: string;
  readonly volume_shares: string;
  readonly turnover_percent?: string;
};

export type ManualCatalogItem = {
  readonly code: string;
  readonly name: string;
};

export type ManualCatalog = {
  readonly datasetId: string;
  readonly asOf: string;
  readonly items: readonly ManualCatalogItem[];
};

export type ManualStockHistory = {
  readonly code: string;
  readonly name: string;
  readonly asOf: string;
  readonly datasetId: string;
  readonly history: readonly ManualBar[];
};

const API = (process.env.NEXT_PUBLIC_DATA_BASE || '').replace(/\/$/, '');

export function roundPrice(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export function makeLineId(): string {
  return `ln_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const VALID_STYLES = new Set<ManualLineStyle>(['major', 'mid', 'accent']);

export function parseManualBoard(raw: unknown): ManualBoardDocument {
  if (!isObj(raw) || raw.schema !== MANUAL_BOARD_SCHEMA)
    throw Error('手工画线云端数据格式无效。');
  if (!Number.isSafeInteger(raw.revision) || (raw.revision as number) < 0)
    throw Error('手工画线版本号无效。');
  if (typeof raw.updated_at !== 'string' || !Array.isArray(raw.items))
    throw Error('手工画线列表无效。');

  const items: ManualStockEntry[] = raw.items.map((item) => {
    if (!isObj(item)) throw Error('手工画线标的记录无效。');
    if (
      typeof item.code !== 'string' ||
      !/^\d{6}$/.test(item.code) ||
      typeof item.name !== 'string' ||
      typeof item.note !== 'string' ||
      !Array.isArray(item.lines) ||
      typeof item.updated_at !== 'string' ||
      typeof item.updated_by !== 'string'
    ) {
      throw Error(`手工画线标的 ${String(item.code)} 字段无效。`);
    }
    const lines: ManualLine[] = item.lines.map((line) => {
      if (!isObj(line)) throw Error('画线项无效。');
      if (
        typeof line.id !== 'string' ||
        !line.id.trim() ||
        typeof line.price !== 'number' ||
        !Number.isFinite(line.price) ||
        line.price <= 0 ||
        !VALID_STYLES.has(line.style as ManualLineStyle) ||
        (line.label !== undefined && typeof line.label !== 'string')
      ) {
        throw Error('画线价格或样式无效。');
      }
      return {
        id: line.id,
        price: roundPrice(line.price),
        style: line.style as ManualLineStyle,
        ...(line.label ? { label: line.label } : {}),
      };
    });
    return {
      code: item.code,
      name: item.name,
      note: item.note,
      lines,
      updated_at: item.updated_at,
      updated_by: item.updated_by,
    };
  });

  return {
    schema: MANUAL_BOARD_SCHEMA,
    revision: raw.revision as number,
    updated_at: raw.updated_at,
    items,
  };
}

export function sortManualLinesDesc(
  lines: readonly ManualLine[],
): ManualLine[] {
  return [...lines].sort((a, b) => b.price - a.price);
}

/**
 * Pure geometric helper: insert a 6-dot orange 50% midpoint (sqrt(p1*p2))
 * between every adjacent pair of solid lines (major/accent), skipping pairs
 * that already have a mid line within 0.35%.
 */
export function insertMidlinesBetweenSolids(
  lines: readonly ManualLine[],
): ManualLine[] {
  const solids = lines
    .filter((l) => l.style !== 'mid')
    .sort((a, b) => b.price - a.price);
  if (solids.length < 2) return [...lines];

  const existingMids = lines.filter((l) => l.style === 'mid');
  const added: ManualLine[] = [];
  for (let i = 0; i < solids.length - 1; i++) {
    const hi = solids[i].price;
    const lo = solids[i + 1].price;
    if (!(hi > lo * 1.005)) continue;
    const midPrice = roundPrice(Math.sqrt(hi * lo));
    const hasClose = existingMids.some(
      (m) => Math.abs(m.price / midPrice - 1) <= 0.0035,
    );
    if (!hasClose && lines.length + added.length < MAX_MANUAL_LINES) {
      added.push({
        id: makeLineId(),
        price: midPrice,
        style: 'mid',
        label: '50%',
      });
    }
  }
  return sortManualLinesDesc([...lines, ...added]);
}

/**
 * Pure log-ratio extension from the outermost adjacent pair of solid lines.
 * Adds 1 new solid line + its 50% orange midpoint. Never uses automatic anchor detection.
 */
export function extendLogStep(
  lines: readonly ManualLine[],
  direction: 'up' | 'down',
): ManualLine[] {
  const solids = lines
    .filter((l) => l.style !== 'mid')
    .sort((a, b) => b.price - a.price);
  if (solids.length < 2) return [...lines];

  const [hi, lo] =
    direction === 'up'
      ? [solids[0].price, solids[1].price]
      : [solids[solids.length - 2].price, solids[solids.length - 1].price];
  const ratio = hi / lo;
  if (!(Number.isFinite(ratio) && ratio > 1.005)) return [...lines];

  const nextPrice = roundPrice(direction === 'up' ? hi * ratio : lo / ratio);
  if (!(nextPrice > 0 && nextPrice < 1e8)) return [...lines];

  const nextLines: ManualLine[] = [...lines];
  if (nextLines.length < MAX_MANUAL_LINES) {
    nextLines.push({
      id: makeLineId(),
      price: nextPrice,
      style: 'major',
      label: direction === 'up' ? '延展顶' : '延展底',
    });
  }
  return insertMidlinesBetweenSolids(nextLines);
}

/**
 * Build a clean 3-line manual cell (top major, 50% orange mid, bottom accent)
 * directly from two user-selected prices.
 */
export function buildLinesFromTwoPoints(
  firstPrice: number,
  secondPrice: number,
): ManualLine[] {
  const hi = roundPrice(Math.max(firstPrice, secondPrice));
  const lo = roundPrice(Math.min(firstPrice, secondPrice));
  if (!(hi > lo && lo > 0)) return [];
  const mid = roundPrice(Math.sqrt(hi * lo));
  return [
    { id: makeLineId(), price: hi, style: 'major', label: '上沿' },
    { id: makeLineId(), price: mid, style: 'mid', label: '50%' },
    { id: makeLineId(), price: lo, style: 'accent', label: '下沿' },
  ];
}

export function snapPriceToBar(
  rawPrice: number,
  bar: ManualBar | null,
  toleranceRatio = 0.015,
): { price: number; snapped: string | null } {
  if (!bar) return { price: roundPrice(rawPrice), snapped: null };
  const candidates: readonly [string, number][] = [
    ['高', Number(bar.high)],
    ['低', Number(bar.low)],
    ['收', Number(bar.close)],
    ['开', Number(bar.open)],
  ];
  let bestLabel: string | null = null;
  let bestPrice = rawPrice;
  let bestRel = toleranceRatio;
  for (const [label, value] of candidates) {
    if (!(Number.isFinite(value) && value > 0)) continue;
    const rel = Math.abs(rawPrice / value - 1);
    if (rel <= bestRel) {
      bestRel = rel;
      bestPrice = value;
      bestLabel = label;
    }
  }
  return { price: roundPrice(bestPrice), snapped: bestLabel };
}

export async function loadManualBoard(
  signal?: AbortSignal,
): Promise<ManualBoardDocument> {
  return authRead(
    API + MANUAL_BOARD_PATH,
    { signal, cache: 'no-store' },
    async (res) => {
      if (!res.ok) {
        if (res.status === 401) throw Error('登录已失效，请重新登录。');
        throw Error(`手工画线云端列表暂不可读（HTTP ${res.status}）。`);
      }
      return parseManualBoard(await res.json());
    },
  );
}

export async function saveManualBoard(
  document: ManualBoardDocument,
  signal?: AbortSignal,
): Promise<ManualBoardDocument> {
  return authRead(
    API + MANUAL_BOARD_PATH,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        schema: MANUAL_BOARD_SCHEMA,
        revision: document.revision,
        items: document.items.map((item) => ({
          code: item.code,
          name: item.name,
          note: item.note,
          lines: item.lines.map((line) => ({
            id: line.id,
            price: roundPrice(line.price),
            style: line.style,
            ...(line.label ? { label: line.label } : {}),
          })),
        })),
      }),
      signal,
      cache: 'no-store',
    },
    async (res) => {
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        if (res.status === 401) throw Error('登录已失效，请重新登录。');
        throw Error(body?.error || `保存失败（HTTP ${res.status}）。`);
      }
      return parseManualBoard(await res.json());
    },
  );
}

export async function loadManualCatalog(
  signal?: AbortSignal,
): Promise<ManualCatalog> {
  const manifest = await authRead(
    `${API}/data/chips/daily/manifest.json`,
    { signal, cache: 'no-store' },
    async (res) => {
      if (!res.ok) throw Error(`股票清单加载失败（HTTP ${res.status}）。`);
      return (await res.json()) as {
        dataset_id?: string;
        active_slot?: string;
        as_of?: string;
      };
    },
  );
  const datasetId = String(manifest.active_slot || manifest.dataset_id || '');
  const asOf = String(manifest.as_of || '');
  if (!/^[a-f0-9]{16}$/.test(datasetId) || !/^\d{4}-\d{2}-\d{2}$/.test(asOf))
    throw Error('最新行情批次信息无效。');

  const screening = await authRead(
    `${API}/data/chips/daily/${datasetId}/screening.json`,
    { signal, cache: 'no-store' },
    async (res) => {
      if (!res.ok) throw Error(`股票名单加载失败（HTTP ${res.status}）。`);
      return (await res.json()) as {
        rows?: { security_id?: string; name?: string }[];
      };
    },
  );

  const seen = new Set<string>();
  const items: ManualCatalogItem[] = [];
  for (const row of screening.rows ?? []) {
    const code = String(row?.security_id || '');
    const name = String(row?.name || '').trim();
    if (!/^\d{6}$/.test(code) || !name || seen.has(code)) continue;
    seen.add(code);
    items.push({ code, name });
  }
  return { datasetId, asOf, items };
}

export async function loadManualStockHistory(
  datasetId: string,
  code: string,
  name: string,
  signal?: AbortSignal,
): Promise<ManualStockHistory> {
  if (!/^[a-f0-9]{16}$/.test(datasetId) || !/^\d{6}$/.test(code))
    throw Error('股票代码或批次格式无效。');
  const raw = await authRead(
    `${API}/data/chips/daily/${datasetId}/${code}.json`,
    { signal, cache: 'no-store' },
    async (res) => {
      if (!res.ok) {
        if (res.status === 401) throw Error('登录已失效，请重新登录。');
        throw Error(`个股日线暂不可读（HTTP ${res.status}）。`);
      }
      return (await res.json()) as {
        as_of?: string;
        history?: {
          date?: string;
          open?: string | number;
          high?: string | number;
          low?: string | number;
          close?: string | number;
          volume_shares?: string | number;
          turnover_percent?: string | number | null;
        }[];
      };
    },
  );
  const history: ManualBar[] = [];
  for (const row of raw.history ?? []) {
    const date = typeof row.date === 'string' ? row.date : '';
    const open = row.open !== undefined ? String(row.open) : '';
    const high = row.high !== undefined ? String(row.high) : '';
    const low = row.low !== undefined ? String(row.low) : '';
    const close = row.close !== undefined ? String(row.close) : '';
    const volume_shares =
      row.volume_shares !== undefined ? String(row.volume_shares) : '0';
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !(Number(open) > 0 && Number(high) > 0 && Number(low) > 0 && Number(close) > 0)
    )
      continue;
    const turnover =
      row.turnover_percent !== undefined && row.turnover_percent !== null
        ? String(row.turnover_percent)
        : undefined;
    history.push({
      date,
      open,
      high,
      low,
      close,
      volume_shares,
      ...(turnover !== undefined ? { turnover_percent: turnover } : {}),
    });
  }
  if (!history.length) throw Error('该股票暂无可用日K线数据。');
  return {
    code,
    name,
    asOf: history[history.length - 1].date,
    datasetId,
    history,
  };
}
