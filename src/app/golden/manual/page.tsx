'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  ManualSpaceChart,
  type ManualDrawTool,
} from '@/components/manual-space-chart';
import { SiteHeader } from '@/components/site-header';
import { SiteLink } from '@/components/site-router';
import { WorkbenchPageBar, WorkbenchState } from '@/components/workbench';
import {
  MANUAL_BOARD_SCHEMA,
  MAX_MANUAL_LINES,
  MAX_MANUAL_STOCKS,
  buildLinesFromTwoPoints,
  extendLogStep,
  insertMidlinesBetweenSolids,
  loadManualBoard,
  loadManualCatalog,
  loadManualStockHistory,
  makeLineId,
  roundPrice,
  saveManualBoard,
  sortManualLinesDesc,
  type ManualBoardDocument,
  type ManualCatalog,
  type ManualCatalogItem,
  type ManualLine,
  type ManualLineStyle,
  type ManualStockEntry,
  type ManualStockHistory,
} from '@/lib/manual-board';
import '../../chips/chips.css';
import '../../chips/workbench.css';
import '../video-space/video-space.css';
import './manual.css';

export const dynamic = 'force-static';

const STYLE_LABELS: Record<ManualLineStyle, string> = {
  major: '实线',
  accent: '蓝重点线',
  mid: '50%橙点',
};

const TOOL_ITEMS: readonly {
  readonly id: ManualDrawTool;
  readonly label: string;
  readonly tip: string;
}[] = [
  { id: 'inspect', label: '指针 / 拖线', tip: '悬停看 K 线，上下拖动任意已画线调价' },
  { id: 'major', label: '+ 画实线', tip: '点击图表任意价位画一条大格实线' },
  { id: 'accent', label: '+ 画蓝重点线', tip: '点击图表任意价位画一条蓝色重点线' },
  { id: 'mid', label: '+ 画50%橙点', tip: '点击图表任意价位画一条 6 点橙色 50% 线' },
  { id: 'two-point', label: '两点定大格', tip: '依次点击高点与低点，自动生成上沿 + 50%橙点 + 下沿' },
];

const EMPTY_BOARD: ManualBoardDocument = {
  schema: MANUAL_BOARD_SCHEMA,
  revision: 0,
  updated_at: '',
  items: [],
};

