'use client';

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { RefreshCw } from 'lucide-react';
import { SiteHeader } from '@/components/site-header';
import { SiteLink } from '@/components/site-router';
import { WorkbenchPageBar } from '@/components/workbench';
import {
  DEFAULT_SECTOR_POOLS,
  exportPoolsJson,
  importPoolsJson,
  loadStoredPools,
  parseCodeInput,
  resetStoredPools,
  saveStoredPools,
  uniquePoolCodes,
  type SectorPool,
} from '@/lib/sector-pools';
import {
  classifyBottomHit,
  loadSectorDashboard,
  summarizeHedgeBarometer,
  summarizeMacroGate,
  summarizeSectorPool,
  type SectorDashboardData,
  type SectorMemberMetrics,
  type SectorPoolSummary,
} from '@/lib/sectors';
import '../chips/chips.css';
import '../chips/workbench.css';
import './sectors.css';

export const dynamic = 'force-static';

type MainTab = 'overview' | 'scanner';
type MemberFilter =
  | 'ALL'
  | 'WIDE_10'
  | 'EFFECTIVE_K'
  | 'ABOVE_50'
  | 'NEAR_BOTTOM'
  | 'VOL_2X'
  | 'PULLBACK'
  | 'BOLL_3X'
  | 'CONC_20'
  | 'ACTIVE_TURNOVER'
  | 'RISING_EXT'
  | 'CHIP_PASS';
type MemberSort = 'return' | 'vol1d' | 'turnover' | 'bottom' | 'amplitude' | 'code';
type MarketQuickTab = 'NEAR_L' | 'BELOW_NEAR' | 'NEAR_M' | 'ABOVE';

const fmtPct = (v: number | null, digits = 2) =>
  v === null || !Number.isFinite(v)
    ? '—'
    : `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`;
const fmtPrice = (v: number | string | null) =>
  v === null || !Number.isFinite(Number(v))
    ? '—'
    : Number(v).toLocaleString('zh-CN', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 3,
      });
const fmtRatio = (v: number | null) =>
  v === null || !Number.isFinite(v) ? '—' : `${v.toFixed(2)}×`;

function pctClass(v: number | null): string {
  if (v === null) return 'sec-num-flat';
  if (v > 0) return 'sec-num-up';
  if (v < 0) return 'sec-num-down';
  return 'sec-num-flat';
}

function volBadge(m: SectorMemberMetrics): { text: string; cls: string } {
  if (m.isVol3x) return { text: '≥3×巨量', cls: 'sec-tag-surge3' };
  if (m.isVol2x) return { text: '≥2×倍量', cls: 'sec-tag-surge2' };
  if (m.volBottom5d2x) return { text: '5日放量底', cls: 'sec-tag-surge2' };
  if (m.gentleExpand) return { text: '温和放量', cls: 'sec-tag-accent' };
  if (m.isKeyVol12x) return { text: '≥1.2×放量', cls: 'sec-tag-accent' };
  if (m.isShrink12x) return { text: '≤0.83×缩量', cls: 'sec-tag-muted' };
  return { text: m.volSignal === 'UNKNOWN' ? '待核' : '常规', cls: 'sec-tag-muted' };
}

function regimeClass(regime: SectorPoolSummary['regime']): string {
  if (regime === '强势主升') return 'sec-regime-strong';
  if (regime === '稳健多头') return 'sec-regime-bull';
  if (regime === '转弱警戒') return 'sec-regime-weak';
  return 'sec-regime-mixed';
}

const poolStoreListeners = new Set<() => void>();
let cachedRawPools: string | null | undefined;
let cachedParsedPools: readonly SectorPool[] = DEFAULT_SECTOR_POOLS;

function subscribePools(listener: () => void) {
  poolStoreListeners.add(listener);
  return () => {
    poolStoreListeners.delete(listener);
  };
}
function notifyPoolsChanged() {
  cachedRawPools = undefined;
  for (const listener of poolStoreListeners) listener();
}
function getClientPoolsSnapshot(): readonly SectorPool[] {
  if (typeof window === 'undefined') return DEFAULT_SECTOR_POOLS;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem('stock.sectors.pools.v1');
  } catch {
    return DEFAULT_SECTOR_POOLS;
  }
  if (raw === cachedRawPools) return cachedParsedPools;
  cachedRawPools = raw;
  cachedParsedPools = loadStoredPools();
  return cachedParsedPools;
}
function getServerPoolsSnapshot(): readonly SectorPool[] {
  return DEFAULT_SECTOR_POOLS;
}

type FetchState = {
  readonly key: string;
  readonly poolSignature: string;
  readonly status: 'loading' | 'ready' | 'error';
  readonly data: SectorDashboardData | null;
  readonly error: string;
};

