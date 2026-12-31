'use client';
/* oxlint-disable jsx-a11y/prefer-tag-over-role -- Interactive drawing SVG chart needs an explicit image role. */

import { useEffect, useRef, useState } from 'react';
import { CandleInspectionControl } from '@/components/candle-inspection-control';
import { CandleReadout } from '@/components/candle-readout';
import { candleReturn } from '@/lib/candle-quote';
import { candleIndexAtPoint } from '@/lib/chart-inspection';
import {
  roundPrice,
  snapPriceToBar,
  type ManualBar,
  type ManualLine,
  type ManualLineStyle,
} from '@/lib/manual-board';
import { priceScale, priceScaleFromBounds } from '@/lib/price-geometry';
import { useCandleInspection } from '@/lib/use-candle-inspection';

export type ManualDrawTool =
  | 'inspect'
  | 'major'
  | 'accent'
  | 'mid'
  | 'two-point';

const HALF_GRID_DOT_FRACTIONS = [
  0.08, 0.248, 0.416, 0.584, 0.752, 0.92,
] as const;

const fmtPrice = (value: number) =>
  value.toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  });

const fmtVol = (value: number) => {
  if (value >= 1e8) return `${(value / 1e8).toFixed(2)}亿`;
  if (value >= 1e4) return `${(value / 1e4).toFixed(1)}万`;
  return String(Math.round(value));
};

