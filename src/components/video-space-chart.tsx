'use client';
/* oxlint-disable jsx-a11y/prefer-tag-over-role -- A dynamic SVG chart needs its own accessible image role. */

import { useEffect, useRef, useState } from 'react';
import { priceScale } from '@/lib/price-geometry';
import {
  boundaryAt,
  isBarEffectiveK,
  type VerifiedVideoStock,
  type VideoObservation,
  type SpaceLine,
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
export function VideoSpaceChart({
  stock,
  observation,
  expanded,
  overlays,
  showPercentLines = false,
  showFibLines = false,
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
  showPercentLines?: boolean;
  showFibLines?: boolean;
}) {
  const ref = useRef<SVGSVGElement>(null),
    [width, setWidth] = useState(900);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () =>
      setWidth(Math.max(240, node.getBoundingClientRect().width));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const fullUpToDate = stock.history.filter((b) => b.date <= observation.date);
  const bars = fullUpToDate.slice(expanded ? -120 : -40);
  const startOffset = fullUpToDate.length - bars.length;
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
  if (!guides.some((g) => g.k === observation.reference.k))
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
  const height = 430,
    left = 12,
    right = width - 134,
    top = 25,
    bottom = 252,
    volTop = 276,
    volBottom = 358;
  const scale = priceScale({
    prices: bars
      .flatMap((b) => [Number(b.low), Number(b.high)])
      .concat(
        guides.map((g) => g.price),
        overlayLines.flatMap((o) => o.lines.map((g) => g.price)),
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
    const ratio1d = prevVol > 0 ? vol / prevVol : null;
    let ma5: number | null = null;
    if (idx >= 4) {
      let sum = 0;
      for (let j = idx - 4; j <= idx; j++)
        sum += Number(fullUpToDate[j].volume_shares);
      ma5 = sum / 5;
    }
    return { vol, ratio1d, ma5 };
  });
  const maxVolume = Math.max(
    1,
    ...volSeries.map((v) => Math.max(v.vol, v.ma5 ?? 0)),
  );
  const volY = (v: number) =>
    volBottom - (Math.max(0, v) / maxVolume) * (volBottom - volTop);
  const ma5Points = volSeries
    .map((v, i) => (v.ma5 !== null ? `${x(i).toFixed(1)},${volY(v.ma5).toFixed(1)}` : null))
    .filter((p): p is string => p !== null)
    .join(' ');
  const fineSubLines: { label: string; price: number; kind: 'pct' | 'fib' }[] = [];
  if (showPercentLines) {
    for (const ratio of [0.25, 1 / 3, 2 / 3, 0.75]) {
      const pctText =
        ratio === 1 / 3 ? '33.3%' : ratio === 2 / 3 ? '66.6%' : `${Math.round(ratio * 100)}%`;
      fineSubLines.push({
        label: pctText,
        price: boundaryAt(observation.ruler, observation.location.upper.k + (1 - ratio)),
        kind: 'pct',
      });
    }
  }
  if (showFibLines) {
    for (const ratio of [0.382, 0.618]) {
      fineSubLines.push({
        label: `${(ratio * 100).toFixed(1)}%`,
        price: boundaryAt(observation.ruler, observation.location.upper.k + (1 - ratio)),
        kind: 'fib',
      });
    }
  }
  const labels = guides
    .map((g) => ({ ...g, y: scale.y(g.price) }))
    .sort((a, b) => a.y - b.y);
  for (let i = 0; i < labels.length; i++)
    labels[i].y = Math.max(labels[i].y, i ? labels[i - 1].y + 18 : top + 4);
  for (let i = labels.length - 1; i >= 0; i--)
    labels[i].y = Math.min(
      labels[i].y,
      i < labels.length - 1 ? labels[i + 1].y - 18 : bottom,
    );
  return (
    <figure className="vs-chart">
      <figcaption>
        截至 {observation.date} · LOG 对数价格轴 · {bars.length} 根实际日线 ·
        红涨绿跌
      </figcaption>
      <svg
        ref={ref}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        data-price-geometry="log-price.v1"
        aria-label={`${stock.code} ${observation.date} ${observation.source.kind === 'HALF' ? '继承半格' : observation.source.kind === 'WAVE' ? '结构波段' : observation.source.kind === 'LOWER' ? '下降平台' : observation.source.kind === 'AUTO' ? '自动平台（试验）' : '固定视频空间'}与真实日K线`}
      >
        {scale.ticks(5).map((p, i) => (
          <g key={i}>
            <line
              x1={left}
              x2={right}
              y1={scale.y(p)}
              y2={scale.y(p)}
              stroke="var(--ui-border)"
            />
            <text
              x={left}
              y={scale.y(p) - 5}
              fontSize="10"
              fill="var(--ui-muted)"
            >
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
          fill="var(--ui-selected)"
          opacity=".65"
        />
        {bars.map((b, i) => {
          const color =
              Number(b.close) >= Number(b.open)
                ? 'var(--ui-rise)'
                : 'var(--ui-fall)',
            body = Math.max(1, Math.min(10, step * 0.65)),
            volInfo = volSeries[i],
            barHeight = Math.max(1, volBottom - volY(volInfo.vol)),
            isObserved = b.date === observation.date,
            isSurge3 = volInfo.ratio1d !== null && volInfo.ratio1d >= 3,
            isSurge2 = volInfo.ratio1d !== null && volInfo.ratio1d >= 2,
            effective =
              b.date >= observation.startDate &&
              isBarEffectiveK(b, observation.ruler);
          return (
            <g key={b.date} data-candle-date={b.date}>
              <title>
                {b.date} 开{b.open} 高{b.high} 低{b.low} 收{b.close} 量
                {formatVolume(volInfo.vol)}
                {volInfo.ratio1d !== null
                  ? `（较昨 ${volInfo.ratio1d.toFixed(2)}×）`
                  : ''}
                {effective ? ' · 有效K' : ''}
              </title>
              <line
                x1={x(i)}
                x2={x(i)}
                y1={scale.y(Number(b.high))}
                y2={scale.y(Number(b.low))}
                stroke={color}
              />
              <rect
                x={x(i) - body / 2}
                y={Math.min(scale.y(Number(b.open)), scale.y(Number(b.close)))}
                width={body}
                height={Math.max(
                  1,
                  Math.abs(scale.y(Number(b.open)) - scale.y(Number(b.close))),
                )}
                fill={color}
              />
              {effective && (
                <circle
                  data-effective-k="true"
                  cx={x(i)}
                  cy={Math.min(bottom - 3, scale.y(Number(b.low)) + 5)}
                  r="2.2"
                  fill="var(--ui-accent)"
                />
              )}
              <rect
                data-volume-date={b.date}
                x={x(i) - body / 2}
                y={volBottom - barHeight}
                width={body}
                height={barHeight}
                fill={color}
                opacity={isObserved || isSurge2 ? 0.92 : 0.52}
              />
              {isSurge2 && (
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
                  y={volBottom + 18}
                  textAnchor="middle"
                  fontSize="10"
                  fill="var(--ui-muted)"
                >
                  {b.date.slice(5)}
                </text>
              )}
            </g>
          );
        })}
        <line
          x1={left}
          x2={right}
          y1={volTop - 8}
          y2={volTop - 8}
          stroke="var(--ui-border)"
        />
        <text x={left} y={volTop - 13} fontSize="10" fill="var(--ui-muted)">
          成交量（股 · 紫帽≥2× / 橙帽≥3× · 灰线5日均量 · 蓝点=有效K）
        </text>
        {ma5Points && (
          <polyline
            fill="none"
            stroke="#7f8e9e"
            strokeWidth="1.2"
            points={ma5Points}
          />
        )}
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
          const label = labels.find((l) => l.k === g.k),
            y = scale.y(g.price),
            reference = g.k === observation.reference.k;
          return (
            <g
              key={g.k}
              data-boundary-k={g.k}
              data-price={g.price}
              data-start={observation.startDate}
            >
              <line
                x1={startX}
                x2={right}
                y1={y}
                y2={y}
                stroke={reference ? 'var(--ui-accent)' : '#7f8e9e'}
                strokeWidth={reference ? 2 : 1}
                strokeDasharray={Number.isInteger(g.k) ? undefined : '5 4'}
              />
              <line
                x1={right}
                x2={right + 6}
                y1={y}
                y2={label?.y ?? y}
                stroke="#a1aebb"
              />
              <text
                x={right + 9}
                y={(label?.y ?? y) + 4}
                fontSize="11"
                fill={reference ? 'var(--ui-accent)' : 'var(--ui-muted)'}
              >
                {observation.source.kind === 'HALF' ? 'S' : 'B'}({g.k}){' '}
                {price(g.price)}
                {floorTag(g.k, observation.source.kind === 'HALF')}
              </text>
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
                <circle cx={px} cy={py} r="4" fill="var(--ui-accent)" />
                <text
                  x={Math.max(left, Math.min(right - 108, px + 6))}
                  y={Math.max(top + 12, py - 9)}
                  fill="var(--ui-accent)"
                  fontSize="11"
                >
                  {point.label} {point.date.slice(5)} {point.price}
                </text>
              </g>
            );
          })}
        <text x={left} y={height - 10} fontSize="10" fill="var(--ui-muted)">
          主尺：实线整格、虚线半格 · 蓝线为共同参考 · B(-1/-2/-3) 为盖三层楼参考
        </text>
      </svg>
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
      <p>
        水平线从 {observation.startDate} 开始。
        {overlays.length > 0 &&
          `${overlays.map((o) => o.label).join('、')}与主尺共用同一 LOG 价格轴。`}
        日线不推断盘中路径。
      </p>
    </figure>
  );
}
