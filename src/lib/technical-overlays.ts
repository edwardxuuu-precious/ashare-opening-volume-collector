import type { SpaceRuler, VideoBar } from './video-space.ts';
import { boundaryAt } from './video-space.ts';

export type BollPoint = {
  readonly mid: number;
  readonly upper: number;
  readonly lower: number;
  readonly sd: number;
};

export type TrendlineAnchor = {
  readonly index: number;
  readonly date: string;
  readonly high: number;
  readonly confirmationDate: string;
  readonly usableFromDate: string;
};

export type BearishShadowTrendline = {
  readonly first: TrendlineAnchor;
  readonly second: TrendlineAnchor;
  readonly currentPrice: number;
  readonly status: 'BREAKOUT' | 'PULLBACK_TEST' | 'ABOVE' | 'BELOW';
  readonly distancePct: number;
  readonly priceAtIndex: (index: number) => number;
};

export type BreakoutPullbackSignal = {
  readonly matched: boolean;
  readonly breakoutDate: string | null;
  readonly daysSince: number | null;
  readonly shrinkVsBreakout: number | null;
  readonly breakoutReturnPct: number | null;
};

export type LinearComparisonLine = {
  readonly k: number;
  readonly logPrice: number;
  readonly linearPrice: number;
  readonly diffPct: number;
};

export type TechnicalSnapshot = {
  readonly date: string;
  readonly ma5: number | null;
  readonly ma10: number | null;
  readonly ma20: number | null;
  readonly boll: BollPoint | null;
  readonly boll3xBreakout: boolean;
  readonly trendline: BearishShadowTrendline | null;
  readonly pullback: BreakoutPullbackSignal;
  readonly turnoverPct: number | null;
  readonly turnoverTier: 'ACTIVE' | 'NORMAL' | 'DEAD' | 'UNKNOWN';
};

export function sliceCausalBars(
  history: readonly VideoBar[],
  selectedDate: string,
): readonly VideoBar[] {
  const idx = history.findIndex((b) => b.date === selectedDate);
  if (idx < 0) return history.filter((b) => b.date <= selectedDate);
  return history.slice(0, idx + 1);
}

export function computeMaSeries(
  bars: readonly VideoBar[],
  period: number,
): (number | null)[] {
  if (period < 1) return bars.map(() => null);
  const result: (number | null)[] = Array.from(
    { length: bars.length },
    () => null,
  );
  let sum = 0;
  for (let i = 0; i < bars.length; i++) {
    sum += Number(bars[i].close);
    if (i >= period) sum -= Number(bars[i - period].close);
    if (i >= period - 1) result[i] = sum / period;
  }
  return result;
}

export function computeBollSeries(
  bars: readonly VideoBar[],
  period = 20,
  multiplier = 2,
): (BollPoint | null)[] {
  const result: (BollPoint | null)[] = Array.from(
    { length: bars.length },
    () => null,
  );
  if (
    !Number.isInteger(period) ||
    period < 1 ||
    !Number.isFinite(multiplier) ||
    multiplier < 0 ||
    bars.length < period
  )
    return result;
  for (let i = period - 1; i < bars.length; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += Number(bars[j].close);
    const mid = sum / period;
    let variance = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const diff = Number(bars[j].close) - mid;
      variance += diff * diff;
    }
    const sd = Math.sqrt(variance / period);
    result[i] = {
      mid,
      upper: mid + multiplier * sd,
      lower: Math.max(0.0001, mid - multiplier * sd),
      sd,
    };
  }
  return result;
}

/**
 * Strictly causal two-bearish-upper-shadow descending trendline.
 * Only uses 2-left / 2-right confirmed pivot highs whose confirmation completed strictly
 * BEFORE the observed session (pivotIdx + 3 <= lastIdx), ensuring zero same-day or future lookahead.
 */