export default function ManualSpacePage() {
  const [board, setBoard] = useState<ManualBoardDocument>(EMPTY_BOARD);
  const [boardStatus, setBoardStatus] = useState<'loading' | 'ready' | 'error'>(
    'loading',
  );
  const [boardError, setBoardError] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState('');

  const [catalog, setCatalog] = useState<ManualCatalog | null>(null);
  const [addQuery, setAddQuery] = useState('');
  const [addError, setAddError] = useState('');

  const [selectedCode, setSelectedCode] = useState('');
  const [selectedDate, setSelectedDate] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [showVolume, setShowVolume] = useState(false);
  const [presentationMode, setPresentationMode] = useState(false);

  const [drawTool, setDrawTool] = useState<ManualDrawTool>('major');
  const [snapToCandle, setSnapToCandle] = useState(true);
  const [pendingPoint, setPendingPoint] = useState<number | null>(null);

  const [manualPriceInput, setManualPriceInput] = useState('');
  const [manualStyleInput, setManualStyleInput] =
    useState<ManualLineStyle>('major');
  const [manualLabelInput, setManualLabelInput] = useState('');

  const [histories, setHistories] = useState<
    Record<
      string,
      | { kind: 'ready'; data: ManualStockHistory }
      | { kind: 'error'; message: string }
    >
  >({});

  const [reloadTick, setReloadTick] = useState(0);
  const autosaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Load cloud board + A-share catalog on mount/refresh
  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      loadManualBoard(controller.signal),
      loadManualCatalog(controller.signal),
    ])
      .then(([loadedBoard, loadedCatalog]) => {
        if (controller.signal.aborted) return;
        setBoard(loadedBoard);
        setCatalog(loadedCatalog);
        setBoardStatus('ready');
        setBoardError('');
        setDirty(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setBoardError(
          err instanceof Error ? err.message : '云端画线数据读取失败。',
        );
        setBoardStatus('error');
      });
    return () => controller.abort();
  }, [reloadTick]);

  const activeCode = useMemo(
    () =>
      board.items.some((i) => i.code === selectedCode)
        ? selectedCode
        : (board.items[0]?.code ?? ''),
    [board.items, selectedCode],
  );

  const activeEntry: ManualStockEntry | null = useMemo(
    () => board.items.find((i) => i.code === activeCode) ?? null,
    [board.items, activeCode],
  );

  const historyKey =
    catalog && activeEntry ? `${catalog.datasetId}:${activeEntry.code}` : '';
  const historyRecord = historyKey ? histories[historyKey] : undefined;
  const activeHistory =
    historyRecord?.kind === 'ready' ? historyRecord.data : null;

  useEffect(() => {
    if (!catalog || !activeEntry || historyRecord) return;
    const controller = new AbortController();
    const key = `${catalog.datasetId}:${activeEntry.code}`;
    void loadManualStockHistory(
      catalog.datasetId,
      activeEntry.code,
      activeEntry.name,
      controller.signal,
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        setHistories((prev) => ({ ...prev, [key]: { kind: 'ready', data } }));
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setHistories((prev) => ({
          ...prev,
          [key]: {
            kind: 'error',
            message: err instanceof Error ? err.message : '行情加载失败。',
          },
        }));
      });
    return () => controller.abort();
  }, [catalog, activeEntry, historyRecord]);

  const replayDates = activeHistory?.history ?? [];
  const effectiveDate = useMemo(() => {
    const dates = activeHistory?.history ?? [];
    if (!dates.length) return '';
    if (selectedDate && dates.some((b) => b.date === selectedDate))
      return selectedDate;
    return dates[dates.length - 1].date;
  }, [activeHistory, selectedDate]);

  const replayIndex = replayDates.findIndex((b) => b.date === effectiveDate);
  const prevReplayDate =
    replayIndex > 0 ? replayDates[replayIndex - 1].date : null;
  const nextReplayDate =
    replayIndex >= 0 && replayIndex < replayDates.length - 1
      ? replayDates[replayIndex + 1].date
      : null;

  useEffect(() => {
    if (typeof window === 'undefined' || (!prevReplayDate && !nextReplayDate))
      return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
        return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      )
        return;
      if (event.key === 'ArrowLeft' && prevReplayDate) {
        event.preventDefault();
        setSelectedDate(prevReplayDate);
      } else if (event.key === 'ArrowRight' && nextReplayDate) {
        event.preventDefault();
        setSelectedDate(nextReplayDate);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [prevReplayDate, nextReplayDate]);

  const searchMatches: ManualCatalogItem[] = useMemo(() => {
    const q = addQuery.trim().toLowerCase();
    if (!q || !catalog) return [];
    const hits: ManualCatalogItem[] = [];
    for (const item of catalog.items) {
      if (
        item.code.includes(q) ||
        item.name.toLowerCase().includes(q)
      ) {
        hits.push(item);
        if (hits.length >= 8) break;
      }
    }
    return hits;
  }, [addQuery, catalog]);

  function mutateBoard(updater: (prev: ManualBoardDocument) => ManualBoardDocument) {
    setBoard((prev) => updater(prev));
    setDirty(true);
    setSaveMessage('');
  }

  function updateActiveEntry(
    updater: (entry: ManualStockEntry) => ManualStockEntry,
  ) {
    if (!activeEntry) return;
    const targetCode = activeEntry.code;
    mutateBoard((prev) => ({
      ...prev,
      items: prev.items.map((item) =>
        item.code === targetCode ? updater(item) : item,
      ),
    }));
  }

  function handleSaveCloud(docToSave = board) {
    if (saving) return;
    setSaving(true);
    setSaveMessage('');
    void saveManualBoard(docToSave)
      .then((savedDoc) => {
        setBoard(savedDoc);
        setDirty(false);
        setSaving(false);
        setSaveMessage(`已保存云端（版本 #${savedDoc.revision}）`);
      })
      .catch((err: unknown) => {
        setSaving(false);
        setSaveMessage(
          err instanceof Error ? err.message : '保存失败，请点击重试。',
        );
      });
  }

  // Gentle 1.5s debounced autosave whenever user edits lines/stocks/notes
  useEffect(() => {
    if (!dirty || saving || boardStatus !== 'ready') return;
    if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
    autosaveTimer.current = setTimeout(() => {
      void saveManualBoard(board)
        .then((savedDoc) => {
          setBoard(savedDoc);
          setDirty(false);
          setSaveMessage(`已自动保存（#${savedDoc.revision}）`);
        })
        .catch((err: unknown) => {
          setSaveMessage(
            err instanceof Error ? err.message : '自动保存失败，请手动点保存。',
          );
        });
    }, 1400);
    return () => {
      if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
    };
  }, [dirty, saving, boardStatus, board]);

  function addStock(item: ManualCatalogItem) {
    setAddError('');
    const existing = board.items.find((x) => x.code === item.code);
    if (existing) {
      setSelectedCode(existing.code);
      setSelectedDate('');
      setPendingPoint(null);
      setAddQuery('');
      return;
    }
    if (board.items.length >= MAX_MANUAL_STOCKS) {
      setAddError(`最多支持添加 ${MAX_MANUAL_STOCKS} 只自选画线股票。`);
      return;
    }
    const entry: ManualStockEntry = {
      code: item.code,
      name: item.name,
      note: '',
      lines: [],
      updated_at: new Date().toISOString(),
      updated_by: '',
    };
    mutateBoard((prev) => ({
      ...prev,
      items: [entry, ...prev.items],
    }));
    setSelectedCode(item.code);
    setSelectedDate('');
    setPendingPoint(null);
    setAddQuery('');
  }

  function submitAddStock(event: { preventDefault(): void }) {
    event.preventDefault();
    const q = addQuery.trim().toLowerCase();
    if (!q || !catalog) return;
    const exact = catalog.items.find(
      (i) => i.code === q || i.name.toLowerCase() === q,
    );
    if (exact) {
      addStock(exact);
      return;
    }
    if (searchMatches.length > 0) {
      addStock(searchMatches[0]);
      return;
    }
    setAddError('未找到匹配的沪深京 A 股代码或简称。');
  }

  function removeStock(codeToRemove: string) {
    mutateBoard((prev) => ({
      ...prev,
      items: prev.items.filter((i) => i.code !== codeToRemove),
    }));
    if (selectedCode === codeToRemove) {
      setSelectedCode('');
      setSelectedDate('');
      setPendingPoint(null);
    }
  }

  function moveStockTop(codeToMove: string) {
    mutateBoard((prev) => {
      const target = prev.items.find((i) => i.code === codeToMove);
      if (!target) return prev;
      return {
        ...prev,
        items: [target, ...prev.items.filter((i) => i.code !== codeToMove)],
      };
    });
  }

  function handleAddLine(
    price: number,
    style: ManualLineStyle,
    label?: string,
  ) {
    if (!activeEntry || !(price > 0)) return;
    if (activeEntry.lines.length >= MAX_MANUAL_LINES) {
      setSaveMessage(`单只股票最多保留 ${MAX_MANUAL_LINES} 条手工线。`);
      return;
    }
    const line: ManualLine = {
      id: makeLineId(),
      price: roundPrice(price),
      style,
      ...(label?.trim() ? { label: label.trim().slice(0, 24) } : {}),
    };
    updateActiveEntry((entry) => ({
      ...entry,
      lines: sortManualLinesDesc([...entry.lines, line]),
    }));
  }

  function handlePickTwoPoint(price: number) {
    if (pendingPoint === null) {
      setPendingPoint(roundPrice(price));
      return;
    }
    if (Math.abs(price / pendingPoint - 1) < 0.005) {
      setPendingPoint(null);
      return;
    }
    const generated = buildLinesFromTwoPoints(pendingPoint, price);
    setPendingPoint(null);
    if (!generated.length) return;
    updateActiveEntry((entry) => ({
      ...entry,
      lines: sortManualLinesDesc(generated),
    }));
    setDrawTool('inspect');
  }

  function handleUpdateLinePrice(id: string, nextPrice: number) {
    if (!(nextPrice > 0)) return;
    updateActiveEntry((entry) => ({
      ...entry,
      lines: sortManualLinesDesc(
        entry.lines.map((l) =>
          l.id === id ? { ...l, price: roundPrice(nextPrice) } : l,
        ),
      ),
    }));
  }

  function handleCycleLineStyle(id: string) {
    const order: ManualLineStyle[] = ['major', 'accent', 'mid'];
    updateActiveEntry((entry) => ({
      ...entry,
      lines: entry.lines.map((l) => {
        if (l.id !== id) return l;
        const nextStyle = order[(order.indexOf(l.style) + 1) % order.length];
        return {
          ...l,
          style: nextStyle,
          label: nextStyle === 'mid' ? '50%' : l.label === '50%' ? undefined : l.label,
        };
      }),
    }));
  }

  function handleRemoveLine(id: string) {
    updateActiveEntry((entry) => ({
      ...entry,
      lines: entry.lines.filter((l) => l.id !== id),
    }));
  }

  function submitManualLineForm(event: { preventDefault(): void }) {
    event.preventDefault();
    const num = Number(manualPriceInput.trim());
    if (!(Number.isFinite(num) && num > 0 && num < 1e8)) return;
    handleAddLine(num, manualStyleInput, manualLabelInput);
    setManualPriceInput('');
    setManualLabelInput('');
  }

  const solidLineCount =
    activeEntry?.lines.filter((l) => l.style !== 'mid').length ?? 0;

  return (
    <div
      className={`chip-site video-space ms-site${presentationMode ? ' ms-presentation' : ''}`}
    >
      <SiteHeader active="manual">
        <button
          type="button"
          className="stock-header-refresh"
          aria-label="刷新手工画线"
          onClick={() => {
            setBoardStatus('loading');
            setReloadTick((n) => n + 1);
          }}
        >
          <RefreshCw size={14} />
          <span>刷新</span>
        </button>
      </SiteHeader>
      <WorkbenchPageBar
        title="手工画线工作台"
        date={catalog?.asOf}
        dateLabel="行情日"
        modeLabel={
          presentationMode
            ? '纯净演示视图 · 仅显示手工画线'
            : `云端同步池 ${board.items.length} 只 · 独立手工画线（零自动算法）`
        }
      >
        <button
          type="button"
          className={`ms-mode-pill${presentationMode ? ' ms-mode-pill-active' : ''}`}
          aria-pressed={presentationMode}
          onClick={() => {
            setPresentationMode((v) => !v);
            setPendingPoint(null);
          }}
        >
          {presentationMode ? '退出纯净演示' : '纯净演示视图'}
        </button>
        {!presentationMode && (
          <button
            type="button"
            className={`ms-save-pill${dirty ? ' ms-save-pill-dirty' : ''}`}
            disabled={saving || boardStatus !== 'ready'}
            onClick={() => handleSaveCloud()}
          >
            {saving
              ? '保存中…'
              : dirty
                ? '保存云端 ●'
                : `已同步 #${board.revision}`}
          </button>
        )}
        <SiteLink href="/golden/video-space">空间看图</SiteLink>
        <SiteLink href="/golden/space-scan">大格扫描</SiteLink>
      </WorkbenchPageBar>

      <div className="vs-layout ms-layout">
        <aside className="vs-sidebar ms-sidebar" aria-label="自选画线股票池">
          {!presentationMode && (
            <div className="vs-sidebar-group">
              <h2>添加股票到画线池</h2>
              <form className="vs-search-form" onSubmit={submitAddStock}>
                <input
                  type="search"
                  aria-label="搜索并添加 A 股"
                  placeholder="代码或简称，如 300502"
                  value={addQuery}
                  onChange={(e) => {
                    setAddQuery(e.target.value);
                    if (addError) setAddError('');
                  }}
                />
                <button type="submit" disabled={!catalog}>
                  添加
                </button>
              </form>
              {addError && (
                <p className="vs-search-error" role="alert">
                  {addError}
                </p>
              )}
              {searchMatches.length > 0 && (
                <ul className="vs-search-hits" aria-label="匹配股票">
                  {searchMatches.map((item) => (
                    <li key={item.code}>
                      <button
                        type="button"
                        onClick={() => addStock(item)}
                      >
                        <strong>{item.name}</strong>
                        <span>+ {item.code}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="vs-sidebar-group">
            <h2>已添加股票（{board.items.length}）</h2>
            {boardStatus === 'loading' && (
              <p>正在读取云端自选画线列表…</p>
            )}
            {boardStatus === 'ready' && board.items.length === 0 && (
              <p>
                暂无股票。在上方输入代码或简称（如 <code>300502</code>、
                <code>002199</code>）即可添加并开始自己画线。
              </p>
            )}
            <nav aria-label="手工画线标的列表" className="ms-stock-nav">
              {board.items.map((item, idx) => (
                <div
                  key={item.code}
                  className={`ms-stock-item${item.code === activeCode ? ' ms-stock-item-active' : ''}`}
                >
                  <button
                    type="button"
                    className="ms-stock-select"
                    aria-pressed={item.code === activeCode}
                    onClick={() => {
                      setSelectedCode(item.code);
                      setSelectedDate('');
                      setPendingPoint(null);
                    }}
                  >
                    <span className="ms-stock-main">
                      <strong>{item.name}</strong>
                      <small>{item.code}</small>
                    </span>
                    <span className="ms-line-badge">
                      {item.lines.length}线
                    </span>
                  </button>
                  {!presentationMode && (
                    <span className="ms-item-ops">
                      {idx > 0 && (
                        <button
                          type="button"
                          title="置顶"
                          aria-label={`置顶 ${item.name}`}
                          onClick={() => moveStockTop(item.code)}
                        >
                          ↑
                        </button>
                      )}
                      <button
                        type="button"
                        title="移出列表"
                        aria-label={`移除 ${item.name}`}
                        onClick={() => removeStock(item.code)}
                      >
                        ×
                      </button>
                    </span>
                  )}
                </div>
              ))}
            </nav>
          </div>
          {!presentationMode && (
            <p className="ms-sidebar-note">
              本页完全独立于自动选尺算法，仅保存你亲手画出的静态价格线；点右上角「纯净演示视图」可隐藏全部编辑按钮用于展示或录屏。
            </p>
          )}
        </aside>

        <main className="vs-main ms-main">
          {boardStatus === 'error' && (
            <WorkbenchState
              state={{
                kind: 'error',
                message: boardError || '无法读取手工画线数据。',
                onRetry: () => {
                  setBoardStatus('loading');
                  setReloadTick((n) => n + 1);
                },
              }}
            />
          )}

          {boardStatus === 'ready' && !activeEntry && (
            <WorkbenchState
              state={{
                kind: 'empty',
                title: '先在左侧添加一只股票开始手工画线',
                message:
                  '支持全部沪深京 A 股不复权日线：可直接点图画实线/重点蓝线/50%橙点，拖线调价，或用「两点定大格」快速生成后自由微调；所有画线自动云端同步。',
              }}
            />
          )}

          {activeEntry && (
            <>
              <div className="vs-heading">
                <div className="vs-heading-title">
                  <h2>
                    {activeEntry.name} <small>{activeEntry.code}</small>
                  </h2>
                  <span className="vs-heading-meta">
                    手工画线 · {activeEntry.lines.length} 条线 · 不复权 · LOG
                  </span>
                  {saveMessage && !presentationMode && (
                    <span className="ms-save-toast">{saveMessage}</span>
                  )}
                </div>
                <div className="vs-heading-actions">
                  {replayDates.length > 0 && (
                    <select
                      className="vs-date-select"
                      aria-label="查看交易日"
                      value={effectiveDate}
                      onChange={(e) => setSelectedDate(e.target.value)}
                    >
                      {replayDates
                        .slice()
                        .reverse()
                        .map((b) => (
                          <option key={b.date} value={b.date}>
                            {b.date}
                          </option>
                        ))}
                    </select>
                  )}
                  <button
                    type="button"
                    className="vs-compact-btn"
                    aria-pressed={showVolume}
                    onClick={() => setShowVolume((v) => !v)}
                  >
                    {showVolume ? '隐藏成交量' : '成交量'}
                  </button>
                  <button
                    type="button"
                    className="vs-compact-btn"
                    aria-pressed={expanded}
                    onClick={() => setExpanded((v) => !v)}
                  >
                    {expanded ? '40根视角' : '展开120根'}
                  </button>
                </div>
              </div>

              {!presentationMode && (
                <div className="ms-toolbar" aria-label="手工画线工具栏">
                  <div className="ms-tool-group" aria-label="画笔模式">
                    {TOOL_ITEMS.map((tool) => (
                      <button
                        key={tool.id}
                        type="button"
                        className={`ms-tool-btn${drawTool === tool.id ? ' ms-tool-btn-active' : ''}`}
                        title={tool.tip}
                        aria-pressed={drawTool === tool.id}
                        onClick={() => {
                          setDrawTool(tool.id);
                          setPendingPoint(null);
                        }}
                      >
                        {tool.label}
                      </button>
                    ))}
                  </div>
                  <div className="ms-tool-helpers">
                    <label className="ms-snap-check">
                      <input
                        type="checkbox"
                        checked={snapToCandle}
                        onChange={(e) => setSnapToCandle(e.target.checked)}
                      />
                      磁吸K线高低点
                    </label>
                    <button
                      type="button"
                      className="ms-helper-btn"
                      disabled={solidLineCount < 2}
                      title="在每对相邻实线之间自动补上 6 橙点 50% 中轴"
                      onClick={() =>
                        updateActiveEntry((entry) => ({
                          ...entry,
                          lines: insertMidlinesBetweenSolids(entry.lines),
                        }))
                      }
                    >
                      补50%橙点
                    </button>
                    <button
                      type="button"
                      className="ms-helper-btn"
                      disabled={solidLineCount < 2}
                      title="按最下方两条实线的等比高度，向下延展一格"
                      onClick={() =>
                        updateActiveEntry((entry) => ({
                          ...entry,
                          lines: extendLogStep(entry.lines, 'down'),
                        }))
                      }
                    >
                      ↓向下延展1格
                    </button>
                    <button
                      type="button"
                      className="ms-helper-btn"
                      disabled={solidLineCount < 2}
                      title="按最上方两条实线的等比高度，向上延展一格"
                      onClick={() =>
                        updateActiveEntry((entry) => ({
                          ...entry,
                          lines: extendLogStep(entry.lines, 'up'),
                        }))
                      }
                    >
                      ↑向上延展1格
                    </button>
                    {activeEntry.lines.length > 0 && (
                      <button
                        type="button"
                        className="ms-helper-btn ms-helper-danger"
                        onClick={() => {
                          setPendingPoint(null);
                          updateActiveEntry((entry) => ({
                            ...entry,
                            lines: [],
                          }));
                        }}
                      >
                        清空画线
                      </button>
                    )}
                  </div>
                </div>
              )}

              {pendingPoint !== null && !presentationMode && (
                <div className="ms-two-point-banner">
                  两点定大格：已选第一点 <strong>{pendingPoint}</strong>
                  ，请继续点击图上第二个点（如波段低点或高点），即可生成上沿 + 50%橙点 + 下沿。
                  <button
                    type="button"
                    onClick={() => setPendingPoint(null)}
                  >
                    取消
                  </button>
                </div>
              )}

              <div className="vs-replay-controls" aria-label="逐日回放控制">
                <button
                  type="button"
                  className="vs-step-btn"
                  disabled={!prevReplayDate}
                  onClick={() =>
                    prevReplayDate && setSelectedDate(prevReplayDate)
                  }
                >
                  ← 上一个交易日
                </button>
                <div className="vs-replay-meta">
                  <strong>{effectiveDate || '加载行情中…'}</strong>
                  {replayIndex >= 0 && (
                    <span>
                      第 {replayIndex + 1}/{replayDates.length} 日 · 键盘 ← / →
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="vs-step-btn"
                  disabled={!nextReplayDate}
                  onClick={() =>
                    nextReplayDate && setSelectedDate(nextReplayDate)
                  }
                >
                  下一个交易日 →
                </button>
              </div>

              {!historyRecord && (
                <WorkbenchState
                  state={{
                    kind: 'loading',
                    label: `正在加载 ${activeEntry.name} 日线行情…`,
                  }}
                />
              )}

              {historyRecord?.kind === 'error' && (
                <WorkbenchState
                  state={{
                    kind: 'error',
                    message: historyRecord.message,
                    onRetry: () => {
                      if (!historyKey) return;
                      setHistories((prev) => {
                        const next = { ...prev };
                        delete next[historyKey];
                        return next;
                      });
                    },
                  }}
                />
              )}

              {activeHistory && effectiveDate && (
                <ManualSpaceChart
                  code={activeEntry.code}
                  name={activeEntry.name}
                  history={activeHistory.history}
                  asOfDate={effectiveDate}
                  lines={activeEntry.lines}
                  expanded={expanded}
                  showVolume={showVolume}
                  readOnly={presentationMode}
                  drawTool={drawTool}
                  snapToCandle={snapToCandle}
                  pendingPoint={pendingPoint}
                  onAddLine={(price, style) => handleAddLine(price, style)}
                  onUpdateLinePrice={handleUpdateLinePrice}
                  onPickTwoPoint={handlePickTwoPoint}
                  onSelectDate={setSelectedDate}
                />
              )}

              {presentationMode ? (
                activeEntry.note.trim() && (
                  <div className="ms-note-display">
                    <strong>观察记录：</strong>
                    {activeEntry.note}
                  </div>
                )
              ) : (
                <section className="ms-editor-panel" aria-label="画线精确编辑与备注">
                  <form className="ms-add-line-form" onSubmit={submitManualLineForm}>
                    <input
                      type="number"
                      step="0.0001"
                      min="0.0001"
                      aria-label="输入精确价位"
                      placeholder="输入精确价位，如 11.01"
                      value={manualPriceInput}
                      onChange={(e) => setManualPriceInput(e.target.value)}
                    />
                    <select
                      aria-label="选择线型"
                      value={manualStyleInput}
                      onChange={(e) =>
                        setManualStyleInput(e.target.value as ManualLineStyle)
                      }
                    >
                      <option value="major">大格实线</option>
                      <option value="accent">蓝色重点线</option>
                      <option value="mid">50% 橙色6点</option>
                    </select>
                    <input
                      type="text"
                      maxLength={24}
                      aria-label="线标签（可选）"
                      placeholder="标签（可选，如 支撑/箱顶）"
                      value={manualLabelInput}
                      onChange={(e) => setManualLabelInput(e.target.value)}
                    />
                    <button type="submit">+ 精确加线</button>
                  </form>

                  {activeEntry.lines.length > 0 && (
                    <div className="ms-line-chips" aria-label="已画线列表">
                      {activeEntry.lines.map((line) => (
                        <div
                          key={line.id}
                          className={`ms-line-chip ms-line-chip-${line.style}`}
                        >
                          <button
                            type="button"
                            className="ms-chip-style"
                            title="点击切换线型（实线 / 蓝重点线 / 50%橙点）"
                            onClick={() => handleCycleLineStyle(line.id)}
                          >
                            {STYLE_LABELS[line.style]}
                          </button>
                          <input
                            type="number"
                            step="0.01"
                            min="0.0001"
                            aria-label={`编辑价位 ${line.price}`}
                            value={line.price}
                            onChange={(e) => {
                              const v = Number(e.target.value);
                              if (Number.isFinite(v) && v > 0)
                                handleUpdateLinePrice(line.id, v);
                            }}
                          />
                          {line.label && (
                            <span className="ms-chip-label">{line.label}</span>
                          )}
                          <button
                            type="button"
                            className="ms-chip-del"
                            aria-label={`删除 ${line.price} 线`}
                            onClick={() => handleRemoveLine(line.id)}
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <label className="ms-note-field">
                    <span>复盘备注（可选，纯净演示模式下会展示）</span>
                    <textarea
                      rows={2}
                      maxLength={300}
                      placeholder="记录这只股的画线思路或结构位置…"
                      value={activeEntry.note}
                      onChange={(e) =>
                        updateActiveEntry((entry) => ({
                          ...entry,
                          note: e.target.value,
                        }))
                      }
                    />
                  </label>
                </section>
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
