'use client';
/* oxlint-disable jsx-a11y/prefer-tag-over-role -- A dynamic SVG chart needs its own accessible image role. */

import { useEffect, useRef, useState } from 'react';
import { CandleInspectionControl } from '@/components/candle-inspection-control';
import { CandleReadout } from '@/components/candle-readout';
import { candleReturn } from '@/lib/candle-quote';
import { candleIndexAtPoint } from '@/lib/chart-inspection';
import { priceScale } from '@/lib/price-geometry';
import {
  computeBollSeries,
  computeLinearGridComparison,
  computeMaSeries,
  detectBearishShadowTrendline,
} from '@/lib/technical-overlays';
import { useCandleInspection } from '@/lib/use-candle-inspection';
import {
  boundaryAt,
  classifyBarEffectiveK,
  type SpaceLine,
  type VerifiedVideoStock,
  type VideoObservation,
} from '@/lib/video-space';

const price = (value: number) =>
  value.toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  });
const formatVolume = (value: number) => {
  if (value >= 1e8) return `${(value / 1e8).toFixed(2)}亿`;
  if (value >= 1e4) return `${(value / 1e4).toFixed(1)}万`;
  return String(Math.round(value));
};
function floorTag(k: number, isHalf: boolean): string {
  if (isHalf) return '';
  if (k === -1) return ' ·1楼顶';
  if (k === -2) return ' ·2楼顶';
  if (k === -3) return ' ·3楼顶';
  return '';
}

const HALF_GRID_DOT_FRACTIONS = [0.08, 0.248, 0.416, 0.584, 0.752, 0.92] as const;

