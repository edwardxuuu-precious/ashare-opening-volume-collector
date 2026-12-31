'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { SiteHeader } from '@/components/site-header';
import { SiteLink } from '@/components/site-router';
import { VideoSpaceChart } from '@/components/video-space-chart';
import { useStockListNavigation } from '@/components/use-stock-list-navigation';
import {
  WorkbenchListFooter,
  WorkbenchListSkeleton,
  WorkbenchPageBar,
  WorkbenchShell,
  WorkbenchState,
} from '@/components/workbench';
import { authRead } from '@/lib/auth-fetch';
import {
  parseSpaceScanDocument,
  parseSpaceScanPublication,
  sortSpaceScanRows,
  type SpaceScanBoard,
  type SpaceScanBucket,
  type SpaceScanDocument,
  type SpaceScanPublication,
  type SpaceScanRow,
  type SpaceScanSort,
} from '@/lib/space-scan';
import { stockListMatches } from '@/lib/stock-list';
import {
  observeVideoLayers,
  verifyExtendedStock,
  type VerifiedVideoStock,
} from '@/lib/video-space';
import '../../chips/chips.css';
import '../../chips/workbench.css';
import '../video-space/video-space.css';
import './space-scan.css';

export const dynamic = 'force-static';

const API = (process.env.NEXT_PUBLIC_DATA_BASE || '').replace(/\/$/, '');
const PAGE_SIZE = 50;

type BoardFilter = 'ALL' | 'MAIN_GEM' | SpaceScanBoard;
type LoadPhase = 'loading' | 'ready' | 'empty' | 'error';

const BOARD_LABELS: Record<SpaceScanBoard, string> = {
  MAIN: '主板',
  GEM: '创业',
  STAR: '科创',
  BSE: '北交',
};

const BUCKET_META: readonly {
  readonly id: SpaceScanBucket;
  readonly label: string;
  readonly defaultSort: SpaceScanSort;
  readonly hint: string;
}[] = [
  {
    id: 'FLOOR_SHRINK',
    label: '大格底·缩量',
    defaultSort: 'SHRINK',
    hint: '贴近大格底线 B(k)（k≥1）≤2% 且 20日量比 ≤0.55×（地量前3或≤5日均量65%），已剔除一字跌停封死。',
  },
  {
    id: 'LINE_SURGE',
    label: '踩线·3-5×放量',
    defaultSort: 'SURGE',
    hint: '贴近或跨越大格主线 / 50% 中轴（≤2.5% 或跨线）且较昨或前5日均量 ≥3×（优先标注 3–5× 区间）。',
  },
  {
    id: 'FLOOR_NEAR',
    label: '全部大格底≤2%',
    defaultSort: 'CLOSEST',
    hint: '全市场所有贴近大格底线 B(k)（k≥1）≤2% 的非一字跌停个股，方便按量比/跌深/振幅自由翻阅。',
  },
];

const money = (value: number) =>
  value.toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  });

