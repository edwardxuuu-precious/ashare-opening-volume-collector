'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { HelpCircle, RefreshCw, Undo2 } from 'lucide-react';
import {
  ManualOnboardingModal,
  hasDismissedManualOnboarding,
} from '@/components/manual-onboarding';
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

type PrimaryMode = 'two-point' | 'single' | 'inspect';

const STYLE_LABELS: Record<ManualLineStyle, string> = {
  major: '大格实线',
  accent: '蓝重点线',
  mid: '50%橙点',
};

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
  const [onboardingOpen, setOnboardingOpen] = useState(false);

  const [primaryMode, setPrimaryMode] = useState<PrimaryMode>('inspect');
  const [singleStyle, setSingleStyle] = useState<ManualLineStyle>('major');
  const [snapToCandle, setSnapToCandle] = useState(true);
  const [pendingPoint, setPendingPoint] = useState<number | null>(null);
  const [selectedLineId, setSelectedLineId] = useState<string | null>(null);
  const [undoStacks, setUndoStacks] = useState<
    Record<string, readonly (readonly ManualLine[])[]>
  >({});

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
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Show illustrated onboarding automatically on first visit
  useEffect(() => {
    if (!hasDismissedManualOnboarding()) {
      const id = setTimeout(() => setOnboardingOpen(true), 220);
      return () => clearTimeout(id);
    }
  }, []);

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
        const first = loadedBoard.items[0];
        if (first && first.lines.length === 0) setPrimaryMode('two-point');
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

  const drawTool: ManualDrawTool =
    primaryMode === 'two-point'
      ? 'two-point'
      : primaryMode === 'single'
        ? singleStyle
        : 'inspect';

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

  const currentUndoStack = activeEntry ? (undoStacks[activeEntry.code] ?? []) : [];

  function mutateBoard(
    updater: (prev: ManualBoardDocument) => ManualBoardDocument,
  ) {
    setBoard((prev) => updater(prev));
    setDirty(true);
    setSaveMessage('');
  }

  function updateActiveLines(
    updater: (lines: readonly ManualLine[]) => ManualLine[],
    toast?: string,
  ) {
    if (!activeEntry) return;
    const targetCode = activeEntry.code;
    const previousLines = activeEntry.lines;
    setUndoStacks((prev) => {
      const stack = prev[targetCode] ?? [];
      return {
        ...prev,
        [targetCode]: [...stack.slice(-19), previousLines],
      };
    });
    mutateBoard((prev) => ({
      ...prev,
      items: prev.items.map((item) =>
        item.code === targetCode ? { ...item, lines: updater(item.lines) } : item,
      ),
    }));
    if (toast) setSaveMessage(toast);
  }

  function handleUndo() {
    if (!activeEntry) return;
    const targetCode = activeEntry.code;
    const stack = undoStacks[targetCode] ?? [];
    if (!stack.length) return;
    const restored = stack[stack.length - 1];
    setUndoStacks((prev) => ({
      ...prev,
      [targetCode]: stack.slice(0, -1),
    }));
    setSelectedLineId(null);
    mutateBoard((prev) => ({
      ...prev,
      items: prev.items.map((item) =>
        item.code === targetCode ? { ...item, lines: restored } : item,
      ),
    }));
    setSaveMessage('已撤销上一步画线');
  }

  // Global keyboard shortcuts: ←/→ replay, Esc exit brush, Cmd/Ctrl+Z undo, Delete selected line
  useEffect(() => {
    if (typeof window === 'undefined' || onboardingOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const inField =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z' && !event.shiftKey) {
        const stack = activeEntry ? (undoStacks[activeEntry.code] ?? []) : [];
        if (!inField && !presentationMode && stack.length > 0 && activeEntry) {
          event.preventDefault();
          const targetCode = activeEntry.code;
          const restored = stack[stack.length - 1];
          setUndoStacks((prev) => ({
            ...prev,
            [targetCode]: (prev[targetCode] ?? []).slice(0, -1),
          }));
          setSelectedLineId(null);
          setBoard((prev) => ({
            ...prev,
            items: prev.items.map((item) =>
              item.code === targetCode ? { ...item, lines: restored } : item,
            ),
          }));
          setDirty(true);
          setSaveMessage('已撤销上一步画线');
        }
        return;
      }

      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
        return;

      if (event.key === 'Escape') {
        if (pendingPoint !== null) {
          setPendingPoint(null);
        } else if (primaryMode !== 'inspect') {
          setPrimaryMode('inspect');
        } else if (selectedLineId !== null) {
          setSelectedLineId(null);
        }
        return;
      }

      if (inField) return;

      if (
        (event.key === 'Delete' || event.key === 'Backspace') &&
        !presentationMode &&
        selectedLineId &&
        activeEntry
      ) {
        event.preventDefault();
        const targetCode = activeEntry.code;
        const previousLines = activeEntry.lines;
        setUndoStacks((prev) => ({
          ...prev,
          [targetCode]: [...(prev[targetCode] ?? []).slice(-19), previousLines],
        }));
        setBoard((prev) => ({
          ...prev,
          items: prev.items.map((item) =>
            item.code === targetCode
              ? { ...item, lines: item.lines.filter((l) => l.id !== selectedLineId) }
              : item,
          ),
        }));
        setSelectedLineId(null);
        setDirty(true);
        setSaveMessage('已删除选中线条');
        return;
      }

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
  }, [
    onboardingOpen,
    presentationMode,
    pendingPoint,
    primaryMode,
    selectedLineId,
    activeEntry,
    undoStacks,
    prevReplayDate,
    nextReplayDate,
  ]);

  const searchMatches: ManualCatalogItem[] = useMemo(() => {
    const q = addQuery.trim().toLowerCase();
    if (!q || !catalog) return [];
    const hits: ManualCatalogItem[] = [];
    for (const item of catalog.items) {
      if (item.code.includes(q) || item.name.toLowerCase().includes(q)) {
        hits.push(item);
        if (hits.length >= 8) break;
      }
    }
    return hits;
  }, [addQuery, catalog]);

  function handleSaveCloud(docToSave = board) {
    if (saving) return;
    setSaving(true);
    setSaveMessage('');
    void saveManualBoard(docToSave)
      .then((savedDoc) => {
        setBoard(savedDoc);
        setDirty(false);
        setSaving(false);
        setSaveMessage(`已同步云端（#${savedDoc.revision}）`);
      })
      .catch((err: unknown) => {
        setSaving(false);
        setSaveMessage(
          err instanceof Error ? err.message : '保存失败，请点击重试。',
        );
      });
  }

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

  function selectStock(entry: ManualStockEntry) {
    setSelectedCode(entry.code);
    setSelectedDate('');
    setPendingPoint(null);
    setSelectedLineId(null);
    setPrimaryMode(entry.lines.length === 0 ? 'two-point' : 'inspect');
  }

  function addStock(item: ManualCatalogItem) {
    setAddError('');
    const existing = board.items.find((x) => x.code === item.code);
    if (existing) {
      selectStock(existing);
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
    setSelectedLineId(null);
    // Smart UX: brand-new stock with 0 lines starts directly in 2-point big-grid brush!
    setPrimaryMode('two-point');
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
      setSelectedLineId(null);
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
    updateActiveLines((prev) => sortManualLinesDesc([...prev, line]));
    setSelectedLineId(line.id);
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
    updateActiveLines(
      () => sortManualLinesDesc(generated),
      '大格已画好！上下拖线可微调，点「↑盖1层 / ↓延1层」可继续扩格',
    );
    setPrimaryMode('inspect');
    setSelectedLineId(null);
  }

  function handleUpdateLinePrice(id: string, nextPrice: number) {
    if (!(nextPrice > 0)) return;
    updateActiveLines((prev) =>
      sortManualLinesDesc(
        prev.map((l) =>
          l.id === id ? { ...l, price: roundPrice(nextPrice) } : l,
        ),
      ),
    );
  }

  function handleCycleLineStyle(id: string) {
    const order: ManualLineStyle[] = ['major', 'accent', 'mid'];
    updateActiveLines((prev) =>
      prev.map((l) => {
        if (l.id !== id) return l;
        const nextStyle = order[(order.indexOf(l.style) + 1) % order.length];
        return {
          ...l,
          style: nextStyle,
          label:
            nextStyle === 'mid'
              ? '50%'
              : l.label === '50%'
                ? undefined
                : l.label,
        };
      }),
    );
  }

  function handleRemoveLine(id: string) {
    updateActiveLines((prev) => prev.filter((l) => l.id !== id));
    if (selectedLineId === id) setSelectedLineId(null);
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
            ? '纯净演示视图 · 仅展示手工画线'
            : `云端池 ${board.items.length} 只 · 独立手工画线（零自动算法）`
        }
      >
        <button
          type="button"
          className="ms-help-pill"
          onClick={() => setOnboardingOpen(true)}
        >
          <HelpCircle size={13} />
          <span>使用说明</span>
        </button>
        <button
          type="button"
          className={`ms-mode-pill${presentationMode ? ' ms-mode-pill-active' : ''}`}
          aria-pressed={presentationMode}
          onClick={() => {
            setPresentationMode((v) => !v);
            setPendingPoint(null);
            setSelectedLineId(null);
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

      <ManualOnboardingModal
        open={onboardingOpen}
        onClose={() => setOnboardingOpen(false)}
        onTryDrawTwoPoint={() => {
          if (!activeEntry) {
            searchInputRef.current?.focus();
            return;
          }
          setPresentationMode(false);
          setPrimaryMode(activeEntry.lines.length === 0 ? 'two-point' : 'inspect');
        }}
      />

      <div className="vs-layout ms-layout">
        <aside className="vs-sidebar ms-sidebar" aria-label="自选画线股票池">
          {!presentationMode && (
            <div className="vs-sidebar-group">
              <h2>① 添加股票到画线池</h2>
              <form className="vs-search-form" onSubmit={submitAddStock}>
                <input
                  ref={searchInputRef}
                  type="search"
                  aria-label="搜索并添加 A 股"
                  placeholder="代码或简称，如 002199"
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
                      <button type="button" onClick={() => addStock(item)}>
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
            <h2>自选画线池（{board.items.length}）</h2>
            {boardStatus === 'loading' && <p>正在读取云端自选画线列表…</p>}
            {boardStatus === 'ready' && board.items.length === 0 && (
              <p>
                暂无股票。在上方输入代码或简称（如 <code>002199</code>、
                <code>300502</code>）即可加入并画线。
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
                    onClick={() => selectStock(item)}
                  >
                    <span className="ms-stock-main">
                      <strong>{item.name}</strong>
                      <small>{item.code}</small>
                    </span>
                    <span className="ms-line-badge">{item.lines.length}线</span>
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
            <div className="ms-sidebar-tips">
              <strong>快捷操作</strong>
              <ul>
                <li>
                  <b>两点定大格</b>：点高点 + 点低点自动出格
                </li>
                <li>
                  <b>调价 / 删线</b>：直接上下拖线，点线选中可改色或按 Del 删除
                </li>
                <li>
                  <b>快捷键</b>：<code>← / →</code> 翻日 · <code>⌘Z</code> 撤销 ·{' '}
                  <code>Esc</code> 退画笔
                </li>
              </ul>
            </div>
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
            <div className="ms-empty-hero">
              <h3>3 步上手独立手工画线</h3>
              <p>
                本工作台完全独立于自动选尺算法，仅保存你亲手画出的静态价位线并自动云端同步。
              </p>
              <div className="ms-empty-steps">
                <div>
                  <b>1. 左侧添加股票</b>
                  <span>输入任意 A 股代码或简称加入池子</span>
                </div>
                <div>
                  <b>2. 两点画出大格</b>
                  <span>图上点高点 + 低点出 3 线 6 橙点，随时拖线微调</span>
                </div>
                <div>
                  <b>3. 纯净演示分享</b>
                  <span>一键隐藏工具栏，支持 ← / → 逐日复盘检验</span>
                </div>
              </div>
              <div className="ms-empty-actions">
                <button
                  type="button"
                  className="ms-ob-btn-primary"
                  onClick={() => searchInputRef.current?.focus()}
                >
                  去左侧添加第一只股票
                </button>
                <button
                  type="button"
                  className="ms-ob-btn-ghost"
                  onClick={() => setOnboardingOpen(true)}
                >
                  查看图文使用演示
                </button>
              </div>
            </div>
          )}

          {activeEntry && (
            <>
              <div className="vs-heading ms-heading">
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
                  <div className="ms-segmented" aria-label="画线模式切换">
                    <button
                      type="button"
                      className={
                        primaryMode === 'two-point' ? 'ms-seg-active' : ''
                      }
                      aria-pressed={primaryMode === 'two-point'}
                      onClick={() => {
                        setPrimaryMode('two-point');
                        setPendingPoint(null);
                        setSelectedLineId(null);
                      }}
                    >
                      两点定大格
                      <em className="ms-rec-tag">快</em>
                    </button>
                    <button
                      type="button"
                      className={primaryMode === 'single' ? 'ms-seg-active' : ''}
                      aria-pressed={primaryMode === 'single'}
                      onClick={() => {
                        setPrimaryMode('single');
                        setPendingPoint(null);
                      }}
                    >
                      单加一条线
                    </button>
                    <button
                      type="button"
                      className={
                        primaryMode === 'inspect' ? 'ms-seg-active' : ''
                      }
                      aria-pressed={primaryMode === 'inspect'}
                      onClick={() => {
                        setPrimaryMode('inspect');
                        setPendingPoint(null);
                      }}
                    >
                      选线 / 拖线
                    </button>
                  </div>

                  {primaryMode === 'single' && (
                    <div className="ms-style-picker" aria-label="单线线型">
                      {(['major', 'accent', 'mid'] as const).map((style) => (
                        <button
                          key={style}
                          type="button"
                          className={`ms-style-dot-btn ms-style-${style}${singleStyle === style ? ' ms-style-active' : ''}`}
                          aria-pressed={singleStyle === style}
                          onClick={() => setSingleStyle(style)}
                        >
                          <i aria-hidden="true" />
                          {STYLE_LABELS[style]}
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="ms-tool-helpers">
                    <label
                      className="ms-snap-check"
                      title="点击或拖线靠近 K 线影线/实体时自动吸附到精确高低价"
                    >
                      <input
                        type="checkbox"
                        checked={snapToCandle}
                        onChange={(e) => setSnapToCandle(e.target.checked)}
                      />
                      磁吸影线
                    </label>
                    <button
                      type="button"
                      className="ms-helper-btn"
                      disabled={solidLineCount < 2}
                      title="按最上方两条实线的等比格距，向上盖一层"
                      onClick={() =>
                        updateActiveLines(
                          (prev) => extendLogStep(prev, 'up'),
                          '已向上等比盖 1 层',
                        )
                      }
                    >
                      ↑盖1层
                    </button>
                    <button
                      type="button"
                      className="ms-helper-btn"
                      disabled={solidLineCount < 2}
                      title="按最下方两条实线的等比格距，向下延展一层"
                      onClick={() =>
                        updateActiveLines(
                          (prev) => extendLogStep(prev, 'down'),
                          '已向下等比延 1 层',
                        )
                      }
                    >
                      ↓延1层
                    </button>
                    <button
                      type="button"
                      className="ms-helper-btn"
                      disabled={solidLineCount < 2}
                      title="在每对相邻实线中间自动补齐 6 橙点 50% 中轴"
                      onClick={() =>
                        updateActiveLines(
                          (prev) => insertMidlinesBetweenSolids(prev),
                          '已补齐 50% 橙点中轴',
                        )
                      }
                    >
                      补50%
                    </button>
                    <button
                      type="button"
                      className="ms-helper-btn ms-undo-btn"
                      disabled={currentUndoStack.length === 0}
                      title="撤销上一步画线（快捷键 Cmd/Ctrl + Z）"
                      onClick={handleUndo}
                    >
                      <Undo2 size={12} />
                      撤销
                    </button>
                    {activeEntry.lines.length > 0 && (
                      <button
                        type="button"
                        className="ms-helper-btn ms-helper-danger"
                        onClick={() => {
                          setPendingPoint(null);
                          setSelectedLineId(null);
                          updateActiveLines(() => [], '已清空本股画线（可点撤销恢复）');
                        }}
                      >
                        清空
                      </button>
                    )}
                  </div>
                </div>
              )}

              {!presentationMode && (
                <div
                  className={`ms-coach-strip${pendingPoint !== null ? ' ms-coach-active' : ''}`}
                  aria-live="polite"
                >
                  {primaryMode === 'two-point' ? (
                    pendingPoint === null ? (
                      <span>
                        <b>① 两点定大格</b>：直接在下方 K
                        线图上点选波段<b>高点</b>（或低点），会自动磁吸 K 线影线
                      </span>
                    ) : (
                      <>
                        <span>
                          <b>② 已锁定起点 {pendingPoint}</b> → 请继续点击图上
                          <b>另一个端点</b>，即可生成上沿实线 + 6 橙点 50% +
                          下沿蓝线
                        </span>
                        <button
                          type="button"
                          onClick={() => setPendingPoint(null)}
                        >
                          取消重选
                        </button>
                      </>
                    )
                  ) : primaryMode === 'single' ? (
                    <>
                      <span>
                        <b>单线画笔</b>：点击图上任意价位画一条「
                        {STYLE_LABELS[singleStyle]}」· 按 <code>Esc</code>{' '}
                        退出画笔
                      </span>
                      <button
                        type="button"
                        onClick={() => setPrimaryMode('inspect')}
                      >
                        完成画线
                      </button>
                    </>
                  ) : activeEntry.lines.length === 0 ? (
                    <>
                      <span>
                        当前标的还没有手工画线：点右侧按钮或直接用「两点定大格」点两下即可画出标准大格
                      </span>
                      <button
                        type="button"
                        onClick={() => setPrimaryMode('two-point')}
                      >
                        两点画大格 →
                      </button>
                    </>
                  ) : (
                    <span>
                      <b>调线模式</b>：悬停图上任意线条可上下<b>拖拽调价</b>
                      ，点击线条选中可原地改样式或删除 · 键盘{' '}
                      <code>← / →</code> 逐日翻看
                    </span>
                  )}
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
                  selectedLineId={selectedLineId}
                  onSelectLine={setSelectedLineId}
                  onAddLine={(price, style) => handleAddLine(price, style)}
                  onUpdateLinePrice={handleUpdateLinePrice}
                  onCycleLineStyle={handleCycleLineStyle}
                  onRemoveLine={handleRemoveLine}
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
                <details className="vs-advanced-drawer ms-precision-drawer">
                  <summary>
                    <span>精确输价加线、线条清单与复盘备注</span>
                    <span className="vs-drawer-summary-meta">
                      当前 {activeEntry.lines.length} 条线
                      {activeEntry.note.trim() ? ' · 已写备注' : ' · 点击展开精确微调'}
                    </span>
                  </summary>
                  <div className="vs-drawer-body ms-editor-panel">
                    <form
                      className="ms-add-line-form"
                      onSubmit={submitManualLineForm}
                    >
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
                            className={`ms-line-chip ms-line-chip-${line.style}${selectedLineId === line.id ? ' ms-line-chip-selected' : ''}`}
                          >
                            <button
                              type="button"
                              className="ms-chip-style"
                              title="点击切换线型（大格实线 / 蓝重点线 / 50%橙点）"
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
                      <span>复盘备注（纯净演示视图中会展示）</span>
                      <textarea
                        rows={2}
                        maxLength={300}
                        placeholder="记录这只股的画线思路或结构位置…"
                        value={activeEntry.note}
                        onChange={(e) =>
                          mutateBoard((prev) => ({
                            ...prev,
                            items: prev.items.map((item) =>
                              item.code === activeEntry.code
                                ? { ...item, note: e.target.value }
                                : item,
                            ),
                          }))
                        }
                      />
                    </label>
                  </div>
                </details>
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