export function ManualSpaceChart({
  code,
  name,
  history,
  asOfDate,
  lines,
  expanded,
  showVolume = false,
  readOnly = false,
  drawTool = 'inspect',
  snapToCandle = true,
  pendingPoint = null,
  selectedLineId = null,
  onSelectLine,
  onAddLine,
  onUpdateLinePrice,
  onCycleLineStyle,
  onRemoveLine,
  onPickTwoPoint,
  onSelectDate,
}: {
  code: string;
  name: string;
  history: readonly ManualBar[];
  asOfDate: string;
  lines: readonly ManualLine[];
  expanded: boolean;
  showVolume?: boolean;
  readOnly?: boolean;
  drawTool?: ManualDrawTool;
  snapToCandle?: boolean;
  pendingPoint?: number | null;
  selectedLineId?: string | null;
  onSelectLine?: (id: string | null) => void;
  onAddLine?: (price: number, style: ManualLineStyle) => void;
  onUpdateLinePrice?: (id: string, price: number) => void;
  onCycleLineStyle?: (id: string) => void;
  onRemoveLine?: (id: string) => void;
  onPickTwoPoint?: (price: number) => void;
  onSelectDate?: (date: string) => void;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [width, setWidth] = useState(900);
  const [hoveredLineId, setHoveredLineId] = useState<string | null>(null);
  const [hoverGuide, setHoverGuide] = useState<{
    price: number;
    snapped: string | null;
  } | null>(null);
  const [dragState, setDragState] = useState<{
    id: string;
    startPrice: number;
    price: number;
    moved: boolean;
    min: number;
    max: number;
  } | null>(null);

  useEffect(() => {
    const node = svgRef.current;
    if (!node) return;
    const measure = () =>
      setWidth(Math.max(280, node.getBoundingClientRect().width));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const fullUpToDate = history.filter((b) => b.date <= asOfDate);
  const bars = fullUpToDate.slice(expanded ? -120 : -40);
  const startOffset = fullUpToDate.length - bars.length;

  const inspection = useCandleInspection({
    history: fullUpToDate,
    dates: bars.map((b) => b.date),
    defaultDate: asOfDate,
    contextDate: asOfDate,
  });

  const height = 428;
  const left = 12;
  const right = Math.max(left + 140, width - 134);
  const top = 20;
  const bottom = showVolume ? 264 : 380;
  const volTop = 290;
  const volBottom = 372;
  const plotBottom = showVolume ? volBottom : bottom;

  const displayLines: ManualLine[] = lines.map((line) =>
    dragState && dragState.id === line.id
      ? { ...line, price: dragState.price }
      : line,
  );

  const scale = dragState
    ? priceScaleFromBounds({
        min: dragState.min,
        max: dragState.max,
        top,
        bottom,
      })
    : priceScale({
        prices: bars
          .flatMap((b) => [Number(b.low), Number(b.high)])
          .concat(
            displayLines.map((l) => l.price),
            pendingPoint !== null && pendingPoint > 0 ? [pendingPoint] : [],
          ),
        top,
        bottom,
      });

  if (!scale || !bars.length)
    return <p role="alert">价格轴不可用，暂无有效日K线。</p>;

  const step = (right - left) / bars.length;
  const x = (i: number) => left + (i + 0.5) * step;

  const volSeries = bars.map((b, i) => {
    const idx = startOffset + i;
    const vol = Number(b.volume_shares);
    let ma5: number | null = null;
    if (idx >= 4) {
      let sum = 0;
      let ok = true;
      for (let j = idx - 4; j <= idx; j++) {
        const v = Number(fullUpToDate[j].volume_shares);
        if (!(v > 0)) ok = false;
        sum += v;
      }
      if (ok) ma5 = sum / 5;
    }
    return { vol, ma5 };
  });
  const maxVolume = Math.max(
    1,
    ...volSeries.map((v) => Math.max(v.vol, v.ma5 ?? 0)),
  );
  const volY = (v: number) =>
    volBottom - (Math.max(0, v) / maxVolume) * (volBottom - volTop);
  const ma5VolPoints = volSeries
    .map((v, i) =>
      v.ma5 !== null ? `${x(i).toFixed(1)},${volY(v.ma5).toFixed(1)}` : null,
    )
    .filter((pt): pt is string => pt !== null)
    .join(' ');

  const minLabelGap = 17;
  const positioned = displayLines
    .map((line) => ({ line, y: scale.y(line.price) }))
    .sort((a, b) => a.y - b.y);
  for (let i = 0; i < positioned.length; i++) {
    positioned[i].y = Math.max(
      positioned[i].y,
      i ? positioned[i - 1].y + minLabelGap : top + 8,
    );
  }
  for (let i = positioned.length - 1; i >= 0; i--) {
    positioned[i].y = Math.min(
      positioned[i].y,
      i < positioned.length - 1 ? positioned[i + 1].y - minLabelGap : bottom - 6,
    );
  }
  for (let i = 0; i < positioned.length; i++) {
    positioned[i].y = Math.max(top + 8, Math.min(bottom - 6, positioned[i].y));
  }
  const labelYMap = new Map(positioned.map((p) => [p.line.id, p.y]));

  const inspectedBar =
    bars.find((b) => b.date === inspection.activeDate) ??
    bars[bars.length - 1];
  const inspectedIndex = bars.findIndex((b) => b.date === inspectedBar.date);
  const inspectedTurnover =
    inspectedBar.turnover_percent !== undefined
      ? Number(inspectedBar.turnover_percent)
      : undefined;

  const isDrawingActive = !readOnly && drawTool !== 'inspect';
  const span = Math.max(0, right - left);
  const activeSelectedLine =
    !readOnly && selectedLineId
      ? (displayLines.find((l) => l.id === selectedLineId) ?? null)
      : null;

  function svgCoords(event: React.PointerEvent<SVGSVGElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return null;
    const px = ((event.clientX - rect.left) / rect.width) * width;
    const py = ((event.clientY - rect.top) / rect.height) * height;
    return { px, py };
  }

  function resolvePointerPrice(px: number, py: number) {
    const clampedY = Math.max(top, Math.min(bottom, py));
    const rawPrice = scale!.priceAt(clampedY);
    const barIdx = candleIndexAtPoint({
      x: px,
      y: py,
      left,
      right,
      top,
      bottom: plotBottom,
      count: bars.length,
    });
    const bar = barIdx !== null ? bars[barIdx] : null;
    if (snapToCandle && bar) {
      return { ...snapPriceToBar(rawPrice, bar), barIdx };
    }
    return { price: roundPrice(rawPrice), snapped: null, barIdx };
  }

  function handlePointerMove(event: React.PointerEvent<SVGSVGElement>) {
    const pt = svgCoords(event);
    if (!pt) return;
    if (dragState) {
      const clampedY = Math.max(top, Math.min(bottom, pt.py));
      const next = resolvePointerPrice(pt.px, clampedY);
      const moved =
        dragState.moved ||
        Math.abs(next.price / dragState.startPrice - 1) > 0.0005;
      setDragState((prev) =>
        prev ? { ...prev, price: next.price, moved } : null,
      );
      setHoverGuide({ price: next.price, snapped: next.snapped });
      return;
    }
    const idx = candleIndexAtPoint({
      x: pt.px,
      y: pt.py,
      left,
      right,
      top,
      bottom: plotBottom,
      count: bars.length,
    });
    if (idx !== null) inspection.inspect(bars[idx].date);
    else inspection.inspect(null);

    if (
      isDrawingActive &&
      pt.px >= left &&
      pt.px <= right &&
      pt.py >= top &&
      pt.py <= bottom
    ) {
      const resolved = resolvePointerPrice(pt.px, pt.py);
      setHoverGuide({ price: resolved.price, snapped: resolved.snapped });
    } else if (hoverGuide) {
      setHoverGuide(null);
    }
  }

  function handlePointerDown(event: React.PointerEvent<SVGSVGElement>) {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    if (dragState) return;
    const pt = svgCoords(event);
    if (!pt) return;

    if (
      isDrawingActive &&
      pt.px >= left &&
      pt.px <= right &&
      pt.py >= top &&
      pt.py <= bottom
    ) {
      event.preventDefault();
      const resolved = resolvePointerPrice(pt.px, pt.py);
      if (drawTool === 'two-point') {
        onPickTwoPoint?.(resolved.price);
      } else {
        onAddLine?.(resolved.price, drawTool);
      }
      return;
    }

    onSelectLine?.(null);
    const idx = candleIndexAtPoint({
      x: pt.px,
      y: pt.py,
      left,
      right,
      top,
      bottom: plotBottom,
      count: bars.length,
    });
    if (idx !== null) {
      inspection.inspect(bars[idx].date);
      inspection.focus();
    }
  }

  function handlePointerUp() {
    if (!dragState) return;
    if (dragState.moved) {
      onUpdateLinePrice?.(dragState.id, dragState.price);
    }
    setDragState(null);
    setHoverGuide(null);
  }

  function startLineDrag(
    event: React.PointerEvent<SVGElement>,
    line: ManualLine,
  ) {
    if (readOnly) return;
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    event.stopPropagation();
    event.preventDefault();
    onSelectLine?.(line.id);
    svgRef.current?.setPointerCapture?.(event.pointerId);
    setDragState({
      id: line.id,
      startPrice: line.price,
      price: line.price,
      moved: false,
      min: scale!.min,
      max: scale!.max,
    });
  }

  return (
    <figure
      className={`vs-chart ms-chart${isDrawingActive ? ' ms-chart-drawing' : ''}${dragState ? ' ms-chart-dragging' : ''}`}
    >
      <div className="vs-readout-row">
        <CandleReadout
          candle={inspectedBar}
          percent={candleReturn(fullUpToDate, inspectedBar.date)}
          volume={Number(inspectedBar.volume_shares)}
          volumeUnit="shares"
          turnoverPercent={inspectedTurnover}
        />
        <div className="ms-readout-actions">
          {activeSelectedLine && (
            <div className="ms-selected-line-bar" aria-label="选中线条快捷操作">
              <span>
                已选中 <b>{fmtPrice(activeSelectedLine.price)}</b>
              </span>
              <button
                type="button"
                onClick={() => onCycleLineStyle?.(activeSelectedLine.id)}
              >
                切线型
              </button>
              <button
                type="button"
                className="ms-selected-del"
                onClick={() => {
                  onRemoveLine?.(activeSelectedLine.id);
                  onSelectLine?.(null);
                }}
              >
                删除此线
              </button>
            </div>
          )}
          {onSelectDate && inspectedBar.date !== asOfDate && (
            <button
              type="button"
              className="vs-jump-date"
              onClick={() => onSelectDate(inspectedBar.date)}
            >
              回放至 {inspectedBar.date}
            </button>
          )}
        </div>
      </div>

      <svg
        ref={svgRef}
        className="candle-inspection"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        data-price-geometry="log-price.v1"
        aria-label={`${name} ${code} 手工画线与真实日K线`}
        onPointerMove={handlePointerMove}
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => {
          setDragState(null);
          setHoverGuide(null);
          inspection.clear();
        }}
        onPointerLeave={(e) => {
          if (!dragState) {
            setHoverGuide(null);
            setHoveredLineId(null);
            if (e.pointerType !== 'touch') inspection.clear();
          }
        }}
      >
        {scale.ticks(5).map((p, i) => (
          <g key={i}>
            <line
              x1={left}
              x2={right}
              y1={scale.y(p)}
              y2={scale.y(p)}
              stroke="#eef2f6"
            />
            <text x={left} y={scale.y(p) - 5} fontSize="10" fill="#94a3b8">
              {fmtPrice(p)}
            </text>
          </g>
        ))}

        {inspectedIndex >= 0 && !dragState && (
          <line
            x1={x(inspectedIndex)}
            x2={x(inspectedIndex)}
            y1={top}
            y2={plotBottom}
            stroke="#64748b"
            strokeWidth="1"
            strokeDasharray="2 3"
            opacity="0.32"
          />
        )}

        {bars.map((b, i) => {
          const rise = Number(b.close) >= Number(b.open);
          const color = rise
            ? 'var(--vs-rise, #d63638)'
            : 'var(--vs-fall, #0d9468)';
          const body = Math.max(1.5, Math.min(11, step * 0.65));
          const volInfo = volSeries[i];
          const hasVolume = showVolume && volInfo.vol > 0;
          const barHeight = hasVolume
            ? Math.max(1, volBottom - volY(volInfo.vol))
            : 0;
          return (
            <g key={b.date} data-candle-date={b.date}>
              <title>
                {`${b.date} 开${b.open} 高${b.high} 低${b.low} 收${b.close} 量${fmtVol(volInfo.vol)}`}
              </title>
              <line
                x1={x(i)}
                x2={x(i)}
                y1={scale.y(Number(b.high))}
                y2={scale.y(Number(b.low))}
                stroke={color}
                strokeWidth="1.15"
              />
              <rect
                x={x(i) - body / 2}
                y={Math.min(scale.y(Number(b.open)), scale.y(Number(b.close)))}
                width={body}
                height={Math.max(
                  1.2,
                  Math.abs(scale.y(Number(b.open)) - scale.y(Number(b.close))),
                )}
                fill={color}
              />
              {hasVolume && (
                <rect
                  data-volume-date={b.date}
                  x={x(i) - body / 2}
                  y={volBottom - barHeight}
                  width={body}
                  height={barHeight}
                  fill={color}
                  opacity={b.date === asOfDate ? 0.92 : 0.52}
                />
              )}
              {i %
                Math.ceil(
                  bars.length / Math.max(2, Math.floor((right - left) / 70)),
                ) ===
                0 && (
                <text
                  x={x(i)}
                  y={plotBottom + 18}
                  textAnchor="middle"
                  fontSize="10"
                  fill="#94a3b8"
                >
                  {b.date.slice(5)}
                </text>
              )}
            </g>
          );
        })}

        {showVolume && (
          <>
            <line
              x1={left}
              x2={right}
              y1={volTop - 8}
              y2={volTop - 8}
              stroke="var(--ui-border)"
            />
            <text
              x={left}
              y={volTop - 13}
              fontSize="10"
              fill="var(--ui-muted)"
            >
              成交量（股 · 灰线5日均量）
            </text>
            {ma5VolPoints && (
              <polyline
                fill="none"
                stroke="#7f8e9e"
                strokeWidth="1.2"
                points={ma5VolPoints}
              />
            )}
          </>
        )}

        {pendingPoint !== null && pendingPoint > 0 && !readOnly && (
          <g data-pending-point={pendingPoint}>
            <line
              x1={left}
              x2={right}
              y1={scale.y(pendingPoint)}
              y2={scale.y(pendingPoint)}
              stroke="#0284c7"
              strokeWidth="1.6"
              strokeDasharray="6 4"
            />
            <rect
              x={left + 4}
              y={scale.y(pendingPoint) - 10}
              width="98"
              height="20"
              rx="10"
              fill="#0284c7"
            />
            <text
              x={left + 12}
              y={scale.y(pendingPoint) + 3.5}
              fontSize="10"
              fontWeight="600"
              fill="#ffffff"
            >
              {`① 起点 ${fmtPrice(pendingPoint)}`}
            </text>
          </g>
        )}

        {displayLines.map((line) => {
          const y = scale.y(line.price);
          const ly = labelYMap.get(line.id) ?? y;
          const isMid = line.style === 'mid';
          const isAccent = line.style === 'accent';
          const isDragged = dragState?.id === line.id;
          const isSelected = !readOnly && selectedLineId === line.id;
          const isHovered = !readOnly && hoveredLineId === line.id;
          const isActive = isDragged || isSelected || isHovered;
          const stroke = isAccent ? '#1d4ed8' : '#475569';
          const textFill = isMid
            ? '#c2410c'
            : isAccent
              ? '#1d4ed8'
              : '#334155';
          const labelPrefix = line.label
            ? `${line.label} `
            : isMid
              ? '50% '
              : '';
          return (
            <g
              key={line.id}
              data-manual-line={line.id}
              data-line-style={line.style}
              data-price={line.price}
            >
              {isActive && !isMid && (
                <line
                  x1={left}
                  x2={right}
                  y1={y}
                  y2={y}
                  stroke={isAccent ? '#93c5fd' : '#cbd5e1'}
                  strokeWidth="6"
                  opacity="0.45"
                />
              )}
              {isMid ? (
                <g data-half-dots="6">
                  {HALF_GRID_DOT_FRACTIONS.map((f, idx) => (
                    <circle
                      key={idx}
                      cx={left + span * f}
                      cy={y}
                      r={isActive ? '4.8' : '3.8'}
                      fill="#ea580c"
                      stroke="#ffffff"
                      strokeWidth="1.35"
                    />
                  ))}
                </g>
              ) : (
                <line
                  x1={left}
                  x2={right}
                  y1={y}
                  y2={y}
                  stroke={stroke}
                  strokeWidth={isActive ? 2.2 : isAccent ? 1.85 : 1.35}
                />
              )}
              {!readOnly && (
                <line
                  x1={left}
                  x2={right}
                  y1={y}
                  y2={y}
                  stroke="transparent"
                  strokeWidth="16"
                  style={{ cursor: 'ns-resize' }}
                  onPointerEnter={() => setHoveredLineId(line.id)}
                  onPointerLeave={() =>
                    setHoveredLineId((cur) => (cur === line.id ? null : cur))
                  }
                  onPointerDown={(e) => startLineDrag(e, line)}
                />
              )}
              {!readOnly && isActive && (
                <g
                  data-drag-handle={line.id}
                  style={{ cursor: 'ns-resize' }}
                  onPointerDown={(e) => startLineDrag(e, line)}
                >
                  <rect
                    x={left + 4}
                    y={y - 9}
                    width="54"
                    height="18"
                    rx="9"
                    fill="#0f172a"
                    opacity="0.86"
                  />
                  <text
                    x={left + 12}
                    y={y + 3.5}
                    fontSize="9.5"
                    fontWeight="600"
                    fill="#ffffff"
                  >
                    ↕ 拖调
                  </text>
                </g>
              )}
              <line
                x1={right}
                x2={right + 6}
                y1={y}
                y2={ly}
                stroke={isMid ? '#fb923c' : '#a1aebb'}
              />
              <text
                x={right + 9}
                y={ly + 4}
                fontSize="11"
                fontWeight={isAccent || isActive ? '600' : '500'}
                fill={textFill}
              >
                {`${labelPrefix}${fmtPrice(line.price)}`}
              </text>
            </g>
          );
        })}

        {hoverGuide && !readOnly && (isDrawingActive || dragState) && (
          <g pointerEvents="none" data-draw-preview="true">
            {drawTool === 'mid' && !dragState ? (
              HALF_GRID_DOT_FRACTIONS.map((f, idx) => (
                <circle
                  key={idx}
                  cx={left + span * f}
                  cy={scale.y(hoverGuide.price)}
                  r="3.8"
                  fill="#ea580c"
                  opacity="0.58"
                />
              ))
            ) : (
              <line
                x1={left}
                x2={right}
                y1={scale.y(hoverGuide.price)}
                y2={scale.y(hoverGuide.price)}
                stroke={drawTool === 'accent' ? '#1d4ed8' : '#0284c7'}
                strokeWidth="1.3"
                strokeDasharray="4 4"
                opacity="0.88"
              />
            )}
            <rect
              x={right + 6}
              y={scale.y(hoverGuide.price) - 10}
              width="120"
              height="19"
              rx="4"
              fill="#0f172a"
              opacity="0.9"
            />
            <text
              x={right + 12}
              y={scale.y(hoverGuide.price) + 3}
              fontSize="10.5"
              fontWeight="600"
              fill="#ffffff"
            >
              {`${fmtPrice(hoverGuide.price)}${hoverGuide.snapped ? ` · 吸${hoverGuide.snapped}` : ''}`}
            </text>
          </g>
        )}

        <text x={left} y={height - 8} fontSize="10" fill="#64748b">
          {readOnly
            ? `手工画线演示 · 实线 = 关键位 · 橙色 6 点 = 50% 中轴 · LOG 对数轴（${bars.length} 根日线）`
            : `实线 = 关键位 · 橙色 6 点 = 50% 中轴 · 悬停线条出现「↕ 拖调」可直接改价 · LOG（${bars.length} 根）`}
        </text>
      </svg>
      <div className="vs-chart-slider-row">
        <CandleInspectionControl
          dates={bars.map((b) => b.date)}
          date={inspectedBar.date}
          onDateChange={inspection.select}
          onBlur={inspection.clear}
          inputRef={inspection.control}
        />
      </div>
    </figure>
  );
}