export function VideoSpaceChart({
  stock,
  observation,
  expanded,
  overlays,
  showVolume = false,
  showEffectiveDots = false,
  showPercentLines = false,
  showFibLines = false,
  showMaLines = false,
  showBoll = false,
  showTrendline = false,
  showLinearCompare = false,
  onSelectDate,
}: {
  stock: VerifiedVideoStock;
  observation: Extract<VideoObservation, { kind: 'ready' }>;
  expanded: boolean;
  overlays: readonly {
    id: string;
    label: string;
    style: 'comparison' | 'parent' | 'root' | 'fixed' | 'retained';
    observation: Extract<VideoObservation, { kind: 'ready' }>;
  }[];
  showVolume?: boolean;
  showEffectiveDots?: boolean;
  showPercentLines?: boolean;
  showFibLines?: boolean;
  showMaLines?: boolean;
  showBoll?: boolean;
  showTrendline?: boolean;
  showLinearCompare?: boolean;
  onSelectDate?: (date: string) => void;
}) {
  const ref = useRef<SVGSVGElement>(null),
    [width, setWidth] = useState(900);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () =>
      setWidth(Math.max(260, node.getBoundingClientRect().width));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const fullUpToDate = stock.history.filter((b) => b.date <= observation.date);
  const bars = fullUpToDate.slice(expanded ? -120 : -40);
  const startOffset = fullUpToDate.length - bars.length;

  const inspection = useCandleInspection({
    history: fullUpToDate,
    dates: bars.map((b) => b.date),
    defaultDate: observation.date,
    contextDate: observation.date,
  });

  const expandedRange = (() => {
    const locLow = Math.floor(observation.location.upper.k);
    const locHigh = Math.ceil(observation.location.lower.k);
    let minK = Math.min(0, locLow);
    let maxK = Math.max(6, locHigh);
    if (maxK - minK > 10) {
      minK = Math.min(0, locLow - 1);
      maxK = Math.max(locHigh + 1, minK + 6);
      if (maxK - minK > 10) {
        minK = locLow - 3;
        maxK = locLow + 7;
      }
    }
    const steps = Math.round((maxK - minK) * 2) + 1;
    return Array.from({ length: steps }, (_, i) => ({
      k: minK + i / 2,
      price: boundaryAt(observation.ruler, minK + i / 2),
    }));
  })();
  const guides: SpaceLine[] = expanded
    ? expandedRange
    : [...observation.spaceLines];
  if (expanded && !guides.some((g) => g.k === observation.reference.k))
    guides.push(observation.reference);

  const overlayLines = overlays.map((overlay) => ({
    ...overlay,
    lines: [
      overlay.observation.location.upper,
      overlay.observation.location.middle,
      overlay.observation.location.lower,
      overlay.observation.reference,
    ].filter((g, i, all) => all.findIndex((x) => x.k === g.k) === i),
  }));

  const ma5All = showMaLines ? computeMaSeries(fullUpToDate, 5) : null;
  const ma10All = showMaLines ? computeMaSeries(fullUpToDate, 10) : null;
  const bollAll = showBoll ? computeBollSeries(fullUpToDate, 20, 2) : null;
  const trendline = showTrendline
    ? detectBearishShadowTrendline(fullUpToDate)
    : null;
  const linearCompare = showLinearCompare
    ? computeLinearGridComparison(
        observation.ruler,
        guides.map((g) => g.k),
      )
    : null;

  const height = 440,
    left = 12,
    right = Math.max(left + 120, width - 134),
    top = 22,
    bottom = showVolume ? 268 : 390,
    volTop = 294,
    volBottom = 382;
  const plotBottom = showVolume ? volBottom : bottom;

  const extraPrices: number[] = [];
  if (ma5All) {
    for (let i = 0; i < bars.length; i++) {
      const v = ma5All[startOffset + i];
      if (v !== null && Number.isFinite(v) && v > 0) extraPrices.push(v);
    }
  }
  if (ma10All) {
    for (let i = 0; i < bars.length; i++) {
      const v = ma10All[startOffset + i];
      if (v !== null && Number.isFinite(v) && v > 0) extraPrices.push(v);
    }
  }
  if (bollAll) {
    for (let i = 0; i < bars.length; i++) {
      const pt = bollAll[startOffset + i];
      if (pt) extraPrices.push(pt.upper, pt.lower);
    }
  }
  if (linearCompare) {
    for (const item of linearCompare.lines) extraPrices.push(item.linearPrice);
  }
  if (trendline) {
    const visStart = Math.max(0, trendline.first.index - startOffset);
    extraPrices.push(
      trendline.priceAtIndex(startOffset + visStart),
      trendline.currentPrice,
    );
    if (trendline.second.index >= startOffset)
      extraPrices.push(trendline.second.high);
  }

  const scale = priceScale({
    prices: bars
      .flatMap((b) => [Number(b.low), Number(b.high)])
      .concat(
        guides.map((g) => g.price),
        overlayLines.flatMap((o) => o.lines.map((g) => g.price)),
        extraPrices.filter((p) => Number.isFinite(p) && p > 0),
      ),
    top,
    bottom,
  });
  if (!scale || !bars.length) return <p role="alert">价格轴不可用，待核。</p>;

  const step = (right - left) / bars.length,
    x = (i: number) => left + (i + 0.5) * step;
  const firstLine = bars.findIndex((b) => b.date >= observation.startDate);
  const startX = firstLine < 0 ? right : x(firstLine);

  const volSeries = bars.map((b, i) => {
    const idx = startOffset + i;
    const vol = Number(b.volume_shares);
    const prevVol = idx > 0 ? Number(fullUpToDate[idx - 1].volume_shares) : 0;
    const ratio1d = vol > 0 && prevVol > 0 ? vol / prevVol : null;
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
    return { vol, ratio1d, ma5 };
  });
  const maxVolume = Math.max(
    1,
    ...volSeries.map((v) => Math.max(v.vol, v.ma5 ?? 0)),
  );
  const volY = (v: number) =>
    volBottom - (Math.max(0, v) / maxVolume) * (volBottom - volTop);
  const ma5VolSegments: string[] = [];
  let currentSeg: string[] = [];
  for (let i = 0; i < volSeries.length; i++) {
    const v = volSeries[i];
    if (v.ma5 !== null) {
      currentSeg.push(`${x(i).toFixed(1)},${volY(v.ma5).toFixed(1)}`);
    } else if (currentSeg.length) {
      if (currentSeg.length >= 2) ma5VolSegments.push(currentSeg.join(' '));
      currentSeg = [];
    }
  }
  if (currentSeg.length >= 2) ma5VolSegments.push(currentSeg.join(' '));

  const polylineFromSeries = (series: (number | null)[] | null) =>
    series
      ? bars
          .map((_, i) => {
            const val = series[startOffset + i];
            return val !== null && val > 0
              ? `${x(i).toFixed(1)},${scale.y(val).toFixed(1)}`
              : null;
          })
          .filter((p): p is string => p !== null)
          .join(' ')
      : '';

  const ma5PricePoints = polylineFromSeries(ma5All);
  const ma10PricePoints = polylineFromSeries(ma10All);
  const bollUpperPoints = bollAll
    ? polylineFromSeries(bollAll.map((p) => p?.upper ?? null))
    : '';
  const bollMidPoints = bollAll
    ? polylineFromSeries(bollAll.map((p) => p?.mid ?? null))
    : '';
  const bollLowerPoints = bollAll
    ? polylineFromSeries(bollAll.map((p) => p?.lower ?? null))
    : '';

  const fineSubLines: { label: string; price: number; kind: 'pct' | 'fib' }[] = [];
  if (showPercentLines) {
    for (const ratio of [0.25, 1 / 3, 2 / 3, 0.75]) {
      const pctText =
        ratio === 1 / 3
          ? '33.3%'
          : ratio === 2 / 3
            ? '66.6%'
            : `${Math.round(ratio * 100)}%`;
      fineSubLines.push({
        label: pctText,
        price: boundaryAt(
          observation.ruler,
          observation.location.upper.k + (1 - ratio),
        ),
        kind: 'pct',
      });
    }
  }
  if (showFibLines) {
    for (const ratio of [0.382, 0.618]) {
      fineSubLines.push({
        label: `${(ratio * 100).toFixed(1)}%`,
        price: boundaryAt(
          observation.ruler,
          observation.location.upper.k + (1 - ratio),
        ),
        kind: 'fib',
      });
    }
  }

  // Strictly cap label count to <= maxLabels and clamp within [top + 8, bottom - 6] (accounting for +4 baseline)
  const minLabelGap = 16;
  const maxLabels = Math.max(3, Math.floor((bottom - top - 14) / minLabelGap));
  const importantKs = new Set<number>([
    observation.reference.k,
    observation.location.upper.k,
    observation.location.middle.k,
    observation.location.lower.k,
  ]);
  let labelCandidates =
    guides.length <= maxLabels
      ? guides
      : guides.filter((g) => importantKs.has(g.k) || Number.isInteger(g.k));
  if (labelCandidates.length > maxLabels) {
    const prioritized = [...labelCandidates].sort((a, b) => {
      const aImp = importantKs.has(a.k) ? 0 : 1;
      const bImp = importantKs.has(b.k) ? 0 : 1;
      if (aImp !== bImp) return aImp - bImp;
      return (
        Math.abs(a.k - observation.reference.k) -
        Math.abs(b.k - observation.reference.k)
      );
    });
    labelCandidates = prioritized.slice(0, maxLabels);
  }
  const labels = labelCandidates
    .map((g) => ({ ...g, y: scale.y(g.price) }))
    .sort((a, b) => a.y - b.y);
  for (let i = 0; i < labels.length; i++)
    labels[i].y = Math.max(
      labels[i].y,
      i ? labels[i - 1].y + minLabelGap : top + 8,
    );
  for (let i = labels.length - 1; i >= 0; i--)
    labels[i].y = Math.min(
      labels[i].y,
      i < labels.length - 1 ? labels[i + 1].y - minLabelGap : bottom - 6,
    );
  for (let i = 0; i < labels.length; i++)
    labels[i].y = Math.max(top + 8, Math.min(bottom - 6, labels[i].y));
  const labelMap = new Map(labels.map((l) => [l.k, l]));

  const inspectedBar =
    bars.find((b) => b.date === inspection.activeDate) ??
    bars[bars.length - 1];
  const inspectedIndex = bars.findIndex((b) => b.date === inspectedBar.date);
  const inspectedTurnover =
    inspectedBar.turnover_percent !== undefined
      ? Number(inspectedBar.turnover_percent)
      : undefined;

  function inspectPoint(
    event: React.PointerEvent<SVGSVGElement>,
    focus = false,
  ) {
    if (focus && event.button !== 0 && event.pointerType === 'mouse') return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return;
    const px = ((event.clientX - rect.left) / rect.width) * width;
    const py = ((event.clientY - rect.top) / rect.height) * height;
    const idx = candleIndexAtPoint({
      x: px,
      y: py,
      left,
      right,
      top,
      bottom: plotBottom,
      count: bars.length,
    });
    if (idx === null) {
      inspection.inspect(null);
      return;
    }
    inspection.inspect(bars[idx].date);
    if (focus) inspection.focus();
  }
  const hasVisibleExtras =
    overlays.length > 0 ||
    showVolume ||
    showEffectiveDots ||
    showPercentLines ||
    showFibLines ||
    showMaLines ||
    showBoll ||
    showTrendline ||
    showLinearCompare;
  return (
    <figure className="vs-chart">
      <div className="vs-readout-row">
        <CandleReadout
          candle={inspectedBar}
          percent={candleReturn(fullUpToDate, inspectedBar.date)}
          volume={Number(inspectedBar.volume_shares)}
          volumeUnit="shares"
          turnoverPercent={inspectedTurnover}
        />
        {onSelectDate && inspectedBar.date !== observation.date && (
          <button
            type="button"
            className="vs-jump-date"
            onClick={() => onSelectDate(inspectedBar.date)}
          >
            回放至 {inspectedBar.date}
          </button>
        )}
      </div>
      <svg
        ref={ref}
        className="candle-inspection"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        data-price-geometry="log-price.v1"
        aria-label={`${stock.code} ${observation.date} ${observation.source.kind === 'HALF' ? '继承半格' : observation.source.kind === 'WAVE' ? '结构波段' : observation.source.kind === 'LOWER' ? '下降平台' : observation.source.kind === 'AUTO' ? '自动平台（试验）' : '固定视频空间'}与真实日K线`}
        onPointerMove={(e) => inspectPoint(e, false)}
        onPointerDown={(e) => inspectPoint(e, true)}
        onPointerCancel={inspection.clear}
        onPointerLeave={(e) => {
          if (e.pointerType !== 'touch') inspection.clear();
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
              {price(p)}
            </text>
          </g>
        ))}
        <rect
          x={startX}
          y={scale.y(observation.location.upper.price)}
          width={Math.max(0, right - startX)}
          height={
            scale.y(observation.location.lower.price) -
            scale.y(observation.location.upper.price)
          }
          fill="#eef5ff"
          opacity=".52"
        />
        {inspectedIndex >= 0 && (
          <line
            x1={x(inspectedIndex)}
            x2={x(inspectedIndex)}
            y1={top}
            y2={plotBottom}
            stroke="#64748b"
            strokeWidth="1"
            strokeDasharray="2 3"
            opacity="0.35"
          />
        )}
        {bollUpperPoints && (
          <g data-overlay="boll">
            <polyline
              fill="none"
              stroke="#4d88c4"
              strokeWidth="1"
              strokeDasharray="4 3"
              opacity="0.75"
              points={bollUpperPoints}
            />
            <polyline
              fill="none"
              stroke="#6b8ba8"
              strokeWidth="1"
              opacity="0.65"
              points={bollMidPoints}
            />
            <polyline
              fill="none"
              stroke="#4d88c4"
              strokeWidth="1"
              strokeDasharray="4 3"
              opacity="0.75"
              points={bollLowerPoints}
            />
          </g>
        )}
        {ma5PricePoints && (
          <polyline
            data-overlay="ma5"
            fill="none"
            stroke="#d97706"
            strokeWidth="1.2"
            points={ma5PricePoints}
          />
        )}
        {ma10PricePoints && (
          <polyline
            data-overlay="ma10"
            fill="none"
            stroke="#7c3aed"
            strokeWidth="1.2"
            points={ma10PricePoints}
          />
        )}
        {bars.map((b, i) => {
          const color =
              Number(b.close) >= Number(b.open)
                ? 'var(--vs-rise, #d63638)'
                : 'var(--vs-fall, #0d9468)',
            body = Math.max(1.5, Math.min(11, step * 0.65)),
            volInfo = volSeries[i],
            hasVolume = showVolume && volInfo.vol > 0,
            barHeight = hasVolume
              ? Math.max(1, volBottom - volY(volInfo.vol))
              : 0,
            isObserved = b.date === observation.date,
            isSurge3 = volInfo.ratio1d !== null && volInfo.ratio1d >= 3,
            isSurge2 = volInfo.ratio1d !== null && volInfo.ratio1d >= 2,
            effStatus =
              showEffectiveDots && b.date >= observation.startDate
                ? classifyBarEffectiveK(b, observation.ruler)
                : 'FLOATING',
            effective = showEffectiveDots && effStatus !== 'FLOATING';
          return (
            <g key={b.date} data-candle-date={b.date}>
              <title>
                {`${b.date} 开${b.open} 高${b.high} 低${b.low} 收${b.close} 量${formatVolume(volInfo.vol)}${
                  volInfo.ratio1d !== null
                    ? `（较昨 ${volInfo.ratio1d.toFixed(2)}×）`
                    : ''
                }${effective ? ` · ${effStatus}` : ''}`}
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
              {effective && (
                <circle
                  data-effective-k={effStatus}
                  cx={x(i)}
                  cy={Math.min(bottom - 3, scale.y(Number(b.low)) + 5)}
                  r={effStatus === 'NEAR' ? '1.8' : '2.3'}
                  fill={effStatus === 'NEAR' ? '#7f8e9e' : 'var(--ui-accent)'}
                />
              )}
              {hasVolume && (
                <rect
                  data-volume-date={b.date}
                  x={x(i) - body / 2}
                  y={volBottom - barHeight}
                  width={body}
                  height={barHeight}
                  fill={color}
                  opacity={isObserved || isSurge2 ? 0.92 : 0.52}
                />
              )}
              {hasVolume && isSurge2 && (
                <rect
                  x={x(i) - body / 2}
                  y={Math.max(volTop, volBottom - barHeight - 3)}
                  width={body}
                  height={3}
                  fill={isSurge3 ? '#d97706' : '#9333ea'}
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
              成交量（股 · 紫帽≥2× / 橙帽≥3× · 灰线5日均量含当日）
            </text>
            {ma5VolSegments.map((pts, idx) => (
              <polyline
                key={idx}
                fill="none"
                stroke="#7f8e9e"
                strokeWidth="1.2"
                points={pts}
              />
            ))}
          </>
        )}
        {trendline &&
          (() => {
            const firstVis = trendline.first.index - startOffset;
            const secondVis = trendline.second.index - startOffset;
            const usableVis = trendline.second.index + 3 - startOffset;
            const startVis = Math.max(0, firstVis);
            const activeStartVis = Math.max(0, Math.min(bars.length - 1, usableVis));
            const endVis = bars.length - 1;
            const pStart = trendline.priceAtIndex(startOffset + startVis);
            const pActiveStart = trendline.priceAtIndex(startOffset + activeStartVis);
            const pEnd = trendline.currentPrice;
            return (
              <g data-overlay="bearish-shadow-trendline">
                {startVis < activeStartVis && (
                  <line
                    x1={x(startVis)}
                    x2={x(activeStartVis)}
                    y1={scale.y(pStart)}
                    y2={scale.y(pActiveStart)}
                    stroke="#c94736"
                    strokeWidth="1"
                    strokeDasharray="2 4"
                    opacity="0.4"
                  />
                )}
                <line
                  x1={x(activeStartVis)}
                  x2={x(endVis)}
                  y1={scale.y(pActiveStart)}
                  y2={scale.y(pEnd)}
                  stroke="#c94736"
                  strokeWidth="1.5"
                  strokeDasharray="6 3"
                />
                {firstVis >= 0 && (
                  <circle
                    cx={x(firstVis)}
                    cy={scale.y(trendline.first.high)}
                    r="3.2"
                    fill="#c94736"
                  />
                )}
                {secondVis >= 0 && (
                  <circle
                    cx={x(secondVis)}
                    cy={scale.y(trendline.second.high)}
                    r="3.2"
                    fill="#c94736"
                  />
                )}
                <text
                  x={Math.max(left, x(endVis) - 108)}
                  y={Math.max(top + 12, scale.y(pEnd) - 6)}
                  fontSize="10"
                  fill="#b42318"
                >
                  阴线上影趋势线 {price(pEnd)}
                </text>
              </g>
            );
          })()}
        {linearCompare &&
          linearCompare.lines
            .filter(
              (item) =>
                Number.isFinite(item.linearPrice) && item.linearPrice > 0,
            )
            .map((item) => (
            <g key={`lin:${item.k}`} data-linear-k={item.k}>
              <line
                x1={startX}
                x2={right}
                y1={scale.y(item.linearPrice)}
                y2={scale.y(item.linearPrice)}
                stroke="#0f766e"
                strokeWidth="1"
                strokeDasharray="2 5"
                opacity="0.65"
              />
              <text
                x={Math.min(Math.max(left + 4, startX + 4), Math.max(left + 4, right - 125))}
                y={Math.max(top + 10, scale.y(item.linearPrice) - 3)}
                fontSize="9"
                fill="#0f766e"
              >
                线性({item.k}) {price(item.linearPrice)} ({item.diffPct >= 0 ? '+' : ''}
                {item.diffPct.toFixed(1)}%)
              </text>
            </g>
          ))}
        {fineSubLines.map((item) => {
          const fy = scale.y(item.price);
          return (
            <g key={`${item.kind}:${item.label}`} data-fine-line={item.label}>
              <line
                x1={startX}
                x2={right}
                y1={fy}
                y2={fy}
                stroke={item.kind === 'fib' ? '#b88628' : '#7b98b8'}
                strokeWidth="0.9"
                strokeDasharray="2 4"
                opacity="0.75"
              />
              <text
                x={startX + 4}
                y={fy - 3}
                fontSize="9"
                fill={item.kind === 'fib' ? '#9e701e' : '#5f7c9b'}
              >
                {item.label} {price(item.price)}
              </text>
            </g>
          );
        })}
        {overlayLines.flatMap((overlay) => {
          const index = bars.findIndex(
            (b) => b.date >= overlay.observation.startDate,
          );
          const start = index < 0 ? right : x(index);
          return overlay.lines.map((g) => (
            <line
              key={`${overlay.id}-${g.k}`}
              data-comparison-k={g.k}
              data-overlay-id={overlay.id}
              data-price={g.price}
              x1={start}
              x2={right}
              y1={scale.y(g.price)}
              y2={scale.y(g.price)}
              stroke={
                overlay.style === 'retained'
                  ? 'var(--vs-retained-overlay)'
                  : overlay.style === 'root'
                    ? '#a4611a'
                    : overlay.style === 'fixed'
                      ? 'var(--vs-fixed-overlay)'
                      : '#a352a8'
              }
              strokeWidth={g.k === overlay.observation.reference.k ? 2 : 1}
              strokeDasharray={
                overlay.style === 'retained'
                  ? '4 3 1 3'
                  : overlay.style === 'root'
                    ? '10 3 2 3'
                    : overlay.style === 'fixed'
                      ? '12 5'
                      : overlay.style === 'parent'
                        ? '2 4'
                        : '7 3'
              }
            />
          ));
        })}
        {guides.map((g) => {
          const label = labelMap.get(g.k),
            y = scale.y(g.price),
            reference = g.k === observation.reference.k,
            isHalfLine = !Number.isInteger(g.k),
            span = Math.max(0, right - startX);
          return (
            <g
              key={g.k}
              data-boundary-k={g.k}
              data-boundary-kind={isHalfLine ? 'half' : 'integer'}
              data-price={g.price}
              data-start={observation.startDate}
            >
              {isHalfLine ? (
                span > 0 ? (() => {
                  const dotXs =
                    span >= 48
                      ? HALF_GRID_DOT_FRACTIONS.map((f) => startX + span * f)
                      : span >= 20
                        ? [0.2, 0.5, 0.8].map((f) => startX + span * f)
                        : [startX + span / 2];
                  return (
                    <g data-half-dots={dotXs.length}>
                      {dotXs.map((cx, dotIdx) => (
                        <g key={dotIdx}>
                          {reference && (
                            <circle
                              cx={cx}
                              cy={y}
                              r="7.4"
                              fill="none"
                              stroke="#ea580c"
                              strokeWidth="1.35"
                              opacity="0.55"
                            />
                          )}
                          <circle
                            cx={cx}
                            cy={y}
                            r={reference ? '4.8' : '4.2'}
                            fill="#ea580c"
                            stroke="#ffffff"
                            strokeWidth="1.4"
                          />
                        </g>
                      ))}
                    </g>
                  );
                })() : null
              ) : (
                <line
                  x1={startX}
                  x2={right}
                  y1={y}
                  y2={y}
                  stroke={reference ? '#1d4ed8' : '#64748b'}
                  strokeWidth={reference ? 1.85 : 1.15}
                  opacity={reference ? 1 : 0.85}
                />
              )}
              {label && (
                <>
                  <line
                    x1={right}
                    x2={right + 6}
                    y1={y}
                    y2={label.y}
                    stroke={isHalfLine ? '#ea580c' : '#a1aebb'}
                  />
                  <text
                    x={right + 9}
                    y={label.y + 4}
                    fontSize="11"
                    fontWeight={reference || isHalfLine ? '600' : '400'}
                    fill={
                      isHalfLine
                        ? '#c2410c'
                        : reference
                          ? '#1d4ed8'
                          : '#475569'
                    }
                  >
                    {isHalfLine
                      ? `50% ${price(g.price)}`
                      : `${observation.source.kind === 'HALF' ? 'S' : 'B'}(${g.k}) ${price(g.price)}${floorTag(g.k, observation.source.kind === 'HALF')}`}
                  </text>
                </>
              )}
            </g>
          );
        })}
        {expanded &&
          observation.source.endpoints.kind === 'REAL' &&
          [
            { ...observation.source.endpoints.high, label: 'H' },
            { ...observation.source.endpoints.low, label: 'L' },
          ].map((point) => {
            const i = bars.findIndex((b) => b.date === point.date);
            if (i < 0) return null;
            const px = x(i),
              py = scale.y(Number(point.price));
            return (
              <g
                key={point.label}
                data-anchor={point.label}
                data-date={point.date}
                data-price={point.price}
              >
                <circle cx={px} cy={py} r="4" fill="#1d4ed8" />
                <text
                  x={Math.max(left, Math.min(right - 108, px + 6))}
                  y={Math.max(top + 12, py - 9)}
                  fill="#1d4ed8"
                  fontSize="11"
                >
                  {point.label} {point.date.slice(5)} {point.price}
                </text>
              </g>
            );
          })}
        <text x={left} y={height - 8} fontSize="10" fill="#64748b">
          实线 = 大格主线 · 橙色 6 点 = 50% 中轴 · 蓝色/光环 = 当前参考 · LOG 对数轴（{bars.length} 根日线）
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
      {overlays.length > 0 && (
        <ul className="vs-overlay-legend" aria-label="图表对照尺图例">
          {overlays.map((overlay) => (
            <li key={overlay.id}>
              <span
                aria-hidden="true"
                className={`vs-overlay-swatch vs-overlay-${overlay.style}`}
              />
              {overlay.label} ·{' '}
              {overlay.style === 'root'
                ? '长短线'
                : overlay.style === 'fixed'
                  ? '长虚线'
                  : overlay.style === 'parent'
                    ? '点线'
                    : '虚线'}
            </li>
          ))}
        </ul>
      )}
      {hasVisibleExtras && (
        <p>
          水平线从 {observation.startDate} 开始。
          {overlays.length > 0 &&
            `${overlays.map((o) => o.label).join('、')}与主尺共用同一 LOG 价格轴。`}
          {showLinearCompare &&
            linearCompare?.maxAbsDiffPct !== null &&
            ` 线性对照仅用于直观对比同花顺默认线性坐标（当前显示格最大偏差 ${linearCompare?.maxAbsDiffPct?.toFixed(2)}%），主尺仍严格保持 LOG 等比。`}
          日线不推断盘中路径。
        </p>
      )}
    </figure>
  );
}