export default function SectorsPage() {
  const pools = useSyncExternalStore(
    subscribePools,
    getClientPoolsSnapshot,
    getServerPoolsSnapshot,
  );
  const [progress, setProgress] = useState<{ done: number; total: number }>({
    done: 0,
    total: 0,
  });
  const [revision, setRevision] = useState(0);
  const [fetchState, setFetchState] = useState<FetchState>({
    key: '',
    poolSignature: '',
    status: 'loading',
    data: null,
    error: '',
  });

  const [activeTab, setActiveTab] = useState<MainTab>('overview');
  const [selectedPoolId, setSelectedPoolId] = useState<string>('nuclear');
  const [memberFilter, setMemberFilter] = useState<MemberFilter>('ALL');
  const [memberSort, setMemberSort] = useState<MemberSort>('return');
  const [memberSearch, setMemberSearch] = useState('');

  // Tab 2 scanner controls
  const [bottomThreshold, setBottomThreshold] = useState<2 | 3 | 4>(3);
  const [requireWide10, setRequireWide10] = useState(true);
  const [hideFloating, setHideFloating] = useState(false);
  const [hideColdTurnover, setHideColdTurnover] = useState(false);
  const [marketQuickTab, setMarketQuickTab] = useState<MarketQuickTab>('NEAR_L');
  const [marketSearch, setMarketSearch] = useState('');

  // Pool manager state
  const [managerOpen, setManagerOpen] = useState(false);
  const [editPoolId, setEditPoolId] = useState<string>('nuclear');
  const [addCodesInput, setAddCodesInput] = useState('');
  const [newPoolName, setNewPoolName] = useState('');
  const [newPoolCodes, setNewPoolCodes] = useState('');
  const [importJsonText, setImportJsonText] = useState('');
  const [managerNotice, setManagerNotice] = useState('');

  const lastForcedRevision = useRef(0);
  const poolSignature = useMemo(
    () => pools.map((p) => `${p.id}:${p.codes.join(',')}`).join('|'),
    [pools],
  );
  const requestKey = `${poolSignature}#${revision}`;

  useEffect(() => {
    const controller = new AbortController();
    const shouldForceRefresh = revision > lastForcedRevision.current;
    if (shouldForceRefresh) lastForcedRevision.current = revision;
    void loadSectorDashboard({
      pools,
      signal: controller.signal,
      forceRefresh: shouldForceRefresh,
      onProgress: (next) => {
        if (!controller.signal.aborted) setProgress(next);
      },
    })
      .then((result) => {
        if (!controller.signal.aborted) {
          setFetchState({
            key: requestKey,
            poolSignature,
            status: 'ready',
            data: result,
            error: '',
          });
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setFetchState((prev) => ({
            key: requestKey,
            poolSignature,
            status: 'error',
            data: prev.poolSignature === poolSignature ? prev.data : null,
            error:
              err instanceof Error ? err.message : '板块数据读取失败，请重试。',
          }));
        }
      });
    return () => controller.abort();
  }, [requestKey, poolSignature, pools, revision]);

  const data = fetchState.key === requestKey ? fetchState.data : null;
  const catalogValidCodes = fetchState.data?.validCodes;
  const loading = fetchState.key !== requestKey || fetchState.status === 'loading';
  const error = fetchState.key === requestKey ? fetchState.error : '';

  const corePools = useMemo(
    () => pools.filter((p) => p.role === 'core'),
    [pools],
  );
  const hedgePool = useMemo(
    () => pools.find((p) => p.role === 'hedge') ?? null,
    [pools],
  );

  const sectorSummaries = useMemo(() => {
    if (!data) return [];
    return corePools.map((pool) => {
      const members = pool.codes
        .map((c) => data.membersByCode.get(c))
        .filter((m): m is SectorMemberMetrics => Boolean(m));
      return summarizeSectorPool(
        pool,
        members,
        bottomThreshold,
        data.syncStatus.concentrationSynced,
      );
    });
  }, [corePools, data, bottomThreshold]);

  const hedgeSummary = useMemo(() => {
    if (!data || !hedgePool) return null;
    const members = hedgePool.codes
      .map((c) => data.membersByCode.get(c))
      .filter((m): m is SectorMemberMetrics => Boolean(m));
    return summarizeHedgeBarometer(members, hedgePool.codes.length);
  }, [data, hedgePool]);

  const macroGate = useMemo(() => {
    if (!data) return null;
    return summarizeMacroGate({
      indices: data.indices,
      sectorSummaries,
      hedge: hedgeSummary,
    });
  }, [data, sectorSummaries, hedgeSummary]);

  const activePool =
    corePools.find((p) => p.id === selectedPoolId) ?? corePools[0] ?? null;
  const activePoolSummary =
    sectorSummaries.find((s) => s.pool.id === activePool?.id) ?? null;

  const activeMembers = useMemo(() => {
    if (!data || !activePool) return [];
    const raw = activePool.codes
      .map((c) => data.membersByCode.get(c))
      .filter((m): m is SectorMemberMetrics => Boolean(m));
    const q = memberSearch.trim().toLowerCase();
    const filtered = raw.filter((m) => {
      if (q && !m.code.includes(q) && !m.name.toLowerCase().includes(q))
        return false;
      if (memberFilter !== 'ALL' && !m.asOfMatch) return false;
      switch (memberFilter) {
        case 'WIDE_10':
          return m.rulerAmplitudePct !== null && m.rulerAmplitudePct >= 10;
        case 'EFFECTIVE_K':
          return m.rulerReady && m.isEffectiveK;
        case 'ABOVE_50':
          return m.rulerReady && m.above50;
        case 'NEAR_BOTTOM':
          return classifyBottomHit(m, bottomThreshold) !== null;
        case 'VOL_2X':
          return m.isVol2x;
        case 'PULLBACK':
          return m.pullbackMatched;
        case 'BOLL_3X':
          return m.boll3xBreakout;
        case 'CONC_20':
          return m.concentration20Pass;
        case 'ACTIVE_TURNOVER':
          return m.turnoverTier === 'ACTIVE';
        case 'RISING_EXT':
          return m.risingExtended;
        case 'CHIP_PASS':
          return m.chipScreenPass;
        default:
          return true;
      }
    });
    return filtered.sort((a, b) => {
      if (a.asOfMatch !== b.asOfMatch) return a.asOfMatch ? -1 : 1;
      if (memberSort === 'return')
        return (b.returnPct ?? -999) - (a.returnPct ?? -999);
      if (memberSort === 'vol1d')
        return (b.volRatio1d ?? -1) - (a.volRatio1d ?? -1);
      if (memberSort === 'turnover')
        return (b.turnoverPct ?? -1) - (a.turnoverPct ?? -1);
      if (memberSort === 'bottom')
        return (
          Math.abs(a.distToBottomPct ?? 999) - Math.abs(b.distToBottomPct ?? 999)
        );
      if (memberSort === 'amplitude')
        return (b.rulerAmplitudePct ?? -1) - (a.rulerAmplitudePct ?? -1);
      return a.code.localeCompare(b.code);
    });
  }, [data, activePool, memberFilter, memberSort, memberSearch, bottomThreshold]);

  // Tab 2: Core pool deduplicated CURRENT-SESSION members (stale ETF/suspended isolated!)
  const corePoolCurrentMembers = useMemo(() => {
    if (!data) return [];
    const sectorsByCode = new Map<string, string[]>();
    for (const pool of corePools) {
      for (const code of pool.codes) {
        const list = sectorsByCode.get(code) ?? [];
        list.push(pool.name);
        sectorsByCode.set(code, list);
      }
    }
    const items: { member: SectorMemberMetrics; sectors: string }[] = [];
    for (const [code, names] of sectorsByCode.entries()) {
      const member = data.membersByCode.get(code);
      if (member && member.asOfMatch)
        items.push({ member, sectors: names.join(' / ') });
    }
    return items;
  }, [corePools, data]);

  const scannerNearBottom = useMemo(() => {
    return corePoolCurrentMembers
      .map((item) => ({
        ...item,
        hitKind: classifyBottomHit(item.member, bottomThreshold),
      }))
      .filter(({ member, hitKind }) => {
        if (!hitKind) return false;
        if (
          requireWide10 &&
          (member.rulerAmplitudePct === null || member.rulerAmplitudePct < 10)
        )
          return false;
        if (hideFloating && !member.isEffectiveK) return false;
        if (hideColdTurnover && member.turnoverTier === 'DEAD') return false;
        return true;
      })
      .sort((a, b) => {
        if (a.hitKind !== b.hitKind)
          return a.hitKind === 'CLOSE_NEAR' ? -1 : 1;
        return (
          Math.abs(a.member.distToBottomPct ?? 999) -
            Math.abs(b.member.distToBottomPct ?? 999) ||
          (b.member.volRatio1d ?? 0) - (a.member.volRatio1d ?? 0)
        );
      });
  }, [
    corePoolCurrentMembers,
    bottomThreshold,
    requireWide10,
    hideFloating,
    hideColdTurnover,
  ]);

  const scannerAbove50 = useMemo(() => {
    return corePoolCurrentMembers
      .filter(({ member }) => {
        if (!member.rulerReady || !member.above50) return false;
        if (
          requireWide10 &&
          (member.rulerAmplitudePct === null || member.rulerAmplitudePct < 10)
        )
          return false;
        if (hideFloating && !member.isEffectiveK) return false;
        if (hideColdTurnover && member.turnoverTier === 'DEAD') return false;
        return true;
      })
      .sort((a, b) => {
        if (a.member.above50TwoDays !== b.member.above50TwoDays)
          return a.member.above50TwoDays ? -1 : 1;
        if (a.member.pullbackMatched !== b.member.pullbackMatched)
          return a.member.pullbackMatched ? -1 : 1;
        if (a.member.isVol2x !== b.member.isVol2x)
          return a.member.isVol2x ? -1 : 1;
        return (b.member.returnPct ?? -999) - (a.member.returnPct ?? -999);
      });
  }, [corePoolCurrentMembers, requireWide10, hideFloating, hideColdTurnover]);

  // Search over ALL full-market rows BEFORE slicing top 80 for display!
  const marketQuickMatch = useMemo(() => {
    const gm = data?.fullMarketGolden;
    if (!gm) return { totalMatched: 0, shown: [] };
    const list =
      marketQuickTab === 'NEAR_L'
        ? gm.nearLRows
        : marketQuickTab === 'BELOW_NEAR'
          ? gm.belowNearRows
          : marketQuickTab === 'NEAR_M'
            ? gm.nearMidRows
            : gm.breakoutRows;
    const q = marketSearch.trim().toLowerCase();
    const matched = q
      ? list.filter(
          (r) => r.code.includes(q) || r.name.toLowerCase().includes(q),
        )
      : list;
    return { totalMatched: matched.length, shown: matched.slice(0, 80) };
  }, [data, marketQuickTab, marketSearch]);

  function commitPools(next: readonly SectorPool[], notice: string): boolean {
    const saved = saveStoredPools(next);
    if (!saved) {
      setManagerNotice(
        `浏览器本地存储写入失败（未持久化修改，刷新将恢复）。原操作：${notice}`,
      );
      return false;
    }
    notifyPoolsChanged();
    setManagerNotice(notice);
    return true;
  }

  function handleAddCodesToPool(e: { preventDefault(): void }) {
    e.preventDefault();
    const { accepted, invalid } = parseCodeInput(addCodesInput, catalogValidCodes);
    const targetPool = pools.find((p) => p.id === editPoolId);
    if (!targetPool) return;
    if (!accepted.length) {
      setManagerNotice(
        invalid.length
          ? `未添加：以下输入无效或不在已发布行情库中（${invalid.join('、')}）。`
          : '请输入至少一个 6 位股票代码。',
      );
      return;
    }
    const existingSet = new Set(targetPool.codes);
    const newlyAdded = accepted.filter((c) => !existingSet.has(c));
    const skippedDuplicates = accepted.length - newlyAdded.length;
    if (!newlyAdded.length) {
      setManagerNotice(
        `未新增：${accepted.join('、')} 已存在于「${targetPool.name}」${invalid.length ? `；忽略无效代码：${invalid.join('、')}` : ''}。`,
      );
      setAddCodesInput('');
      return;
    }
    const next = pools.map((p) =>
      p.id === editPoolId ? { ...p, codes: [...p.codes, ...newlyAdded] } : p,
    );
    setAddCodesInput('');
    commitPools(
      next,
      `已新增 ${newlyAdded.length} 只标的${skippedDuplicates ? `，跳过已有 ${skippedDuplicates} 只` : ''}${invalid.length ? `，忽略无效 ${invalid.join('、')}` : ''}。`,
    );
  }

  function handleRemoveCode(poolId: string, targetCode: string) {
    const pool = pools.find((p) => p.id === poolId);
    if (!pool || pool.codes.length <= 1) {
      setManagerNotice('每个观察池至少保留 1 只标的；如需删除请删除整个自定义板块。');
      return;
    }
    const next = pools.map((p) =>
      p.id === poolId
        ? { ...p, codes: p.codes.filter((c) => c !== targetCode) }
        : p,
    );
    commitPools(next, `已从「${pool.name}」移除 ${targetCode}。`);
  }

  function handleCreateCustomPool(e: { preventDefault(): void }) {
    e.preventDefault();
    const name = newPoolName.trim();
    if (!name) {
      setManagerNotice('请输入新主题板块名称。');
      return;
    }
    const { accepted, invalid } = parseCodeInput(newPoolCodes, catalogValidCodes);
    if (!accepted.length) {
      setManagerNotice(
        invalid.length
          ? `创建失败：无效代码 ${invalid.join('、')}。`
          : '请至少输入 1 个有效的 6 位股票代码。',
      );
      return;
    }
    const id = `custom-${Date.now()}`;
    const created: SectorPool = {
      id,
      name: name.slice(0, 24),
      role: 'core',
      description: `自定义观察池（${accepted.length}只）`,
      codes: accepted,
      custom: true,
    };
    const next = [...pools, created];
    if (
      commitPools(
        next,
        `已创建自定义板块「${created.name}」（${accepted.length} 只）${invalid.length ? `；忽略无效代码：${invalid.join('、')}` : ''}。`,
      )
    ) {
      setNewPoolName('');
      setNewPoolCodes('');
      setSelectedPoolId(id);
      setEditPoolId(id);
    }
  }

  function handleDeleteCustomPool(poolId: string) {
    const target = pools.find((p) => p.id === poolId);
    if (!target?.custom) return;
    const next = pools.filter((p) => p.id !== poolId);
    if (commitPools(next, `已删除自定义板块「${target.name}」。`)) {
      if (selectedPoolId === poolId) setSelectedPoolId(next[0]?.id ?? 'nuclear');
      if (editPoolId === poolId) setEditPoolId(next[0]?.id ?? 'nuclear');
    }
  }

  function handleExportPools() {
    setImportJsonText(exportPoolsJson(pools));
    setManagerNotice('已将当前观察池导出至下方 JSON 文本框，可复制保存或跨设备导入。');
  }

  function handleImportPools(e: { preventDefault(): void }) {
    e.preventDefault();
    const res = importPoolsJson(importJsonText, catalogValidCodes);
    if (!res.ok) {
      setManagerNotice(`导入失败：${res.error}`);
      return;
    }
    if (
      commitPools(
        res.pools,
        `已导入 ${res.pools.length} 个观察池（共 ${uniquePoolCodes(res.pools).length} 只已校验标的）。`,
      )
    ) {
      setSelectedPoolId(res.pools[0]?.id ?? 'nuclear');
      setEditPoolId(res.pools[0]?.id ?? 'nuclear');
    }
  }

  function handleResetPools() {
    const res = resetStoredPools();
    if (!res.ok) {
      setManagerNotice('浏览器本地存储清除失败，请手动清空站点缓存后重试。');
      return;
    }
    notifyPoolsChanged();
    setSelectedPoolId('nuclear');
    setEditPoolId('nuclear');
    setManagerNotice('已恢复默认 82 股核心观察池（核电/CPO/数字货币/机器人/医药/避险反指）。');
  }

  const totalUniqueCount = uniquePoolCodes(pools).length;
  const editPool = pools.find((p) => p.id === editPoolId) ?? pools[0];

  return (
    <div className="chip-site sec-page">
      <SiteHeader active="sectors">
        <button
          className="stock-header-refresh"
          aria-label="刷新板块广度"
          onClick={() => setRevision((v) => v + 1)}
          disabled={loading}
        >
          <RefreshCw size={14} />
          <span>{loading ? '同步中' : '刷新'}</span>
        </button>
      </SiteHeader>
      <WorkbenchPageBar
        title="核心板块广度与空间扫描"
        date={data?.asOf}
        dateLabel="实际行情日"
        modeLabel={`复用每日不复权日线 · ${totalUniqueCount} 只核心标的 · 跨模块联动 · 非实时`}
      >
        <SiteLink href="/golden/video-space">视频空间观察</SiteLink>
        <SiteLink href="/golden/daily">每日画线</SiteLink>
        <SiteLink href="/chips">每日筹码</SiteLink>
        <SiteLink href="/concentration">连续集中度</SiteLink>
        <SiteLink href="/trend">趋势量价</SiteLink>
      </WorkbenchPageBar>

      <main className="sec-main">
        {loading && (
          <output className="sec-progress-bar">
            <span>
              正在并行载入并融合空间/量价/筹码/集中度/指数指标…{' '}
              {progress.total > 0
                ? `${progress.done} / ${progress.total} 只`
                : '读取目录与跨模块筛选清单'}
            </span>
            {progress.total > 0 && (
              <div className="sec-progress-track">
                <div
                  className="sec-progress-fill"
                  style={{
                    width: `${Math.min(100, Math.round((progress.done / progress.total) * 100))}%`,
                  }}
                />
              </div>
            )}
          </output>
        )}

        {error && (
          <div className="sec-alert-error" role="alert">
            <span>{error}</span>
            <button type="button" onClick={() => setRevision((v) => v + 1)}>
              重新加载
            </button>
          </div>
        )}

        {/* Top Macro Gate & Dual Index Bar */}
        {macroGate && (
          <section
            className={`sec-macro sec-macro-${macroGate.state.toLowerCase()}`}
            aria-label="宏观开仓总开关与大盘指数"
          >
            <div className="sec-macro-main">
              <div className="sec-macro-head">
                <strong>宏观开仓总闸</strong>
                <span className={`sec-macro-pill sec-macro-pill-${macroGate.state.toLowerCase()}`}>
                  {macroGate.label}
                </span>
                <small>{macroGate.reason}</small>
              </div>
              {data && (data.syncStatus.concentrationNote || data.syncStatus.trendNote) && (
                <small className="sec-sync-note">
                  {[data.syncStatus.concentrationNote, data.syncStatus.trendNote]
                    .filter(Boolean)
                    .join(' · ')}
                </small>
              )}
            </div>
            <div className="sec-macro-indices">
              {macroGate.indices.map((idx) => (
                <SiteLink
                  key={idx.code}
                  href={`/golden/video-space?code=${idx.code}`}
                  className="sec-index-chip"
                >
                  <div>
                    <strong>{idx.name}</strong>
                    <span className={pctClass(idx.returnPct)}>
                      {fmtPrice(idx.close)} ({fmtPct(idx.returnPct)})
                    </span>
                  </div>
                  <small>
                    MA5{' '}
                    {idx.aboveMa5 === null
                      ? '待核'
                      : idx.aboveMa5
                        ? '线上'
                        : '线下'}{' '}
                    · MA10{' '}
                    {idx.aboveMa10 === null
                      ? '待核'
                      : idx.aboveMa10
                        ? '线上'
                        : '线下'}{' '}
                    · {idx.floorLabel}
                    {!idx.asOfMatch ? ` · 截至 ${idx.date}` : ''}
                  </small>
                </SiteLink>
              ))}
            </div>
          </section>
        )}

        {/* Hedge Barometer Strip */}
        {hedgeSummary && (
          <section
            className={`sec-hedge sec-hedge-${hedgeSummary.status.toLowerCase()}`}
            aria-label="避险反指风向标"
          >
            <div className="sec-hedge-head">
              <div className="sec-hedge-title">
                <strong>避险反指风向标</strong>
                <span
                  className={`sec-hedge-pill sec-hedge-pill-${hedgeSummary.status.toLowerCase()}`}
                >
                  {hedgeSummary.label}
                </span>
                <small>
                  当日有效 {hedgeSummary.validCount}/{hedgeSummary.total} · 红盘{' '}
                  {hedgeSummary.redCount} · 绿盘 {hedgeSummary.greenCount} · 均涨跌{' '}
                  <b className={pctClass(hedgeSummary.avgReturnPct)}>
                    {fmtPct(hedgeSummary.avgReturnPct)}
                  </b>
                  {hedgeSummary.vol2xCount > 0 &&
                    ` · ≥2×异动 ${hedgeSummary.vol2xCount} 只`}
                  {hedgeSummary.staleCount > 0 &&
                    ` · 停牌/跨日排除 ${hedgeSummary.staleCount} 只`}
                </small>
              </div>
              <small className="sec-hedge-hint">
                银行 / 中字头 / 石油 / 白酒齐红偏避险，回落利好中小盘题材
              </small>
            </div>
            <div className="sec-hedge-chips">
              {hedgeSummary.members.map((m) => (
                <SiteLink
                  key={m.code}
                  href={`/golden/video-space?code=${m.code}`}
                  className={`sec-hedge-chip ${!m.asOfMatch ? 'sec-chip-stale' : ''}`}
                >
                  <span className="sec-hedge-name">{m.name}</span>
                  <span className={`sec-hedge-pct ${pctClass(m.returnPct)}`}>
                    {m.asOfMatch ? fmtPct(m.returnPct) : `沿用${m.date.slice(5)}`}
                  </span>
                  {m.asOfMatch && m.isVol2x && <i className="sec-dot-vol">量</i>}
                </SiteLink>
              ))}
            </div>
          </section>
        )}

        {/* Main View Switcher */}
        <div className="sec-tabs-bar">
          <div className="sec-tabs" role="tablist" aria-label="功能视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'overview'}
              onClick={() => setActiveTab('overview')}
            >
              核心板块广度与异动量总览
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'scanner'}
              onClick={() => setActiveTab('scanner')}
            >
              抄底（跌到位置）与站稳 50% 专项扫描池
              {data && (
                <span className="sec-tab-count">
                  {scannerNearBottom.length} / {scannerAbove50.length}
                </span>
              )}
            </button>
          </div>
          <button
            type="button"
            className="sec-manager-toggle"
            aria-expanded={managerOpen}
            onClick={() => setManagerOpen((v) => !v)}
          >
            {managerOpen ? '收起观察池管理' : '管理自选板块池 / 导入导出'}
          </button>
        </div>

        {/* Collapsible Custom Pool Manager */}
        {managerOpen && (
          <section className="sec-manager" aria-label="自定义板块观察池管理">
            <div className="sec-manager-grid">
              <form className="sec-manager-card" onSubmit={handleAddCodesToPool}>
                <h3>编辑已有板块成分</h3>
                <label>
                  选择板块
                  <select
                    value={editPoolId}
                    onChange={(e) => setEditPoolId(e.target.value)}
                  >
                    {pools.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}（{p.codes.length}只）
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  追加股票代码（空格/逗号分隔，自动校验 A 股清单）
                  <input
                    type="text"
                    placeholder="如 300502, 002724"
                    value={addCodesInput}
                    onChange={(e) => setAddCodesInput(e.target.value)}
                  />
                </label>
                <div className="sec-manager-actions">
                  <button type="submit">加入该板块</button>
                  {editPool?.custom && (
                    <button
                      type="button"
                      className="sec-btn-danger"
                      onClick={() => handleDeleteCustomPool(editPool.id)}
                    >
                      删除此自定义板块
                    </button>
                  )}
                </div>
                {editPool && (
                  <div className="sec-code-pills">
                    {editPool.codes.map((c) => {
                      const member = data?.membersByCode.get(c);
                      return (
                        <span key={c} className="sec-code-pill">
                          {member ? `${member.name} ${c}` : c}
                          <button
                            type="button"
                            aria-label={`移除 ${c}`}
                            onClick={() => handleRemoveCode(editPool.id, c)}
                          >
                            ×
                          </button>
                        </span>
                      );
                    })}
                  </div>
                )}
              </form>

              <form className="sec-manager-card" onSubmit={handleCreateCustomPool}>
                <h3>新增自定义主线板块</h3>
                <label>
                  新板块名称
                  <input
                    type="text"
                    placeholder="如：商业航天 / 低空经济"
                    value={newPoolName}
                    onChange={(e) => setNewPoolName(e.target.value)}
                  />
                </label>
                <label>
                  初始成分代码（6 位代码，支持批量粘贴）
                  <textarea
                    rows={3}
                    placeholder="如 600118, 002151, 300102"
                    value={newPoolCodes}
                    onChange={(e) => setNewPoolCodes(e.target.value)}
                  />
                </label>
                <div className="sec-manager-actions">
                  <button type="submit">创建并载入</button>
                  <button
                    type="button"
                    className="sec-btn-ghost"
                    onClick={handleResetPools}
                  >
                    恢复默认 82 股观察池
                  </button>
                </div>
              </form>
            </div>

            <form className="sec-manager-io" onSubmit={handleImportPools}>
              <label>
                跨设备 JSON 备份 / 导入
                <textarea
                  rows={3}
                  placeholder="点下方“导出当前观察池 JSON”生成配置，或粘贴已有 JSON 后点“导入配置”"
                  value={importJsonText}
                  onChange={(e) => setImportJsonText(e.target.value)}
                />
              </label>
              <div className="sec-manager-actions">
                <button
                  type="button"
                  className="sec-btn-ghost"
                  onClick={handleExportPools}
                >
                  导出当前观察池 JSON
                </button>
                <button type="submit">导入 JSON 配置</button>
              </div>
            </form>

            {managerNotice && (
              <output className="sec-manager-notice">{managerNotice}</output>
            )}
            <p className="sec-manager-foot">
              提示：所有广度统计仅纳入与当前交易日对齐的标的；ETF 快照或停牌沿用收盘的标的会自动隔离并单独标注，不污染当日广度。
            </p>
          </section>
        )}

        {/* TAB 1: Overview */}
        {activeTab === 'overview' && data && (
          <>
            <section className="sec-section" aria-label="核心板块广度对比">
              <div className="sec-section-head">
                <h2>核心主线板块广度对比（仅计当日有效行情）</h2>
                <small>
                  点击任意板块行切换下方明细与同层楼层分布 · 距底阈值当前按 ≤{bottomThreshold}%
                </small>
              </div>
              <div className="sec-table-wrap">
                <table className="sec-table sec-summary-table">
                  <thead>
                    <tr>
                      <th>板块 / 状态</th>
                      <th>均涨跌 / 均换手</th>
                      <th>站上 MA5</th>
                      <th>站上 MA10</th>
                      <th>双均线下</th>
                      <th>站稳 50% 中线</th>
                      <th>距底 ≤{bottomThreshold}%</th>
                      <th>异动量 / 回踩 / 集中度</th>
                      <th>涨停 / 大跌 / 3连跌</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sectorSummaries.map((s) => (
                      <tr
                        key={s.pool.id}
                        className={
                          activePool?.id === s.pool.id ? 'sec-row-selected' : ''
                        }
                        onClick={() => setSelectedPoolId(s.pool.id)}
                      >
                        <th>
                          <button
                            type="button"
                            className="sec-pool-btn"
                            aria-pressed={activePool?.id === s.pool.id}
                            onClick={() => setSelectedPoolId(s.pool.id)}
                          >
                            <strong>{s.pool.name}</strong>
                            <span className={`sec-regime ${regimeClass(s.regime)}`}>
                              {s.regime}
                            </span>
                          </button>
                          <small>
                            当日 {s.currentLoaded}/{s.total}只
                            {s.staleCount > 0 ? `（另${s.staleCount}只跨日/停牌）` : ''} ·
                            有效K {s.effectiveKCount}
                            {s.risingExtendedCount > 0
                              ? ` · 上涨延展 ${s.risingExtendedCount}`
                              : ''}
                          </small>
                        </th>
                        <td>
                          <b className={pctClass(s.avgReturnPct)}>
                            {fmtPct(s.avgReturnPct)}
                          </b>
                          <small>
                            红{s.upCount}/绿{s.downCount}
                            {s.avgTurnoverPct !== null
                              ? ` · 均换手 ${s.avgTurnoverPct.toFixed(1)}%`
                              : ''}
                          </small>
                        </td>
                        <td>
                          <b>
                            {s.ma5Total > 0 ? `${s.aboveMa5Pct.toFixed(0)}%` : '待核'}
                          </b>
                          <small>
                            {s.aboveMa5Count}/{s.ma5Total}
                          </small>
                        </td>
                        <td>
                          <b>
                            {s.ma10Total > 0
                              ? `${s.aboveMa10Pct.toFixed(0)}%`
                              : '待核'}
                          </b>
                          <small>
                            {s.aboveMa10Count}/{s.ma10Total}
                          </small>
                        </td>
                        <td>
                          <b
                            className={
                              s.belowBothMaTotal > 0 && s.belowBothMaPct >= 50
                                ? 'sec-num-down'
                                : ''
                            }
                          >
                            {s.belowBothMaTotal > 0
                              ? `${s.belowBothMaPct.toFixed(0)}%`
                              : '待核'}
                          </b>
                          <small>
                            {s.belowBothMaCount}/{s.belowBothMaTotal}
                          </small>
                        </td>
                        <td>
                          <b>
                            {s.rulerReadyCount > 0
                              ? `${s.above50Pct.toFixed(0)}%`
                              : '待核'}
                          </b>
                          <small>
                            {s.above50Count}/{s.rulerReadyCount}（同格连2日{' '}
                            {s.above50TwoDaysCount}）
                          </small>
                        </td>
                        <td>
                          <b>{s.nearBottomCloseCount}只</b>
                          <small>
                            {s.nearBottomProbeCount > 0
                              ? `另含下影探底 ${s.nearBottomProbeCount}只 · `
                              : ''}
                            <button
                              type="button"
                              className="sec-inline-link"
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedPoolId(s.pool.id);
                                setMemberFilter('NEAR_BOTTOM');
                              }}
                            >
                              筛选看
                            </button>
                          </small>
                        </td>
                        <td>
                          <b>
                            ≥2×:{s.vol2xCount} / ≥3×:{s.vol3xCount}
                          </b>
                          <small>
                            回踩{s.pullbackCount} · BOLL3×:{s.boll3xCount} · 集中20d+:
                            {s.conc20Count === null ? '待同步' : s.conc20Count}
                          </small>
                        </td>
                        <td>
                          <span className="sec-num-up">{s.limitUpCount}涨停</span> ·{' '}
                          <span className="sec-num-down">{s.bigDropCount}大跌</span>
                          <small>3连跌 {s.down3DaysCount}只</small>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            {activePool && (
              <section className="sec-section" aria-label="板块成分股明细">
                <div className="sec-section-head">
                  <div>
                    <h2>
                      {activePool.name} · 成分股空间与跨模块明细（{activeMembers.length} /{' '}
                      {activePool.codes.length} 只）
                    </h2>
                    <small>{activePool.description}</small>
                  </div>
                  <div className="sec-controls-inline">
                    <input
                      type="search"
                      aria-label="筛选成分股"
                      placeholder="搜代码或简称…"
                      value={memberSearch}
                      onChange={(e) => setMemberSearch(e.target.value)}
                    />
                    <select
                      aria-label="排序方式"
                      value={memberSort}
                      onChange={(e) =>
                        setMemberSort(e.target.value as MemberSort)
                      }
                    >
                      <option value="return">按当日涨幅</option>
                      <option value="vol1d">按昨日量比</option>
                      <option value="turnover">按换手率</option>
                      <option value="bottom">按距底由近到远</option>
                      <option value="amplitude">按单格振幅</option>
                      <option value="code">按代码</option>
                    </select>
                  </div>
                </div>

                {activePoolSummary && (
                  <div className="sec-floor-bar" aria-label="同板块楼层分布对照">
                    <span>同板块楼层分布（防滞后股补跌对照）：</span>
                    <span className="sec-tag sec-tag-surge2">
                      2楼以上 {activePoolSummary.floorBuckets.risingHigh}
                    </span>
                    <span className="sec-tag sec-tag-teal">
                      1楼突破 {activePoolSummary.floorBuckets.risingFirst}
                    </span>
                    <span className="sec-tag sec-tag-accent">
                      基准箱体 {activePoolSummary.floorBuckets.baseBox}
                    </span>
                    <span className="sec-tag sec-tag-warn">
                      下行1–2格 {activePoolSummary.floorBuckets.downShallow}
                    </span>
                    <span className="sec-tag sec-tag-down">
                      深跌3格+ {activePoolSummary.floorBuckets.downDeep}
                    </span>
                    {activePoolSummary.floorBuckets.pending > 0 && (
                      <span className="sec-tag sec-tag-muted">
                        待确认 {activePoolSummary.floorBuckets.pending}
                      </span>
                    )}
                  </div>
                )}

                <fieldset className="sec-filter-pills" aria-label="成分股快捷过滤">
                  {(
                    [
                      ['ALL', '全部'],
                      ['WIDE_10', '单格≥10%'],
                      ['ACTIVE_TURNOVER', '活跃换手≥3%'],
                      ['EFFECTIVE_K', '仅有效K'],
                      ['ABOVE_50', '站稳50%'],
                      ['NEAR_BOTTOM', `距底≤${bottomThreshold}%`],
                      ['VOL_2X', '≥2×异动量'],
                      ['PULLBACK', '放量缩回踩'],
                      ['BOLL_3X', 'BOLL+3×突破'],
                      ['CONC_20', '连续集中度20d+'],
                      ['RISING_EXT', '上涨延展态'],
                      ['CHIP_PASS', '筹码入选'],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={memberFilter === id}
                      onClick={() => setMemberFilter(id)}
                    >
                      {label}
                    </button>
                  ))}
                </fieldset>

                <div className="sec-table-wrap">
                  <table className="sec-table">
                    <thead>
                      <tr>
                        <th>标的（点击看空间图）</th>
                        <th>收盘 / 涨跌 / 换手</th>
                        <th>MA5 / MA10</th>
                        <th>量比（昨 / 前5日均）</th>
                        <th>当前楼层 / 单格振幅</th>
                        <th>50% 中线与距底位置</th>
                        <th>跨模块信号（筹码/集中/趋势）</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeMembers.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="sec-empty-cell">
                            当前过滤条件下暂无匹配标的，可放宽上方条件查看全部成分股。
                          </td>
                        </tr>
                      ) : (
                        activeMembers.map((m) => {
                          const vb = volBadge(m);
                          return (
                            <tr
                              key={m.code}
                              className={!m.asOfMatch ? 'sec-row-stale' : ''}
                            >
                              <th>
                                <SiteLink
                                  href={`/golden/video-space?code=${m.code}`}
                                  className="sec-stock-link"
                                >
                                  <strong>{m.name}</strong>
                                  <span>{m.code}</span>
                                </SiteLink>
                                <div className="sec-row-tags">
                                  {!m.asOfMatch && (
                                    <span className="sec-tag sec-tag-warn">
                                      {m.staleReason === 'ETF_SNAPSHOT'
                                        ? `快照 ${m.date}`
                                        : `沿用 ${m.date}`}
                                    </span>
                                  )}
                                  {m.isLimitUp && (
                                    <span className="sec-tag sec-tag-up">涨停</span>
                                  )}
                                  {m.risingExtended && (
                                    <span className="sec-tag sec-tag-teal">
                                      上涨延展
                                    </span>
                                  )}
                                  {m.down3Days && (
                                    <span className="sec-tag sec-tag-down">
                                      3连跌
                                    </span>
                                  )}
                                </div>
                              </th>
                              <td>
                                <b>{fmtPrice(m.close)}</b>
                                <small className={pctClass(m.returnPct)}>
                                  {m.asOfMatch
                                    ? `日 ${fmtPct(m.returnPct)}`
                                    : `末日 ${fmtPct(m.lastSessionReturnPct)}`}{' '}
                                  · 20日 {fmtPct(m.ret20dPct, 1)}
                                </small>
                                {m.turnoverPct !== null && (
                                  <small>
                                    换手{' '}
                                    <b
                                      className={
                                        m.turnoverTier === 'DEAD'
                                          ? 'sec-num-down'
                                          : ''
                                      }
                                    >
                                      {m.turnoverPct.toFixed(2)}%
                                    </b>
                                    {m.turnoverTier === 'DEAD' ? '（<1%偏冷）' : ''}
                                  </small>
                                )}
                              </td>
                              <td>
                                <span
                                  className={`sec-tag ${m.aboveMa5 === true ? 'sec-tag-up' : 'sec-tag-muted'}`}
                                >
                                  MA5{' '}
                                  {m.aboveMa5 === null
                                    ? '待核'
                                    : m.aboveMa5
                                      ? '线上'
                                      : '线下'}
                                </span>{' '}
                                <span
                                  className={`sec-tag ${m.aboveMa10 === true ? 'sec-tag-up' : 'sec-tag-muted'}`}
                                >
                                  MA10{' '}
                                  {m.aboveMa10 === null
                                    ? '待核'
                                    : m.aboveMa10
                                      ? '线上'
                                      : '线下'}
                                </span>
                                <small>
                                  {fmtPrice(m.ma5)} / {fmtPrice(m.ma10)}
                                </small>
                              </td>
                              <td>
                                <b>{fmtRatio(m.volRatio1d)}</b>
                                <span className={`sec-tag ${vb.cls}`}>{vb.text}</span>
                                <small>
                                  前5日均 {fmtRatio(m.volRatioMa5)} · 5/5日{' '}
                                  {fmtRatio(m.volRatio5d5d)}
                                </small>
                              </td>
                              <td>
                                <span>{m.floorLabel}</span>
                                <div className="sec-row-tags">
                                  {m.rulerAmplitudePct !== null && (
                                    <span
                                      className={`sec-tag ${
                                        m.rulerAmplitudePct >= 10
                                          ? 'sec-tag-teal'
                                          : 'sec-tag-muted'
                                      }`}
                                    >
                                      格幅 {m.rulerAmplitudePct.toFixed(1)}%
                                    </span>
                                  )}
                                  {m.rulerReady && (
                                    <span
                                      className={`sec-tag ${
                                        m.effectiveKStatus === 'CROSS' ||
                                        m.effectiveKStatus === 'TOUCH'
                                          ? 'sec-tag-accent'
                                          : m.effectiveKStatus === 'NEAR'
                                            ? 'sec-tag-muted'
                                            : 'sec-tag-warn'
                                      }`}
                                    >
                                      {m.effectiveKStatus === 'CROSS'
                                        ? '跨线有效K'
                                        : m.effectiveKStatus === 'TOUCH'
                                          ? '触线有效K'
                                          : m.effectiveKStatus === 'NEAR'
                                            ? '贴线观察'
                                            : '悬浮区'}
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td>
                                {m.rulerReady ? (
                                  <>
                                    <span
                                      className={`sec-tag ${
                                        m.above50TwoDays
                                          ? 'sec-tag-teal'
                                          : m.above50
                                            ? 'sec-tag-accent'
                                            : 'sec-tag-muted'
                                      }`}
                                    >
                                      {m.above50TwoDays
                                        ? '连续2日站稳50%'
                                        : m.above50
                                          ? '收盘在50%上'
                                          : '在50%下方'}
                                    </span>
                                    <small>
                                      距50% {fmtPct(m.distToMidPct, 1)} · 距底{' '}
                                      <b>{fmtPct(m.distToBottomPct, 1)}</b>
                                      {m.lowDistToBottomPct !== null
                                        ? `（低${fmtPct(m.lowDistToBottomPct, 1)}）`
                                        : ''}
                                    </small>
                                  </>
                                ) : (
                                  <small>标尺待确认</small>
                                )}
                              </td>
                              <td>
                                <small className="sec-confirm-text">
                                  {m.openConfirmLabel}
                                </small>
                                <div className="sec-row-tags">
                                  {m.closeAboveRefConfirmed && (
                                    <span className="sec-tag sec-tag-teal">
                                      开收站稳确认
                                    </span>
                                  )}
                                  {m.boll3xBreakout && (
                                    <span className="sec-tag sec-tag-surge3">
                                      BOLL+3×
                                    </span>
                                  )}
                                  {m.pullbackMatched && (
                                    <span className="sec-tag sec-tag-teal">
                                      放量缩回踩
                                    </span>
                                  )}
                                  {m.trendlineStatus === 'BREAKOUT' && (
                                    <span className="sec-tag sec-tag-accent">
                                      破阴线趋势线
                                    </span>
                                  )}
                                  {m.trendlineStatus === 'PULLBACK_TEST' && (
                                    <span className="sec-tag sec-tag-teal">
                                      回踩趋势线
                                    </span>
                                  )}
                                  {m.concentrationStreakDays !== null &&
                                    m.concentrationStreakDays >= 10 && (
                                      <span
                                        className={`sec-tag ${
                                          m.concentration20Pass
                                            ? 'sec-tag-teal'
                                            : 'sec-tag-muted'
                                        }`}
                                      >
                                        集中连降{m.concentrationStreakDays}天
                                      </span>
                                    )}
                                  {m.trendCategory === 'SELECTED' && (
                                    <span className="sec-tag sec-tag-up">
                                      趋势量价入选
                                    </span>
                                  )}
                                  {m.trendCategory === 'WATCHING' && (
                                    <span className="sec-tag sec-tag-accent">
                                      趋势缩量观察
                                    </span>
                                  )}
                                  {m.chipScreenPass ? (
                                    <span className="sec-tag sec-tag-teal">
                                      筹码三项入选
                                    </span>
                                  ) : m.chipAboveMeanCost ? (
                                    <span className="sec-tag sec-tag-muted">
                                      均成本线上
                                    </span>
                                  ) : null}
                                  {m.recentLimitUpCount > 0 && (
                                    <span className="sec-tag sec-tag-up">
                                      近10日{m.recentLimitUpCount}板
                                    </span>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            )}
          </>
        )}

        {/* TAB 2: Scanner */}
        {activeTab === 'scanner' && data && (
          <>
            <div className="sec-guardrail" role="note">
              <strong>纪律红线（离线样本外研究参考 · turning_bench / 2022–2023 A股回测，非本页实时重算）</strong>
              ：底前 1 日左侧盲抄触发 -5% 止损率约 <b>38.7%</b>，等待{' '}
              <b>T+1 次日线上开盘确认</b> 后降至 <b>2.7%</b>；K 线落在网格中间的
              <b>悬浮区（无效 K）不加仓、不补仓</b>，优先做单格振幅 ≥10% 且活跃换手的标的。
            </div>

            <div className="sec-scanner-toolbar">
              <fieldset className="sec-threshold-group" aria-label="距底阈值">
                <span>距底阈值：</span>
                {([2, 3, 4] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    aria-pressed={bottomThreshold === t}
                    onClick={() => setBottomThreshold(t)}
                  >
                    ≤ {t}%
                  </button>
                ))}
              </fieldset>
              <label className="sec-check">
                <input
                  type="checkbox"
                  checked={requireWide10}
                  onChange={(e) => setRequireWide10(e.target.checked)}
                />
                仅看单格振幅 ≥ 10%
              </label>
              <label className="sec-check">
                <input
                  type="checkbox"
                  checked={hideFloating}
                  onChange={(e) => setHideFloating(e.target.checked)}
                />
                隐藏悬浮区无效 K
              </label>
              <label className="sec-check">
                <input
                  type="checkbox"
                  checked={hideColdTurnover}
                  onChange={(e) => setHideColdTurnover(e.target.checked)}
                />
                隐藏换手 &lt;1% 冷门股
              </label>
            </div>

            {/* Scanner Panel A: Core Pool Near Bottom */}
            <section className="sec-section" aria-label="核心观察池抄底扫描">
              <div className="sec-section-head">
                <h2>
                  1. 核心观察池 · 跌到位置（距格底 ≤ {bottomThreshold}%）抄底观察（
                  {scannerNearBottom.length} 只）
                </h2>
                <small>
                  仅扫描当日对齐标的；区分「收盘到位（≤{bottomThreshold}%）」与「下影探底（日内低点≤{bottomThreshold}%且收盘高出≤2.5%）」
                </small>
              </div>
              <div className="sec-table-wrap">
                <table className="sec-table">
                  <thead>
                    <tr>
                      <th>标的 / 所属板块</th>
                      <th>收盘 / 涨跌 / 换手</th>
                      <th>命中方式 / 距底</th>
                      <th>格底价 / 单格振幅</th>
                      <th>量比（缩/放量）</th>
                      <th>有效K与开收状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {scannerNearBottom.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="sec-empty-cell">
                          核心观察池今日暂无满足条件的抄底候选；可放宽阈值或查看下方全市场速览。
                        </td>
                      </tr>
                    ) : (
                      scannerNearBottom.map(({ member: m, sectors, hitKind }) => {
                        const vb = volBadge(m);
                        return (
                          <tr key={m.code}>
                            <th>
                              <SiteLink
                                href={`/golden/video-space?code=${m.code}`}
                                className="sec-stock-link"
                              >
                                <strong>{m.name}</strong>
                                <span>{m.code}</span>
                              </SiteLink>
                              <small>{sectors}</small>
                            </th>
                            <td>
                              <b>{fmtPrice(m.close)}</b>
                              <small className={pctClass(m.returnPct)}>
                                {fmtPct(m.returnPct)}
                                {m.turnoverPct !== null
                                  ? ` · 换手 ${m.turnoverPct.toFixed(1)}%`
                                  : ''}
                              </small>
                            </td>
                            <td>
                              <span
                                className={`sec-tag ${
                                  hitKind === 'CLOSE_NEAR'
                                    ? 'sec-tag-teal'
                                    : 'sec-tag-accent'
                                }`}
                              >
                                {hitKind === 'CLOSE_NEAR' ? '收盘到位' : '下影探底'}
                              </span>
                              <small>
                                收 {fmtPct(m.distToBottomPct, 2)} · 低{' '}
                                {fmtPct(m.lowDistToBottomPct, 2)}
                              </small>
                            </td>
                            <td>
                              <b>{fmtPrice(m.lowerPrice)}</b>
                              <small>
                                {m.floorLabel} · 格幅{' '}
                                {m.rulerAmplitudePct?.toFixed(1)}%
                              </small>
                            </td>
                            <td>
                              <b>{fmtRatio(m.volRatio1d)}</b>
                              <span className={`sec-tag ${vb.cls}`}>{vb.text}</span>
                            </td>
                            <td>
                              <span
                                className={`sec-tag ${
                                  m.effectiveKStatus === 'CROSS' ||
                                  m.effectiveKStatus === 'TOUCH'
                                    ? 'sec-tag-accent'
                                    : 'sec-tag-warn'
                                }`}
                              >
                                {m.effectiveKStatus === 'CROSS'
                                  ? '跨线有效K'
                                  : m.effectiveKStatus === 'TOUCH'
                                    ? '触线有效K'
                                    : m.effectiveKStatus === 'NEAR'
                                      ? '贴线观察'
                                      : '悬浮区'}
                              </span>
                              <small>{m.openConfirmLabel}</small>
                              {m.closeAboveRefConfirmed && (
                                <span className="sec-tag sec-tag-teal">
                                  开收站稳确认
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Scanner Panel B: Core Pool Holding Above 50% */}
            <section className="sec-section" aria-label="核心观察池站稳50%扫描">
              <div className="sec-section-head">
                <h2>
                  2. 核心观察池 · 站稳 50% 中线强势观察（{scannerAbove50.length} 只）
                </h2>
                <small>
                  优先排列同格连续 2 日站稳 50% 中线、放量突破后缩量回踩与 ≥2× 放量标的
                </small>
              </div>
              <div className="sec-table-wrap">
                <table className="sec-table">
                  <thead>
                    <tr>
                      <th>标的 / 所属板块</th>
                      <th>收盘 / 涨跌 / 换手</th>
                      <th>50% 中线与站稳状态</th>
                      <th>当前楼层 / 格幅</th>
                      <th>量比（昨 / 前5日均）</th>
                      <th>跨模块与回踩信号</th>
                    </tr>
                  </thead>
                  <tbody>
                    {scannerAbove50.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="sec-empty-cell">
                          当前过滤条件下核心池暂无站稳 50% 中线标的。
                        </td>
                      </tr>
                    ) : (
                      scannerAbove50.map(({ member: m, sectors }) => {
                        const vb = volBadge(m);
                        return (
                          <tr key={m.code}>
                            <th>
                              <SiteLink
                                href={`/golden/video-space?code=${m.code}`}
                                className="sec-stock-link"
                              >
                                <strong>{m.name}</strong>
                                <span>{m.code}</span>
                              </SiteLink>
                              <small>{sectors}</small>
                            </th>
                            <td>
                              <b>{fmtPrice(m.close)}</b>
                              <small className={pctClass(m.returnPct)}>
                                {fmtPct(m.returnPct)}
                                {m.turnoverPct !== null
                                  ? ` · 换手 ${m.turnoverPct.toFixed(1)}%`
                                  : ''}
                              </small>
                            </td>
                            <td>
                              <span
                                className={`sec-tag ${
                                  m.above50TwoDays
                                    ? 'sec-tag-teal'
                                    : 'sec-tag-accent'
                                }`}
                              >
                                {m.above50TwoDays
                                  ? '连续2日站稳50%'
                                  : '收盘站上50%'}
                              </span>
                              <small>
                                中线 {fmtPrice(m.midPrice)}（{fmtPct(m.distToMidPct, 1)}）
                              </small>
                            </td>
                            <td>
                              <span>{m.floorLabel}</span>
                              <small>
                                格幅 {m.rulerAmplitudePct?.toFixed(1)}%
                                {m.risingExtended ? ' · 上涨延展' : ''}
                              </small>
                            </td>
                            <td>
                              <b>{fmtRatio(m.volRatio1d)}</b>
                              <span className={`sec-tag ${vb.cls}`}>{vb.text}</span>
                              <small>前5日均 {fmtRatio(m.volRatioMa5)}</small>
                            </td>
                            <td>
                              <small className="sec-confirm-text">
                                {m.openConfirmLabel}
                              </small>
                              <div className="sec-row-tags">
                                {m.closeAboveRefConfirmed && (
                                  <span className="sec-tag sec-tag-teal">
                                    开收站稳确认
                                  </span>
                                )}
                                {m.pullbackMatched && (
                                  <span className="sec-tag sec-tag-teal">
                                    放量缩回踩
                                  </span>
                                )}
                                {m.boll3xBreakout && (
                                  <span className="sec-tag sec-tag-surge3">
                                    BOLL+3×
                                  </span>
                                )}
                                {m.concentration20Pass && (
                                  <span className="sec-tag sec-tag-teal">
                                    集中20d+
                                  </span>
                                )}
                                {m.chipScreenPass && (
                                  <span className="sec-tag sec-tag-teal">
                                    筹码入选
                                  </span>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Scanner Panel C: Full Market 5,585-Stock Golden Screening Overview */}
            <section className="sec-section" aria-label="全市场每日画线速览">
              <div className="sec-section-head">
                <div>
                  <h2>
                    3. 全市场每日画线速览（
                    {data.fullMarketGolden
                      ? `${data.fullMarketGolden.total.toLocaleString()} 只 · ${data.fullMarketGolden.asOf}`
                      : '暂不可读'}
                    ）
                  </h2>
                  <small>
                    搜索覆盖当前分类全部标的（共匹配 {marketQuickMatch.totalMatched} 只，展示最贴线前 80 只）
                  </small>
                </div>
                {data.fullMarketGolden && (
                  <input
                    type="search"
                    aria-label="搜索全市场画线标的"
                    placeholder="全量搜索代码或简称…"
                    value={marketSearch}
                    onChange={(e) => setMarketSearch(e.target.value)}
                  />
                )}
              </div>

              {data.goldenError && (
                <p className="sec-manager-notice">{data.goldenError}</p>
              )}

              {data.fullMarketGolden && (
                <>
                  <div className="sec-market-kpis">
                    <button
                      type="button"
                      className={`sec-kpi ${marketQuickTab === 'NEAR_L' ? 'sec-kpi-active' : ''}`}
                      onClick={() => setMarketQuickTab('NEAR_L')}
                    >
                      <span>全市场低点附近（NEAR_L）</span>
                      <b>{data.fullMarketGolden.counts.nearL.toLocaleString()}</b>
                    </button>
                    <button
                      type="button"
                      className={`sec-kpi ${marketQuickTab === 'BELOW_NEAR' ? 'sec-kpi-active' : ''}`}
                      onClick={() => setMarketQuickTab('BELOW_NEAR')}
                    >
                      <span>轻度跌破低点（0 至 -2%）</span>
                      <b>{data.fullMarketGolden.counts.belowNear.toLocaleString()}</b>
                    </button>
                    <button
                      type="button"
                      className={`sec-kpi ${marketQuickTab === 'NEAR_M' ? 'sec-kpi-active' : ''}`}
                      onClick={() => setMarketQuickTab('NEAR_M')}
                    >
                      <span>全市场中轴 50% 附近</span>
                      <b>{data.fullMarketGolden.counts.nearM.toLocaleString()}</b>
                    </button>
                    <button
                      type="button"
                      className={`sec-kpi ${marketQuickTab === 'ABOVE' ? 'sec-kpi-active' : ''}`}
                      onClick={() => setMarketQuickTab('ABOVE')}
                    >
                      <span>全市场突破高点（ABOVE）</span>
                      <b>{data.fullMarketGolden.counts.above.toLocaleString()}</b>
                    </button>
                  </div>

                  <div className="sec-table-wrap">
                    <table className="sec-table">
                      <thead>
                        <tr>
                          <th>标的（点击看视频空间）</th>
                          <th>收盘</th>
                          <th>高点 H / 中轴 M / 低点 L</th>
                          <th>距关键线距离</th>
                          <th>状态 / 盘中信号</th>
                        </tr>
                      </thead>
                      <tbody>
                        {marketQuickMatch.shown.map((row) => (
                          <tr key={row.code}>
                            <td>
                              <SiteLink
                                href={`/golden/video-space?code=${row.code}`}
                                className="sec-stock-link"
                                aria-label={`查看 ${row.name} ${row.code} 视频空间`}
                              >
                                <strong>{row.name}</strong>
                                <span>{row.code}</span>
                              </SiteLink>
                            </td>
                            <td>
                              <b>{fmtPrice(row.close)}</b>
                            </td>
                            <td>
                              <small>
                                H {fmtPrice(row.H)} · M {fmtPrice(row.M)} · L{' '}
                                {fmtPrice(row.L)}
                              </small>
                            </td>
                            <td>
                              <small>
                                距L {row.distance_percent.L ?? '—'}% · 距M{' '}
                                {row.distance_percent.M ?? '—'}% · 距H{' '}
                                {row.distance_percent.H ?? '—'}%
                              </small>
                            </td>
                            <td>
                              <div className="sec-row-tags">
                                {row.new_crossing === 'UP' && (
                                  <span className="sec-tag sec-tag-up">
                                    今日新突破
                                  </span>
                                )}
                                {row.new_crossing === 'DOWN' && (
                                  <span className="sec-tag sec-tag-down">
                                    今日新跌破
                                  </span>
                                )}
                                {row.intraday_tags.includes('LOWER_RECOVERED') && (
                                  <span className="sec-tag sec-tag-teal">
                                    探底收回
                                  </span>
                                )}
                                {row.intraday_tags.includes('UPPER_REJECTED') && (
                                  <span className="sec-tag sec-tag-warn">
                                    冲高回落
                                  </span>
                                )}
                                {row.new_crossing === 'NONE' &&
                                  !row.intraday_tags.length && (
                                    <span className="sec-tag sec-tag-muted">
                                      {row.drawing_state === 'CURRENT'
                                        ? '已生效画法'
                                        : '参考位置'}
                                    </span>
                                  )}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </section>
          </>
        )}

        {data && data.failedCodes.length > 0 && (
          <p className="sec-failed-note">
            部分标的暂未读取（{data.failedCodes.join('、')}），其余标的统计正常。
          </p>
        )}
      </main>
    </div>
  );
}