export function detectBearishShadowTrendline(
  causalBars: readonly VideoBar[],
  lookback = 120,
): BearishShadowTrendline | null {
  const n = causalBars.length;
  if (n < 9) return null;
  const lastIdx = n - 1;
  const minIdx = Math.max(2, lastIdx - lookback);
  const maxPivotIdx = lastIdx - 3; // Confirmed at pivotIdx + 2, usable starting at pivotIdx + 3
  if (maxPivotIdx < minIdx) return null;

  const anchors: TrendlineAnchor[] = [];
  for (let i = minIdx; i <= maxPivotIdx; i++) {
    const bar = causalBars[i];
    const open = Number(bar.open);
    const close = Number(bar.close);
    const high = Number(bar.high);
    const low = Number(bar.low);
    if (!(close < open)) continue; // Must be bearish (阴线)
    const range = high - low;
    if (!(range > 0)) continue;
    const upperShadow = high - open;
    const body = open - close;
    if (upperShadow / range < 0.25 || upperShadow < body * 0.4) continue;

    const strictLocalHigh =
      high > Number(causalBars[i - 2].high) &&
      high > Number(causalBars[i - 1].high) &&
      high > Number(causalBars[i + 1].high) &&
      high > Number(causalBars[i + 2].high);
    if (!strictLocalHigh) continue;

    anchors.push({
      index: i,
      date: bar.date,
      high,
      confirmationDate: causalBars[i + 2].date,
      usableFromDate: causalBars[i + 3].date,
    });
  }

  if (anchors.length < 2) return null;
  let pair: { first: TrendlineAnchor; second: TrendlineAnchor } | null = null;
  for (let b = anchors.length - 1; b >= 1; b--) {
    const second = anchors[b];
    for (let a = b - 1; a >= 0; a--) {
      const first = anchors[a];
      if (second.index - first.index < 3) continue;
      if (first.high > second.high * 1.005) {
        pair = { first, second };
        break;
      }
    }
    if (pair) break;
  }
  if (!pair) return null;

  const { first, second } = pair;
  const span = second.index - first.index;
  const logH1 = Math.log(first.high);
  const logH2 = Math.log(second.high);
  const slope = (logH2 - logH1) / span;
  const priceAtIndex = (index: number) => Math.exp(logH1 + slope * (index - first.index));

  const currentPrice = priceAtIndex(lastIdx);
  if (!(currentPrice > 0 && Number.isFinite(currentPrice))) return null;

  const today = causalBars[lastIdx];
  const prev = causalBars[lastIdx - 1];
  const close = Number(today.close);
  const low = Number(today.low);
  const prevClose = Number(prev.close);
  const prevLine = priceAtIndex(lastIdx - 1);

  let brokePrior = false;
  const checkStart = Math.max(second.index + 3, lastIdx - 10, 1);
  for (let j = checkStart; j < lastIdx; j++) {
    if (
      Number(causalBars[j - 1].close) <= priceAtIndex(j - 1) &&
      Number(causalBars[j].close) > priceAtIndex(j)
    ) {
      brokePrior = true;
      break;
    }
  }

  let status: BearishShadowTrendline['status'] = 'BELOW';
  if (prevClose <= prevLine && close > currentPrice) status = 'BREAKOUT';
  else if (
    brokePrior &&
    low <= currentPrice * 1.015 &&
    close >= currentPrice * 0.995
  )
    status = 'PULLBACK_TEST';
  else if (close > currentPrice) status = 'ABOVE';

  return {
    first,
    second,
    currentPrice,
    status,
    distancePct: (close / currentPrice - 1) * 100,
    priceAtIndex,
  };
}

/**
 * Strictly causal "volume breakout followed by low-volume pullback" detector.
 */
export function detectBreakoutPullback(
  causalBars: readonly VideoBar[],
): BreakoutPullbackSignal {
  const n = causalBars.length;
  if (n < 11)
    return {
      matched: false,
      breakoutDate: null,
      daysSince: null,
      shrinkVsBreakout: null,
      breakoutReturnPct: null,
    };
  const ma10 = computeMaSeries(causalBars, 10);
  const lastIdx = n - 1;
  const today = causalBars[lastIdx];
  const todayVol = Number(today.volume_shares);
  const todayClose = Number(today.close);
  const todayLow = Number(today.low);
  const todayMa10 = ma10[lastIdx];
  if (!(Number.isFinite(todayVol) && todayVol > 0) || todayMa10 === null)
    return {
      matched: false,
      breakoutDate: null,
      daysSince: null,
      shrinkVsBreakout: null,
      breakoutReturnPct: null,
    };

  for (let daysSince = 1; daysSince <= 5; daysSince++) {
    const bIdx = lastIdx - daysSince;
    if (bIdx < 5) break;
    const bBar = causalBars[bIdx];
    const prevBar = causalBars[bIdx - 1];
    const bVol = Number(bBar.volume_shares);
    const prevVol = Number(prevBar.volume_shares);
    const bClose = Number(bBar.close);
    const bOpen = Number(bBar.open);
    const bLow = Number(bBar.low);
    const bHigh = Number(bBar.high);
    const prevClose = Number(prevBar.close);
    const bMa10 = ma10[bIdx];
    if (
      !(
        Number.isFinite(bVol) &&
        Number.isFinite(prevVol) &&
        bVol > 0 &&
        prevVol > 0 &&
        prevClose > 0 &&
        bMa10 !== null
      )
    )
      continue;

    let sum5 = 0;
    let valid5 = true;
    for (let j = bIdx - 5; j < bIdx; j++) {
      const v = Number(causalBars[j].volume_shares);
      if (!(Number.isFinite(v) && v > 0)) {
        valid5 = false;
        break;
      }
      sum5 += v;
    }
    const ratioPrev = bVol / prevVol;
    const ratioMa5 = valid5 ? bVol / (sum5 / 5) : 0;
    const breakoutReturnPct = (bClose / prevClose - 1) * 100;
    const isBreakoutBar =
      bClose > bOpen &&
      breakoutReturnPct >= 3.5 - 1e-9 &&
      (ratioPrev >= 1.8 - 1e-9 || ratioMa5 >= 2.0 - 1e-9) &&
      bClose >= bMa10;
    if (!isBreakoutBar) continue;

    const shrinkVsBreakout = todayVol / bVol;
    const actuallyPulledBack =
      todayClose < bClose || todayLow <= bClose;
    const pulledBackQuietly =
      shrinkVsBreakout <= 0.78 + 1e-9 &&
      actuallyPulledBack &&
      todayClose < bHigh &&
      todayClose >= bLow * 0.99 &&
      todayClose >= todayMa10 * 0.995;
    if (pulledBackQuietly) {
      return {
        matched: true,
        breakoutDate: bBar.date,
        daysSince,
        shrinkVsBreakout,
        breakoutReturnPct,
      };
    }
  }

  return {
    matched: false,
    breakoutDate: null,
    daysSince: null,
    shrinkVsBreakout: null,
    breakoutReturnPct: null,
  };
}