const signedPct = (value: number | null) =>
  value === null ? '—' : `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;

async function readJson<T>(
  path: string,
  signal: AbortSignal,
  parse: (value: unknown) => T,
): Promise<T> {
  return authRead(API + path, { signal, cache: 'no-store' }, async (res) => {
    if (!res.ok) {
      if (res.status === 401) throw Error('登录已失效，请重新登录。');
      if (res.status === 404) throw Error('大格扫描结果尚未发布。');
      throw Error(`大格扫描数据暂不可读（HTTP ${res.status}）。`);
    }
    return parse(await res.json());
  });
}

function formatLineLabel(k: number, isHalf: boolean): string {
  if (isHalf) return `50% (B(${k}))`;
  return `B(${k})`;
}

function formatDepthLabel(k: number): string {
  if (k <= 0) return `箱顶上方 B(${k})`;
  if (k === 1) return '基准箱底 B(1)';
  return `下行第 ${k - 1} 大格底 B(${k})`;
}

function boardMatches(board: SpaceScanBoard, filter: BoardFilter): boolean {
  if (filter === 'ALL') return true;
  if (filter === 'MAIN_GEM') return board === 'MAIN' || board === 'GEM';
  return board === filter;
}

export default function SpaceScanPage() {
  const [phase, setPhase] = useState<LoadPhase>('loading');
  const [error, setError] = useState('');
  const [publication, setPublication] = useState<SpaceScanPublication | null>(
    null,
  );
  const [doc, setDoc] = useState<SpaceScanDocument | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const [bucket, setBucket] = useState<SpaceScanBucket>('FLOOR_SHRINK');
  const [sort, setSort] = useState<SpaceScanSort>('SHRINK');
  const [search, setSearch] = useState('');
  const [hideSt, setHideSt] = useState(true);
  const [deepOnly, setDeepOnly] = useState(false);
  const [wideOnly, setWideOnly] = useState(false);
  const [boardFilter, setBoardFilter] = useState<BoardFilter>('ALL');
  const [page, setPage] = useState(0);
  const [selectedCode, setSelectedCode] = useState('');

  const [showVolume, setShowVolume] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const [stockEntries, setStockEntries] = useState<
    Record<
      string,
      | { kind: 'ready'; stock: VerifiedVideoStock }
      | { kind: 'error'; message: string }
    >
  >({});

  const listArea = useRef<HTMLUListElement>(null);

  const triggerReload = () => {
    setError('');
    setPhase((prev) => (prev === 'ready' ? 'ready' : 'loading'));
    setReloadTick((n) => n + 1);
  };

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const pub = await readJson(
          '/data/chips/daily/space-scan-publication.json',
          controller.signal,
          parseSpaceScanPublication,
        );
        const payload = await readJson(
          '/' + pub.payload_key,
          controller.signal,
          (raw) => parseSpaceScanDocument(raw, pub),
        );
        if (controller.signal.aborted) return;
        setPublication(pub);
        setDoc(payload);
        setError('');
        setPhase(payload.rows.length ? 'ready' : 'empty');
      } catch (err: unknown) {
        if (controller.signal.aborted) return;
        setError(
          err instanceof Error ? err.message : '大格扫描数据读取失败，请重试。',
        );
        setPhase('error');
      }
    })();
    return () => controller.abort();
  }, [reloadTick]);

  const baseFiltered = useMemo(() => {
    const rows = doc?.rows ?? [];
    return rows.filter((row) => {
      if (hideSt && row.is_st) return false;
      if (!boardMatches(row.board, boardFilter)) return false;
      if (wideOnly && row.grid_amp_pct < 10) return false;
      return true;
    });
  }, [doc, hideSt, boardFilter, wideOnly]);

  const tabCounts = useMemo(() => {
    const counts: Record<SpaceScanBucket, number> = {
      FLOOR_SHRINK: 0,
      LINE_SURGE: 0,
      FLOOR_NEAR: 0,
    };
    for (const row of baseFiltered) {
      for (const b of row.buckets) {
        if (deepOnly && b !== 'LINE_SURGE' && row.floor_k < 2) continue;
        counts[b]++;
      }
    }
    return counts;
  }, [baseFiltered, deepOnly]);

  const filtered = useMemo(() => {
    const inBucket = baseFiltered.filter((row) => {
      if (!row.buckets.includes(bucket)) return false;
      if (deepOnly && bucket !== 'LINE_SURGE' && row.floor_k < 2) return false;
      if (search.trim() && !stockListMatches(search, row.name, row.code))
        return false;
      return true;
    });
    return sortSpaceScanRows(inBucket, sort);
  }, [baseFiltered, bucket, deepOnly, search, sort]);

  const activeCode = useMemo(
    () =>
      filtered.some((r) => r.code === selectedCode)
        ? selectedCode
        : (filtered[0]?.code ?? ''),
    [filtered, selectedCode],
  );

  const selectedRow: SpaceScanRow | null = useMemo(
    () => filtered.find((r) => r.code === activeCode) ?? null,
    [filtered, activeCode],
  );

  const clampedPage =
    page * PAGE_SIZE < filtered.length ? page : 0;

  const visible = useMemo(
    () =>
      filtered.slice(
        clampedPage * PAGE_SIZE,
        (clampedPage + 1) * PAGE_SIZE,
      ),
    [filtered, clampedPage],
  );

  const navKeys = useMemo(() => filtered.map((r) => r.code), [filtered]);
  useStockListNavigation({
    keys: navKeys,
    selected: activeCode,
    listRef: listArea,
    page: clampedPage,
    enabled: filtered.length > 0,
    onSelect: (code, index) => {
      setSelectedCode(code);
      if (index !== undefined) setPage(Math.floor(index / PAGE_SIZE));
    },
  });

  const activeCacheKey =
    doc && selectedRow ? `${doc.dataset_id}:${selectedRow.code}` : '';
  const cachedEntry = activeCacheKey ? stockEntries[activeCacheKey] : undefined;
  const stockState =
    !doc || !selectedRow
      ? ({ kind: 'idle' } as const)
      : cachedEntry
        ? cachedEntry
        : ({ kind: 'loading' } as const);

  useEffect(() => {
    if (!doc || !selectedRow || cachedEntry) return;
    const controller = new AbortController();
    const cacheKey = `${doc.dataset_id}:${selectedRow.code}`;
    const manifest = {
      dataset: doc.dataset_id,
      sourceDataset: doc.dataset_id,
      asOf: doc.as_of,
    };
    void authRead(
      `${API}/data/chips/daily/${doc.dataset_id}/${selectedRow.code}.json`,
      { signal: controller.signal, cache: 'no-store' },
      async (res) => {
        if (!res.ok)
          throw Error(
            res.status === 401
              ? '登录已失效，请重新登录。'
              : `个股日线暂不可读（HTTP ${res.status}）。`,
          );
        return res.json();
      },
    )
      .then((raw) => {
        if (controller.signal.aborted) return;
        const verified = verifyExtendedStock({
          code: selectedRow.code,
          name: selectedRow.name,
          latestInput: raw,
          manifest,
        });
        setStockEntries((prev) => ({
          ...prev,
          [cacheKey]: { kind: 'ready', stock: verified },
        }));
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setStockEntries((prev) => ({
          ...prev,
          [cacheKey]: {
            kind: 'error',
            message:
              err instanceof Error ? err.message : '个股日线加载失败，请重试。',
          },
        }));
      });
    return () => controller.abort();
  }, [doc, selectedRow, cachedEntry]);

  const loadedStock =
    cachedEntry?.kind === 'ready' ? cachedEntry.stock : null;
  const activeObservation = useMemo(() => {
    if (!loadedStock || !doc) return null;
    const layers = observeVideoLayers(
      loadedStock,
      doc.as_of,
      { kind: 'AUTO_PREVIOUS_CLOSE' },
      { kind: 'RULE' },
    );
    return layers.observation.kind === 'ready' ? layers.observation : null;
  }, [loadedStock, doc]);

  const selectBucket = (next: SpaceScanBucket) => {
    setBucket(next);
    const meta = BUCKET_META.find((m) => m.id === next);
    if (meta) setSort(meta.defaultSort);
    setPage(0);
  };

  const activeMeta = BUCKET_META.find((m) => m.id === bucket) ?? BUCKET_META[0];
  const counts = doc?.counts ?? publication?.counts ?? null;

  return (
    <div className="chip-site chip-workbench video-space ss-site wb-site">
      <SiteHeader active="screening">
        <button
          type="button"
          className="stock-header-refresh"
          aria-label="刷新大格扫描"
          onClick={triggerReload}
        >
          <RefreshCw size={14} />
          <span>刷新</span>
        </button>
      </SiteHeader>
      <WorkbenchPageBar
        title="全市场大格扫描"
        date={doc?.as_of ?? publication?.as_of}
        dateLabel="实际数据日"
        modeLabel={
          counts
            ? `已扫 ${counts.universe_total.toLocaleString()} 只 · 大格有效 ${counts.active_ruler_count.toLocaleString()} 只`
            : '大格父尺 B(k) · 不复权 · LOG'
        }
        explanation={{
          label: '扫描规则口径',
          content: (
            <ol>
              <li>
                <strong>与空间看图完全同源</strong>：逐股运行同一套大格父尺{' '}
                <code>B(k)</code> 规则引擎，点进「逐日回放训练」看到的格线逐位一致。
              </li>
              <li>
                <strong>大格底·极致缩量</strong>：价格处于大格下行区（
                <code>k≥1</code>），收盘或日低贴近大格底线 <code>B(k)</code>{' '}
                ≤2%，且当日成交量 ≤ 前20日均量 55%（并处于近20日地量前3或 ≤
                前5日均量 65%）；已自动排除一字跌停封死与停牌。
              </li>
              <li>
                <strong>踩线·3–5×放量</strong>：价格贴近或跨越大格主线 / 50%
                中轴（≤2.5% 或跨线有效 K），当日量比（较昨或较前5日均量）≥3×
                且未大阴砸穿，重点标出 3–5× 区间。
              </li>
              <li>
                <strong>全部大格底≤2%</strong>
                ：保留全市场全部贴近大格底线 ≤2% 的标的，便于按量能、跌深（
                <code>k≥2</code>）或单格振幅自由翻看。
              </li>
            </ol>
          ),
        }}
      >
        <SiteLink href="/chips">每日筹码</SiteLink>
        <SiteLink href="/golden/daily">每日画线</SiteLink>
        <SiteLink href="/golden/space-scan" aria-current="page">
          大格扫描
        </SiteLink>
        <SiteLink
          href={
            selectedRow
              ? `/golden/video-space?code=${selectedRow.code}`
              : '/golden/video-space'
          }
        >
          空间看图
        </SiteLink>
      </WorkbenchPageBar>
      <WorkbenchShell
        contentClassName="ss-workspace"
        sidebar={
          <aside className="ss-sidebar wb-sidebar" aria-label="大格扫描名单">
            <div className="ss-tabs" role="tablist" aria-label="扫描模式">
              {BUCKET_META.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={bucket === item.id}
                  onClick={() => selectBucket(item.id)}
                >
                  <span>{item.label}</span>
                  <strong>{doc ? tabCounts[item.id] : '—'}</strong>
                </button>
              ))}
            </div>
            <div className="ss-filter-box">
              <input
                type="search"
                className="ss-search"
                aria-label="搜索扫描结果股票"
                placeholder="搜名称或代码，如 300502"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(0);
                }}
              />
              <div className="ss-select-row">
                <select
                  aria-label="板块筛选"
                  value={boardFilter}
                  onChange={(e) => {
                    setBoardFilter(e.target.value as BoardFilter);
                    setPage(0);
                  }}
                >
                  <option value="ALL">全部板块</option>
                  <option value="MAIN_GEM">主板 + 创业板</option>
                  <option value="MAIN">仅沪深主板</option>
                  <option value="GEM">仅创业板</option>
                  <option value="STAR">仅科创板</option>
                  <option value="BSE">仅北交所</option>
                </select>
                <select
                  aria-label="排序方式"
                  value={sort}
                  onChange={(e) => {
                    setSort(e.target.value as SpaceScanSort);
                    setPage(0);
                  }}
                >
                  <option value="SHRINK">缩量极致优先</option>
                  <option value="SURGE">3–5×放量优先</option>
                  <option value="CLOSEST">距底最近优先</option>
                  <option value="DEPTH">深跌格数优先</option>
                  <option value="AMPLITUDE">单格振幅优先</option>
                </select>
              </div>
              <div className="ss-checks">
                <label>
                  <input
                    type="checkbox"
                    checked={hideSt}
                    onChange={(e) => {
                      setHideSt(e.target.checked);
                      setPage(0);
                    }}
                  />
                  隐ST
                </label>
                {bucket !== 'LINE_SURGE' && (
                  <label>
                    <input
                      type="checkbox"
                      checked={deepOnly}
                      onChange={(e) => {
                        setDeepOnly(e.target.checked);
                        setPage(0);
                      }}
                    />
                    深跌≥2格
                  </label>
                )}
                <label>
                  <input
                    type="checkbox"
                    checked={wideOnly}
                    onChange={(e) => {
                      setWideOnly(e.target.checked);
                      setPage(0);
                    }}
                  />
                  宽格≥10%
                </label>
              </div>
              <p className="ss-tab-hint">
                共 {filtered.length} 只 · 键盘 ↑ / ↓ 快速翻阅
              </p>
            </div>
            <ul
              ref={listArea}
              className="ss-list wb-stock-list"
              aria-label="当前分组扫描结果"
            >
              {phase === 'loading' && !doc && (
                <li>
                  <WorkbenchListSkeleton />
                </li>
              )}
              {doc && !visible.length && (
                <li className="ss-list-empty">
                  当前筛选条件下无命中标的，可放宽板块/深跌筛选或切换分组。
                </li>
              )}
              {visible.map((row) => {
                const isRise = (row.pct_change ?? 0) >= 0;
                const isSurgeTab = bucket === 'LINE_SURGE';
                return (
                  <li key={row.code}>
                    <button
                      type="button"
                      className="ss-stock-row wb-stock-row"
                      data-stock-key={row.code}
                      aria-label={`${row.name} ${row.code}`}
                      aria-pressed={row.code === activeCode}
                      onClick={() => setSelectedCode(row.code)}
                    >
                      <span className="ss-row-top">
                        <span className="ss-row-name">
                          <strong>{row.name}</strong>
                          <em className="ss-board-tag">
                            {BOARD_LABELS[row.board]}
                          </em>
                        </span>
                        <span className="ss-row-quote">
                          <b>{money(row.close)}</b>
                          <small
                            className={
                              row.pct_change === null
                                ? ''
                                : isRise
                                  ? 'ss-rise'
                                  : 'ss-fall'
                            }
                          >
                            {signedPct(row.pct_change)}
                          </small>
                        </span>
                      </span>
                      <span className="ss-row-bottom">
                        <span className="ss-code">{row.code}</span>
                        <span className="ss-tag ss-tag-grid">
                          {isSurgeTab
                            ? `${formatLineLabel(row.key_line_k, row.key_line_is_half)} ${signedPct(row.key_line_dist_pct)}`
                            : `B(${row.floor_k}) ${signedPct(row.floor_dist_pct)}`}
                        </span>
                        {isSurgeTab ? (
                          <span
                            className={`ss-tag ${row.surge_band === 'SURGE_3_5X' ? 'ss-tag-surge-gold' : 'ss-tag-surge'}`}
                          >
                            {row.surge_peak_ratio !== null
                              ? `${row.surge_peak_ratio.toFixed(1)}×量`
                              : '放量'}
                          </span>
                        ) : row.buckets.includes('FLOOR_SHRINK') ? (
                          <span className="ss-tag ss-tag-shrink">
                            {row.vol_rank_20 === 1
                              ? `20日地量 ${row.ratio_ma20?.toFixed(2) ?? ''}×`
                              : `缩量 ${row.ratio_ma20?.toFixed(2) ?? ''}×`}
                          </span>
                        ) : (
                          <span className="ss-tag ss-tag-muted">
                            20日量 {row.ratio_ma20?.toFixed(2) ?? '—'}×
                          </span>
                        )}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            <WorkbenchListFooter
              count={filtered.length}
              page={clampedPage}
              pageSize={PAGE_SIZE}
              onPageChange={setPage}
            />
          </aside>
        }
      >
        {phase === 'loading' && !doc && (
          <WorkbenchState
            state={{ kind: 'loading', label: '正在加载全市场大格扫描结果…' }}
          />
        )}
        {phase === 'error' && !doc && (
          <WorkbenchState
            state={{
              kind: 'error',
              message: error || '大格扫描结果暂时无法读取。',
              onRetry: triggerReload,
            }}
          />
        )}
        {doc && !selectedRow && (
          <WorkbenchState
            state={{
              kind: 'empty',
              title: '当前筛选下没有命中标的',
              message: activeMeta.hint,
            }}
          />
        )}
        {doc && selectedRow && (
          <div className="ss-detail">
            <div className="ss-detail-head">
              <div className="ss-detail-title">
                <h2>
                  {selectedRow.name} <small>{selectedRow.code}</small>
                </h2>
                <span className="ss-board-pill">
                  {BOARD_LABELS[selectedRow.board]}
                </span>
                <span className="ss-price-pill">
                  收 {money(selectedRow.close)}{' '}
                  <strong
                    className={
                      selectedRow.pct_change === null
                        ? ''
                        : selectedRow.pct_change >= 0
                          ? 'ss-rise'
                          : 'ss-fall'
                    }
                  >
                    {signedPct(selectedRow.pct_change)}
                  </strong>
                  {selectedRow.turnover_pct !== null && (
                    <em> · 换手 {selectedRow.turnover_pct.toFixed(2)}%</em>
                  )}
                </span>
              </div>
              <div className="ss-detail-actions">
                <button
                  type="button"
                  className="vs-compact-btn"
                  aria-pressed={showVolume}
                  onClick={() => setShowVolume((v) => !v)}
                >
                  {showVolume ? '隐藏成交量' : '显示成交量'}
                </button>
                <button
                  type="button"
                  className="vs-compact-btn"
                  aria-pressed={expanded}
                  onClick={() => setExpanded((v) => !v)}
                >
                  {expanded ? '40根视角' : '展开120根'}
                </button>
                <SiteLink
                  className="ss-train-link"
                  href={`/golden/video-space?code=${selectedRow.code}`}
                >
                  进入逐日回放训练 →
                </SiteLink>
              </div>
            </div>

            <div className="ss-metrics-strip">
              <div className="ss-metric-card">
                <span className="ss-metric-label">大格底位置</span>
                <strong>
                  {formatDepthLabel(selectedRow.floor_k)} ·{' '}
                  {money(selectedRow.floor_price)}
                </strong>
                <small>
                  收盘距底 {signedPct(selectedRow.floor_dist_pct)}
                  {selectedRow.floor_touch === 'LOW_TOUCH' &&
                  selectedRow.floor_low_dist_pct !== null
                    ? `（下影探底 ${signedPct(selectedRow.floor_low_dist_pct)}）`
                    : selectedRow.floor_touch === 'CLOSE_NEAR'
                      ? '（收盘贴底 ≤2%）'
                      : ''}
                  {' · '}单格振幅 {selectedRow.grid_amp_pct.toFixed(1)}%
                </small>
              </div>
              <div className="ss-metric-card">
                <span className="ss-metric-label">量能异动</span>
                <strong>
                  20日均量{' '}
                  {selectedRow.ratio_ma20 !== null
                    ? `${selectedRow.ratio_ma20.toFixed(2)}×`
                    : '—'}
                  {selectedRow.vol_rank_20 !== null
                    ? ` · 20日第${selectedRow.vol_rank_20}低量`
                    : ''}
                </strong>
                <small>
                  较昨{' '}
                  {selectedRow.ratio_1d !== null
                    ? `${selectedRow.ratio_1d.toFixed(2)}×`
                    : '—'}{' '}
                  · 较5日均{' '}
                  {selectedRow.ratio_ma5 !== null
                    ? `${selectedRow.ratio_ma5.toFixed(2)}×`
                    : '—'}
                  {selectedRow.vol_rank_60 !== null &&
                  selectedRow.vol_rank_60 <= 3
                    ? ` · 60日第${selectedRow.vol_rank_60}地量`
                    : ''}
                  {selectedRow.surge_band === 'SURGE_3_5X'
                    ? ' · 3–5×放量窗口'
                    : selectedRow.surge_band === 'SURGE_5X_PLUS'
                      ? ' · ≥5.5×爆量'
                      : ''}
                </small>
              </div>
              <div className="ss-metric-card">
                <span className="ss-metric-label">大格父尺锚点</span>
                <strong>
                  H {money(selectedRow.ruler_h)} / L{' '}
                  {money(selectedRow.ruler_l)}
                </strong>
                <small>
                  最近关键线{' '}
                  {formatLineLabel(
                    selectedRow.key_line_k,
                    selectedRow.key_line_is_half,
                  )}{' '}
                  {money(selectedRow.key_line_price)}（
                  {signedPct(selectedRow.key_line_dist_pct)}）
                </small>
              </div>
            </div>

            {stockState.kind === 'loading' && (
              <WorkbenchState
                state={{
                  kind: 'loading',
                  label: `正在加载 ${selectedRow.name} 大格 K 线…`,
                }}
              />
            )}
            {stockState.kind === 'error' && (
              <WorkbenchState
                state={{
                  kind: 'error',
                  message: stockState.message,
                  onRetry: () => {
                    setStockEntries((prev) => {
                      const next = { ...prev };
                      delete next[`${doc.dataset_id}:${selectedRow.code}`];
                      return next;
                    });
                  },
                }}
              />
            )}
            {stockState.kind === 'ready' && activeObservation && (
              <VideoSpaceChart
                stock={stockState.stock}
                observation={activeObservation}
                expanded={expanded}
                overlays={[]}
                showVolume={showVolume}
                showEffectiveDots={false}
              />
            )}

            <p className="ss-footnote">
              {activeMeta.hint} 本页仅作收盘大格与量能筛选辅助，不含买卖建议。
              {counts &&
                ` 本批 ${doc.as_of}：全市场 ${counts.universe_total.toLocaleString()} 只，有效大格 ${counts.active_ruler_count.toLocaleString()} 只，已自动剔除一字跌停封死 ${counts.limit_down_excluded_count} 只。`}
            </p>
          </div>
        )}
      </WorkbenchShell>
    </div>
  );
}
