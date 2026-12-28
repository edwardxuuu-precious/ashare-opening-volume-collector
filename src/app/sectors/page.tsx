'use client';

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { RefreshCw } from 'lucide-react';
import { SiteHeader } from '@/components/site-header';
import { SiteLink } from '@/components/site-router';
import { WorkbenchPageBar } from '@/components/workbench';
import {
  DEFAULT_SECTOR_POOLS,
  loadStoredPools,
  parseCodeInput,
  resetStoredPools,
  saveStoredPools,
  uniquePoolCodes,
  type SectorPool,
} from '@/lib/sector-pools';
import {
  isNearBottomCandidate,
  loadSectorDashboard,
  summarizeHedgeBarometer,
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
  | 'RISING_EXT'
  | 'CHIP_PASS';
type MemberSort = 'return' | 'vol1d' | 'bottom' | 'amplitude' | 'code';
type MarketQuickTab = 'NEAR_L' | 'NEAR_M' | 'ABOVE';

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
  if (m.gentleExpand) return { text: '温和放量', cls: 'sec-tag-accent' };
  if (m.isKeyVol12x) return { text: '≥1.2×放量', cls: 'sec-tag-accent' };
  if (m.isShrink12x) return { text: '≤0.83×缩量', cls: 'sec-tag-muted' };
  return { text: '常规', cls: 'sec-tag-muted' };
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
  const [marketQuickTab, setMarketQuickTab] = useState<MarketQuickTab>('NEAR_L');
  const [marketSearch, setMarketSearch] = useState('');

  // Pool manager state
  const [managerOpen, setManagerOpen] = useState(false);
  const [editPoolId, setEditPoolId] = useState<string>('nuclear');
  const [addCodesInput, setAddCodesInput] = useState('');
  const [newPoolName, setNewPoolName] = useState('');
  const [newPoolCodes, setNewPoolCodes] = useState('');
  const [managerNotice, setManagerNotice] = useState('');

  const poolSignature = useMemo(
    () => pools.map((p) => `${p.id}:${p.codes.join(',')}`).join('|'),
    [pools],
  );
  const requestKey = `${poolSignature}#${revision}`;

  useEffect(() => {
    const controller = new AbortController();
    void loadSectorDashboard({
      pools,
      signal: controller.signal,
      onProgress: (next) => {
        if (!controller.signal.aborted) setProgress(next);
      },
    })
      .then((result) => {
        if (!controller.signal.aborted) {
          setFetchState({
            key: requestKey,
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
            status: 'error',
            data: prev.data,
            error:
              err instanceof Error ? err.message : '板块数据读取失败，请重试。',
          }));
        }
      });
    return () => controller.abort();
  }, [requestKey, pools]);

  const data = fetchState.data;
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
      return summarizeSectorPool(pool, members, bottomThreshold);
    });
  }, [corePools, data, bottomThreshold]);

  const hedgeSummary = useMemo(() => {
    if (!data || !hedgePool) return null;
    const members = hedgePool.codes
      .map((c) => data.membersByCode.get(c))
      .filter((m): m is SectorMemberMetrics => Boolean(m));
    return summarizeHedgeBarometer(members, hedgePool.codes.length);
  }, [data, hedgePool]);

  const activePool =
    corePools.find((p) => p.id === selectedPoolId) ?? corePools[0] ?? null;

  const activeMembers = useMemo(() => {
    if (!data || !activePool) return [];
    const raw = activePool.codes
      .map((c) => data.membersByCode.get(c))
      .filter((m): m is SectorMemberMetrics => Boolean(m));
    const q = memberSearch.trim().toLowerCase();
    const filtered = raw.filter((m) => {
      if (q && !m.code.includes(q) && !m.name.toLowerCase().includes(q))
        return false;
      switch (memberFilter) {
        case 'WIDE_10':
          return m.rulerAmplitudePct !== null && m.rulerAmplitudePct >= 10;
        case 'EFFECTIVE_K':
          return m.rulerReady && m.isEffectiveK;
        case 'ABOVE_50':
          return m.rulerReady && m.above50;
        case 'NEAR_BOTTOM':
          return isNearBottomCandidate(m, bottomThreshold);
        case 'VOL_2X':
          return m.isVol2x;
        case 'RISING_EXT':
          return m.risingExtended;
        case 'CHIP_PASS':
          return m.chipScreenPass;
        default:
          return true;
      }
    });
    return filtered.sort((a, b) => {
      if (memberSort === 'return')
        return (b.returnPct ?? -999) - (a.returnPct ?? -999);
      if (memberSort === 'vol1d')
        return (b.volRatio1d ?? -1) - (a.volRatio1d ?? -1);
      if (memberSort === 'bottom')
        return (
          Math.abs(a.distToBottomPct ?? 999) - Math.abs(b.distToBottomPct ?? 999)
        );
      if (memberSort === 'amplitude')
        return (b.rulerAmplitudePct ?? -1) - (a.rulerAmplitudePct ?? -1);
      return a.code.localeCompare(b.code);
    });
  }, [data, activePool, memberFilter, memberSort, memberSearch, bottomThreshold]);

  // Tab 2: Core pool deduplicated members with sector names attached
  const corePoolMembersWithTags = useMemo(() => {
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
      if (member) items.push({ member, sectors: names.join(' / ') });
    }
    return items;
  }, [corePools, data]);

  const scannerNearBottom = useMemo(() => {
    return corePoolMembersWithTags
      .filter(({ member }) => {
        if (!isNearBottomCandidate(member, bottomThreshold)) return false;
        if (
          requireWide10 &&
          (member.rulerAmplitudePct === null || member.rulerAmplitudePct < 10)
        )
          return false;
        if (hideFloating && !member.isEffectiveK) return false;
        return true;
      })
      .sort(
        (a, b) =>
          Math.abs(a.member.distToBottomPct ?? 999) -
            Math.abs(b.member.distToBottomPct ?? 999) ||
          (b.member.volRatio1d ?? 0) - (a.member.volRatio1d ?? 0),
      );
  }, [corePoolMembersWithTags, bottomThreshold, requireWide10, hideFloating]);

  const scannerAbove50 = useMemo(() => {
    return corePoolMembersWithTags
      .filter(({ member }) => {
        if (!member.rulerReady || !member.above50) return false;
        if (
          requireWide10 &&
          (member.rulerAmplitudePct === null || member.rulerAmplitudePct < 10)
        )
          return false;
        if (hideFloating && !member.isEffectiveK) return false;
        return true;
      })
      .sort((a, b) => {
        if (a.member.above50TwoDays !== b.member.above50TwoDays)
          return a.member.above50TwoDays ? -1 : 1;
        if (a.member.isVol2x !== b.member.isVol2x)
          return a.member.isVol2x ? -1 : 1;
        return (b.member.returnPct ?? -999) - (a.member.returnPct ?? -999);
      });
  }, [corePoolMembersWithTags, requireWide10, hideFloating]);

  const marketQuickRows = useMemo(() => {
    const gm = data?.fullMarketGolden;
    if (!gm) return [];
    const list =
      marketQuickTab === 'NEAR_L'
        ? gm.nearBottomRows
        : marketQuickTab === 'NEAR_M'
          ? gm.nearMidRows
          : gm.breakoutRows;
    const q = marketSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (r) => r.code.includes(q) || r.name.toLowerCase().includes(q),
    );
  }, [data, marketQuickTab, marketSearch]);

  function commitPools(next: readonly SectorPool[], notice: string) {
    saveStoredPools(next);
    notifyPoolsChanged();
    setManagerNotice(notice);
  }

  function handleAddCodesToPool(e: { preventDefault(): void }) {
    e.preventDefault();
    const { accepted, invalid } = parseCodeInput(addCodesInput, data?.validCodes);
    if (!accepted.length) {
      setManagerNotice(
        invalid.length
          ? `未添加：以下输入无效或不在已发布行情库中（${invalid.join('、')}）。`
          : '请输入至少一个 6 位股票代码。',
      );
      return;
    }
    const next = pools.map((p) => {
      if (p.id !== editPoolId) return p;
      const merged = [...p.codes];
      for (const c of accepted) if (!merged.includes(c)) merged.push(c);
      return { ...p, codes: merged };
    });
    setAddCodesInput('');
    commitPools(
      next,
      `已加入 ${accepted.length} 只标的${invalid.length ? `；忽略无效代码：${invalid.join('、')}` : ''}。`,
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
    const { accepted, invalid } = parseCodeInput(newPoolCodes, data?.validCodes);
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
    setNewPoolName('');
    setNewPoolCodes('');
    setSelectedPoolId(id);
    setEditPoolId(id);
    commitPools(
      next,
      `已创建自定义板块「${created.name}」（${accepted.length} 只）${invalid.length ? `；忽略无效代码：${invalid.join('、')}` : ''}。`,
    );
  }

  function handleDeleteCustomPool(poolId: string) {
    const target = pools.find((p) => p.id === poolId);
    if (!target?.custom) return;
    const next = pools.filter((p) => p.id !== poolId);
    if (selectedPoolId === poolId) setSelectedPoolId(next[0]?.id ?? 'nuclear');
    if (editPoolId === poolId) setEditPoolId(next[0]?.id ?? 'nuclear');
    commitPools(next, `已删除自定义板块「${target.name}」。`);
  }

  function handleResetPools() {
    resetStoredPools();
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
        modeLabel={`复用每日不复权日线 · ${totalUniqueCount} 只核心标的 · 非实时`}
      >
        <SiteLink href="/golden/video-space">视频空间观察</SiteLink>
        <SiteLink href="/golden/daily">每日画线</SiteLink>
        <SiteLink href="/chips">每日筹码</SiteLink>
      </WorkbenchPageBar>

      <main className="sec-main">
        {loading && (
          <output className="sec-progress-bar">
            <span>
              正在并行载入并计算多楼层空间与量价指标…{' '}
              {progress.total > 0
                ? `${progress.done} / ${progress.total} 只`
                : '读取目录与筛选清单'}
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

        {/* Top Always-Visible Strip: 避险反指风向标 */}
        {hedgeSummary && (
          <section
            className={`sec-hedge sec-hedge-${hedgeSummary.status.toLowerCase()}`}
            aria-label="避险反指风向标"
          >
            <div className="sec-hedge-head">
              <div className="sec-hedge-title">
                <strong>避险反指风向标</strong>
                <span className={`sec-hedge-pill sec-hedge-pill-${hedgeSummary.status.toLowerCase()}`}>
                  {hedgeSummary.label}
                </span>
                <small>
                  红盘 {hedgeSummary.redCount}/{hedgeSummary.loaded} · 绿盘{' '}
                  {hedgeSummary.greenCount}/{hedgeSummary.loaded} · 均涨跌{' '}
                  <b className={pctClass(hedgeSummary.avgReturnPct)}>
                    {fmtPct(hedgeSummary.avgReturnPct)}
                  </b>
                  {hedgeSummary.vol2xCount > 0 &&
                    ` · ≥2×异动 ${hedgeSummary.vol2xCount} 只`}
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
                  className="sec-hedge-chip"
                >
                  <span className="sec-hedge-name">{m.name}</span>
                  <span className={`sec-hedge-pct ${pctClass(m.returnPct)}`}>
                    {fmtPct(m.returnPct)}
                  </span>
                  {m.isVol2x && <i className="sec-dot-vol">量</i>}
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
            {managerOpen ? '收起观察池管理' : '管理自选板块池'}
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
            {managerNotice && (
              <output className="sec-manager-notice">{managerNotice}</output>
            )}
            <p className="sec-manager-foot">
              提示：主线题材是动态轮动的（通常维持 2–4 条活跃主线、约 80–200 只核心股）。所有修改保存在本机浏览器中，仅校验通过的已发布代码才会请求数据。
            </p>
          </section>
        )}

        {/* TAB 1: Overview */}
        {activeTab === 'overview' && data && (
          <>
            <section className="sec-section" aria-label="核心板块广度对比">
              <div className="sec-section-head">
                <h2>核心主线板块广度对比</h2>
                <small>
                  点击任意板块行切换下方明细 · 距底阈值当前按 ≤{bottomThreshold}% 统计
                </small>
              </div>
              <div className="sec-table-wrap">
                <table className="sec-table sec-summary-table">
                  <thead>
                    <tr>
                      <th>板块 / 状态</th>
                      <th>均涨跌 / 涨跌家</th>
                      <th>站上 MA5</th>
                      <th>站上 MA10</th>
                      <th>双均线下</th>
                      <th>站稳 50% 中线</th>
                      <th>距底 ≤{bottomThreshold}%</th>
                      <th>异动量 ≥2× / ≥3×</th>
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
                            {s.loaded}/{s.total}只 · 有效K {s.effectiveKCount}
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
                            红{s.upCount} / 绿{s.downCount}
                          </small>
                        </td>
                        <td>
                          <b>{s.aboveMa5Pct.toFixed(0)}%</b>
                          <small>
                            {s.aboveMa5Count}/{s.loaded}
                          </small>
                        </td>
                        <td>
                          <b>{s.aboveMa10Pct.toFixed(0)}%</b>
                          <small>
                            {s.aboveMa10Count}/{s.loaded}
                          </small>
                        </td>
                        <td>
                          <b className={s.belowBothMaPct >= 50 ? 'sec-num-down' : ''}>
                            {s.belowBothMaPct.toFixed(0)}%
                          </b>
                          <small>{s.belowBothMaCount}只</small>
                        </td>
                        <td>
                          <b>{s.above50Pct.toFixed(0)}%</b>
                          <small>
                            {s.above50Count}/{s.rulerReadyCount}（连2日{' '}
                            {s.above50TwoDaysCount}）
                          </small>
                        </td>
                        <td>
                          <b>{s.nearBottomCount}只</b>
                          <small>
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
                            {s.vol2xCount} / {s.vol3xCount}
                          </b>
                          <small>温和放量 {s.gentleExpandCount}只</small>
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
                      {activePool.name} · 成分股空间与量价明细（{activeMembers.length} /{' '}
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
                      <option value="bottom">按距底由近到远</option>
                      <option value="amplitude">按单格振幅</option>
                      <option value="code">按代码</option>
                    </select>
                  </div>
                </div>

                <fieldset className="sec-filter-pills" aria-label="成分股快捷过滤">
                  {(
                    [
                      ['ALL', '全部'],
                      ['WIDE_10', '单格≥10%'],
                      ['EFFECTIVE_K', '仅有效K'],
                      ['ABOVE_50', '站稳50%'],
                      ['NEAR_BOTTOM', `距底≤${bottomThreshold}%`],
                      ['VOL_2X', '≥2×异动量'],
                      ['RISING_EXT', '上涨延展态'],
                      ['CHIP_PASS', '筹码三项入选'],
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
                        <th>收盘 / 涨跌</th>
                        <th>MA5 / MA10</th>
                        <th>量比（昨 / 5日均）</th>
                        <th>当前楼层 / 单格振幅</th>
                        <th>50% 中线与距底位置</th>
                        <th>开收确认 / 筹码</th>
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
                            <tr key={m.code}>
                              <th>
                                <SiteLink
                                  href={`/golden/video-space?code=${m.code}`}
                                  className="sec-stock-link"
                                >
                                  <strong>{m.name}</strong>
                                  <span>{m.code}</span>
                                </SiteLink>
                                <div className="sec-row-tags">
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
                                  日 {fmtPct(m.returnPct)} · 20日{' '}
                                  {fmtPct(m.ret20dPct, 1)}
                                </small>
                              </td>
                              <td>
                                <span
                                  className={`sec-tag ${m.aboveMa5 ? 'sec-tag-up' : 'sec-tag-muted'}`}
                                >
                                  MA5 {m.aboveMa5 ? '线上' : '线下'}
                                </span>{' '}
                                <span
                                  className={`sec-tag ${m.aboveMa10 ? 'sec-tag-up' : 'sec-tag-muted'}`}
                                >
                                  MA10 {m.aboveMa10 ? '线上' : '线下'}
                                </span>
                                <small>
                                  {fmtPrice(m.ma5)} / {fmtPrice(m.ma10)}
                                </small>
                              </td>
                              <td>
                                <b>{fmtRatio(m.volRatio1d)}</b>
                                <span className={`sec-tag ${vb.cls}`}>{vb.text}</span>
                                <small>
                                  5日均 {fmtRatio(m.volRatioMa5)} · 5/5日{' '}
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
                                        m.isEffectiveK
                                          ? 'sec-tag-accent'
                                          : 'sec-tag-warn'
                                      }`}
                                    >
                                      {m.isEffectiveK ? '有效K' : '悬浮区'}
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
                                  {m.chipScreenPass && (
                                    <span className="sec-tag sec-tag-teal">
                                      筹码入选
                                    </span>
                                  )}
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
              <strong>纪律红线（基于 11,187 组样本外检验）</strong>：底前 1 日提前盲抄触发
              -5% 止损率高达 <b>38.7%</b>，等待 <b>T+1 次日线上开盘确认</b> 后洗出率骤降至{' '}
              <b>2.7%</b>；K 线落在网格中间的<b>悬浮区（无效 K）不加仓、不补仓</b>，优先做单格振幅 ≥10% 的标的。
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
                仅看单格振幅 ≥ 10%（过滤窄幅小格）
              </label>
              <label className="sec-check">
                <input
                  type="checkbox"
                  checked={hideFloating}
                  onChange={(e) => setHideFloating(e.target.checked)}
                />
                隐藏悬浮区无效 K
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
                  含收盘距底或当日最低价触底试探，按距底由近到远排列 · 点击标的直接打开空间图
                </small>
              </div>
              <div className="sec-table-wrap">
                <table className="sec-table">
                  <thead>
                    <tr>
                      <th>标的 / 所属板块</th>
                      <th>收盘 / 当日涨跌</th>
                      <th>距底（收 / 低）</th>
                      <th>格底价 / 单格振幅</th>
                      <th>量比（缩/放量）</th>
                      <th>有效K与开收状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {scannerNearBottom.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="sec-empty-cell">
                          核心观察池今日暂无满足「距底 ≤ {bottomThreshold}%
                          {requireWide10 ? ' 且单格≥10%' : ''}」的标的；可放宽阈值或查看下方全市场
                          5,585 股速览。
                        </td>
                      </tr>
                    ) : (
                      scannerNearBottom.map(({ member: m, sectors }) => {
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
                              </small>
                            </td>
                            <td>
                              <b>{fmtPct(m.distToBottomPct, 2)}</b>
                              <small>
                                最低触底 {fmtPct(m.lowDistToBottomPct, 2)}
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
                                  m.isEffectiveK
                                    ? 'sec-tag-accent'
                                    : 'sec-tag-warn'
                                }`}
                              >
                                {m.isEffectiveK ? '有效K' : '悬浮区'}
                              </span>
                              <small>{m.openConfirmLabel}</small>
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
                  优先排列连续 2 日站稳当前格 50% 中线与 ≥2× 放量标的 · 可识别向上盖楼领涨股
                </small>
              </div>
              <div className="sec-table-wrap">
                <table className="sec-table">
                  <thead>
                    <tr>
                      <th>标的 / 所属板块</th>
                      <th>收盘 / 涨跌</th>
                      <th>50% 中线与站稳状态</th>
                      <th>当前楼层 / 格幅</th>
                      <th>量比（昨 / 5日均）</th>
                      <th>开收确认 / 筹码</th>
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
                                {m.above50TwoDays ? '连续2日站稳50%' : '收盘站上50%'}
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
                              <small>5日均 {fmtRatio(m.volRatioMa5)}</small>
                            </td>
                            <td>
                              <small className="sec-confirm-text">
                                {m.openConfirmLabel}
                              </small>
                              <div className="sec-row-tags">
                                {m.isEffectiveK && (
                                  <span className="sec-tag sec-tag-accent">有效K</span>
                                )}
                                {m.chipScreenPass && (
                                  <span className="sec-tag sec-tag-teal">筹码入选</span>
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
                    复用每日画线全市场筛选结果，零额外后端开销；点击标的直接切入视频空间观察验证
                  </small>
                </div>
                {data.fullMarketGolden && (
                  <input
                    type="search"
                    aria-label="搜索全市场画线标的"
                    placeholder="搜全市场代码或简称…"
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
                      <span>全市场低点附近（抄底候选）</span>
                      <b>{data.fullMarketGolden.counts.nearL.toLocaleString()}</b>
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
                      <span>全市场突破高点（强势延展）</span>
                      <b>{data.fullMarketGolden.counts.above.toLocaleString()}</b>
                    </button>
                    <div className="sec-kpi sec-kpi-static">
                      <span>有效画法 / 跌破低点</span>
                      <b>
                        {data.fullMarketGolden.counts.current.toLocaleString()} /{' '}
                        {data.fullMarketGolden.counts.below.toLocaleString()}
                      </b>
                    </div>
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
                        {marketQuickRows.map((row) => (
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