export function computeLinearGridComparison(
  ruler: SpaceRuler,
  ks: readonly number[],
): {
  readonly lines: readonly LinearComparisonLine[];
  readonly maxAbsDiffPct: number | null;
} {
  const step = ruler.H - ruler.L;
  const lines: LinearComparisonLine[] = [];
  for (const k of ks) {
    const logPrice = boundaryAt(ruler, k);
    const linearPrice = ruler.H - k * step;
    if (
      !(
        Number.isFinite(logPrice) &&
        logPrice > 0 &&
        Number.isFinite(linearPrice) &&
        linearPrice > 0
      )
    )
      continue;
    const diffPct = (linearPrice / logPrice - 1) * 100;
    if (!Number.isFinite(diffPct)) continue;
    lines.push({
      k,
      logPrice,
      linearPrice,
      diffPct,
    });
  }
  const maxAbsDiffPct = lines.length
    ? Math.max(...lines.map((l) => Math.abs(l.diffPct)))
    : null;
  return { lines, maxAbsDiffPct };
}

export function classifyTurnover(
  raw: string | undefined,
): { pct: number | null; tier: TechnicalSnapshot['turnoverTier'] } {
  if (raw === undefined || raw.trim() === '')
    return { pct: null, tier: 'UNKNOWN' };
  const pct = Number(raw);
  if (!Number.isFinite(pct) || pct < 0) return { pct: null, tier: 'UNKNOWN' };
  if (pct >= 3) return { pct, tier: 'ACTIVE' };
  if (pct < 1) return { pct, tier: 'DEAD' };
  return { pct, tier: 'NORMAL' };
}

export function computeTechnicalSnapshot(
  history: readonly VideoBar[],
  selectedDate: string,
): TechnicalSnapshot {
  const causal = sliceCausalBars(history, selectedDate);
  const lastIdx = causal.length - 1;
  if (lastIdx < 0) {
    return {
      date: selectedDate,
      ma5: null,
      ma10: null,
      ma20: null,
      boll: null,
      boll3xBreakout: false,
      trendline: null,
      pullback: {
        matched: false,
        breakoutDate: null,
        daysSince: null,
        shrinkVsBreakout: null,
        breakoutReturnPct: null,
      },
      turnoverPct: null,
      turnoverTier: 'UNKNOWN',
    };
  }
  const ma5 = computeMaSeries(causal, 5)[lastIdx];
  const ma10 = computeMaSeries(causal, 10)[lastIdx];
  const ma20 = computeMaSeries(causal, 20)[lastIdx];
  const boll = computeBollSeries(causal, 20, 2)[lastIdx];
  const today = causal[lastIdx];
  const prev = lastIdx > 0 ? causal[lastIdx - 1] : null;
  const vol = Number(today.volume_shares);
  const prevVol = prev ? Number(prev.volume_shares) : 0;
  const boll3xBreakout =
    boll !== null &&
    Number(today.close) > boll.upper &&
    vol > 0 &&
    prevVol > 0 &&
    vol / prevVol >= 3;
  const trendline = detectBearishShadowTrendline(causal);
  const pullback = detectBreakoutPullback(causal);
  const turnover = classifyTurnover(today.turnover_percent);
  return {
    date: today.date,
    ma5,
    ma10,
    ma20,
    boll,
    boll3xBreakout,
    trendline,
    pullback,
    turnoverPct: turnover.pct,
    turnoverTier: turnover.tier,
  };
}
