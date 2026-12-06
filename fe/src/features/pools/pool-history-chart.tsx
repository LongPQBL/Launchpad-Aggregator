'use client';

import { createTimeAxisFormatter, formatCrosshairTime, formatHoverTimestamp, localTimezoneOffsetLabel } from '@/features/chart/time-axis';
import { AreaSeries, HistogramSeries, LineType, createChart, type IChartApi, type ISeriesApi, type MouseEventParams, type SeriesType, type Time, type UTCTimestamp } from 'lightweight-charts';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { PoolDayHistory } from '@/api/client';
import { formatUsdCompact } from '@/api/format';
import { ChartBarHighlight, ChartDimAfter, ChartLeftFade, ChartLiveDot, DOTTED_BACKGROUND_STYLE, readChartThemeColors } from '@/components/chart-decor';
import { RollingText } from '@/components/percent-change';

export type HistoryMetric = 'volume' | 'tvl';

const FALLBACK_GREEN = '#22c55e';
// Lightweight Charts rejects values whose absolute magnitude exceeds 90071992547409.91 (~9e13).
const MAX_HISTORY_CHART_VALUE = 9e13;
// Target bar budget so Volume histograms cover 100% of the active time window (exact Uniswap parity)
// at readable bar widths instead of scrolling 80% of the claimed period off-screen.
export const MIN_VISIBLE_VOLUME_BARS = 24;
export const MAX_VISIBLE_VOLUME_BARS = 60;
const RIGHT_PADDING_BARS = 0.5;
const DAY_SECONDS = 86_400;
const FOUR_HOURS_SECONDS = 14_400;

export function isPlottableHistoryValue(raw: string | null): raw is string {
  if (raw === null || raw.trim() === '') return false;
  const numeric = Number(raw);
  return Number.isFinite(numeric) && Math.abs(numeric) <= MAX_HISTORY_CHART_VALUE;
}

/** Volume and TVL are never negative; the crosshair can sit below the baseline, where it would otherwise read "$-0.00". */
export function formatUsdAxis(value: number): string {
  // Below half a cent is zero on this axis (the zero baseline can carry float noise like 1.4e-16).
  // Strip redundant `.0` before compact suffixes (`$800.0K` -> `$800K`, `$1.0M` -> `$1M`) so right-axis ticks stay crisp and never clip.
  return formatUsdCompact(String(value < 0.005 ? 0 : value), 2).replace(/\.0([KMBT])$/, '$1');
}

interface AutoscaleRange { priceRange: { minValue: number; maxValue: number }; margins?: { above: number; below: number } }

/** TVL is a stock, so its axis starts at 0 like Uniswap's: the area fills the chart and small moves are not exaggerated. */
export function withZeroBaseline(range: AutoscaleRange | null): AutoscaleRange | null {
  if (range === null) return range;
  const { minValue, maxValue } = range.priceRange;
  if (maxValue <= 0) return range;
  return { ...range, priceRange: { minValue: Math.min(0, minValue), maxValue } };
}

function valueOf(item: PoolDayHistory, metric: HistoryMetric): string | null {
  return metric === 'volume' ? item.volumeUsd : item.tvlUsd;
}

// Total of the buckets that have a value, plus how many do not (the total is then a minimum). Null when no bucket has a value.
export function windowTotal(items: readonly PoolDayHistory[]): { total: string; missing: number } | null {
  let total = 0;
  let known = 0;
  for (const item of items) {
    if (!isPlottableHistoryValue(item.volumeUsd)) continue;
    total += Number(item.volumeUsd);
    known += 1;
  }
  return known === 0 || !Number.isFinite(total) ? null : { total: String(total), missing: items.length - known };
}

export function latestTvl(items: readonly PoolDayHistory[]): PoolDayHistory | null {
  for (let index = items.length - 1; index >= 0; index -= 1) if (isPlottableHistoryValue(items[index]!.tvlUsd)) return items[index]!;
  return null;
}

/**
 * Formats a bucket timestamp in the viewer's local timezone (or UTC calendar day for daily bars),
 * matching the chart's X-axis ticks and bottom crosshair pill so top readout and axis never disagree.
 */
export function formatBucketTime(time: number, intervalSeconds: number): string {
  return formatHoverTimestamp(time, intervalSeconds);
}

export function windowLabel(seconds: number): string {
  const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? '' : 's'}`;
  if (seconds >= DAY_SECONDS) return plural(Math.round(seconds / DAY_SECONDS), 'day');
  if (seconds >= 3_600) return plural(Math.round(seconds / 3_600), 'hour');
  return plural(Math.round(seconds / 60), 'minute');
}

function stepOf(items: readonly PoolDayHistory[], intervalSeconds?: number): number {
  if (intervalSeconds) return intervalSeconds;
  return items.length > 1 ? items[1]!.day - items[0]!.day : DAY_SECONDS;
}

/**
 * Aggregates high-granularity Volume series (`> 60` buckets, e.g. 288×5m for `1D`, 168×1h for `7D`,
 * 120×1m for `2H`, 365×1d for `1Y`) into clean human-aligned full-window bars (`24–54` bars) so
 * 100% of the claimed time window is visible on screen at once and bar sums reconcile with the header total.
 */
export function aggregateVolumeBuckets(
  items: readonly PoolDayHistory[],
  intervalSeconds: number,
  maxBars = MAX_VISIBLE_VOLUME_BARS,
): { items: PoolDayHistory[]; step: number } {
  if (items.length <= maxBars || intervalSeconds <= 0) return { items: [...items], step: intervalSeconds };
  // Prefer clean human-aligned bucket multiples (e.g. 12×5m = 1H -> 24 hourly bars for 1D; 5×1m = 5m -> 24 bars for 2H;
  // 6×1h = 6H -> 28 bars for 7D; 6×4h = 1D -> 30 daily bars for 30D; 7×1d = 1W -> 53 weekly bars for 1Y).
  const targetMax = Math.min(maxBars, 54);
  const candidates = intervalSeconds === 300 && items.length >= 240
    ? [12, 6, 4, 3, 2]
    : [2, 3, 4, 5, 6, 7, 12, 24];
  const groupSize = candidates.find((g) => Math.ceil(items.length / g) <= targetMax)
    ?? Math.ceil(items.length / targetMax);
  if (groupSize < 2) return { items: [...items], step: intervalSeconds };
  const merged: PoolDayHistory[] = [];
  for (let i = 0; i < items.length; i += groupSize) {
    const chunk = items.slice(i, i + groupSize);
    let volumeSum = 0;
    let knownCount = 0;
    let tradeSum = 0;
    let lastTvl: string | null = null;
    for (const bucket of chunk) {
      tradeSum += bucket.tradeCount;
      if (isPlottableHistoryValue(bucket.volumeUsd)) {
        volumeSum += Number(bucket.volumeUsd);
        knownCount += 1;
      }
      if (isPlottableHistoryValue(bucket.tvlUsd)) lastTvl = bucket.tvlUsd;
    }
    const volumeUsd = knownCount > 0 && Number.isFinite(volumeSum) && Math.abs(volumeSum) <= MAX_HISTORY_CHART_VALUE
      ? String(volumeSum)
      : null;
    merged.push({
      day: chunk[0]!.day,
      tradeCount: tradeSum,
      volumeUsd,
      tvlUsd: lastTvl,
    });
  }
  return { items: merged, step: intervalSeconds * groupSize };
}

export interface ContinuousTvlPoint {
  time: UTCTimestamp;
  value?: number;
}

export interface ResolvedHistoryItem extends PoolDayHistory {
  /** True timestamp when a carried-forward TVL snapshot was originally captured. */
  snapshotDay?: number;
}

/**
 * Builds a continuous Uniswap-style TVL area series:
 * - Filters non-plottable values (`> 9e13`, `NaN`) fail-closed so Lightweight Charts never crashes.
 * - Drops excessive leading null buckets before the first recorded snapshot (keeping up to 2 slots
 *   of breathing room so a 2-day pool on a 1Y tab isn't crushed into a 2-pixel sliver).
 * - Carries forward the latest recorded TVL snapshot across intermediate null buckets (e.g. hourly
 *   snapshots plotted on 1m / 5m / 1D sub-hourly buckets) so `AreaSeries` renders one unbroken
 *   area curve, while preserving `snapshotDay` so hover readouts stay honest about capture time
 *   and anchoring `latestPoint` on the last verified real snapshot when trailing buckets are unvalued.
 */
export function buildContinuousTvlSeries(items: readonly PoolDayHistory[]): {
  points: ContinuousTvlPoint[];
  resolvedByTime: Map<number, ResolvedHistoryItem>;
  latestPoint: { time: number; value: number } | null;
} {
  const firstValid = items.findIndex((item) => isPlottableHistoryValue(item.tvlUsd));
  if (firstValid === -1) return { points: [], resolvedByTime: new Map(), latestPoint: null };
  const sliceStart = Math.max(0, firstValid - 2);
  const points: ContinuousTvlPoint[] = [];
  const resolvedByTime = new Map<number, ResolvedHistoryItem>();
  let lastTvl: string | null = null;
  let lastSnapshotDay: number | undefined;
  let latestPoint: { time: number; value: number } | null = null;
  let valuePointCount = 0;
  let lastItem: PoolDayHistory | null = null;
  for (let i = sliceStart; i < items.length; i++) {
    const item = items[i]!;
    if (isPlottableHistoryValue(item.tvlUsd)) {
      lastTvl = item.tvlUsd;
      lastSnapshotDay = item.day;
      lastItem = item;
      const numeric = Number(item.tvlUsd);
      points.push({ time: item.day as UTCTimestamp, value: numeric });
      resolvedByTime.set(item.day, { ...item, snapshotDay: item.day });
      latestPoint = { time: item.day, value: numeric };
      valuePointCount += 1;
    } else if (lastTvl !== null) {
      const numeric = Number(lastTvl);
      lastItem = item;
      points.push({ time: item.day as UTCTimestamp, value: numeric });
      resolvedByTime.set(item.day, { ...item, tvlUsd: lastTvl, snapshotDay: lastSnapshotDay });
      // Keep the pulsing dot pinned to the rightmost tip of the drawn line (while `caption` and
      // `snapshotDay` still report the exact real snapshot timestamp).
      latestPoint = { time: item.day, value: numeric };
      valuePointCount += 1;
    } else {
      points.push({ time: item.day as UTCTimestamp });
      resolvedByTime.set(item.day, item);
    }
  }
  // Avoid Lightweight Charts' 1-point AreaSeries centered plateau (`[x - barWidth/2, x + barWidth/2]`)
  // which puts the live dot in the middle of the drawn segment.
  if (valuePointCount === 1 && latestPoint && lastTvl !== null && lastItem) {
    const endTime = latestPoint.time + 1;
    points.push({ time: endTime as UTCTimestamp, value: latestPoint.value });
    resolvedByTime.set(endTime, { ...lastItem, day: endTime, tvlUsd: lastTvl, snapshotDay: lastSnapshotDay });
    latestPoint = { time: endTime, value: latestPoint.value };
  }
  return { points, resolvedByTime, latestPoint };
}

// Volume bars and TVL area for one launch or pool over the selected range. For Volume, a bucket with no value
// is a gap in the histogram and reads "Unavailable" on hover — never a fake $0. For TVL, snapshots carry forward
// cleanly from the first observed snapshot so hourly snapshots stay readable on fine time ranges.
export function PoolHistoryChart({ items, complete, metric, intervalSeconds, loading = false, error = false, headerClassName = 'text-2xl', leading, trailing, allPools = false, unvaluedPools = 0 }: {
  items: readonly PoolDayHistory[]; complete: boolean; metric: HistoryMetric; intervalSeconds?: number; loading?: boolean; error?: boolean; headerClassName?: string;
  /** Left of the bottom row (the range tabs); `trailing` is its right side (the chart-type tabs). */
  leading?: ReactNode; trailing?: ReactNode;
  /** The series covers every pool holding a token (the token page) rather than one pool. */
  allPools?: boolean;
  /** Pools left out of an all-pools series because they have no USD price. */
  unvaluedPools?: number;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const seriesRef = useRef<ISeriesApi<'Histogram'> | ISeriesApi<'Area'> | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const [hovered, setHovered] = useState<ResolvedHistoryItem | null>(null);
  const [chartApi, setChartApi] = useState<IChartApi | null>(null);
  const [seriesApi, setSeriesApi] = useState<ISeriesApi<SeriesType> | null>(null);
  const [hoverX, setHoverX] = useState<number | null>(null);
  const [bar, setBar] = useState<{ x: number; width: number } | null>(null);
  const rawStep = stepOf(items, intervalSeconds);
  const volumeSeries = useMemo(
    () => (metric === 'volume' ? aggregateVolumeBuckets(items, rawStep) : null),
    [items, metric, rawStep],
  );
  const step = metric === 'volume' && volumeSeries ? volumeSeries.step : rawStep;
  const tvlSeries = useMemo(() => (metric === 'tvl' ? buildContinuousTvlSeries(items) : null), [items, metric]);
  const byTime = useMemo(
    () => (metric === 'tvl' && tvlSeries
      ? tvlSeries.resolvedByTime
      : new Map((volumeSeries?.items ?? items).map((item) => [item.day, item as ResolvedHistoryItem]))),
    [items, metric, tvlSeries, volumeSeries],
  );
  const byTimeRef = useRef(byTime);
  useEffect(() => { byTimeRef.current = byTime; }, [byTime]);
  // Trades exist but none could be valued in USD (no price for the tokens): the volume is unknown, and a flat $0 line would claim otherwise.
  const volumeUnpriced = metric === 'volume' && items.some((item) => item.volumeUsd === null && item.tradeCount > 0)
    && items.every((item) => item.volumeUsd === null || Number(item.volumeUsd) === 0);
  const hasAny = items.some((item) => isPlottableHistoryValue(valueOf(item, metric))) && !volumeUnpriced;
  const showChart = hasAny && !loading && !error;

  // One chart per metric: a histogram for Volume, an area for TVL.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const theme = readChartThemeColors(container);
    const green = theme.success || FALLBACK_GREEN;
    const chart = createChart(container, {
      autoSize: true,
      layout: { attributionLogo: true, background: { color: 'transparent' }, textColor: theme.axisText },
      grid: { vertLines: { visible: false }, horzLines: { visible: false } },
      // Area charts are scrubbed with a vertical line and a dot on the line; Volume is read from the highlighted bar alone.
      crosshair: metric === 'tvl'
        ? { horzLine: { visible: false, labelVisible: false } }
        : { vertLine: { visible: false, labelVisible: false }, horzLine: { visible: false, labelVisible: false } },
      // Volume bars sit flush on the $0 X-axis (Uniswap style); TVL keeps minimal bottom cushion.
      // `minimumWidth: 64` prevents wide compact ticks (`$800K`) from touching the right container edge on mobile/desktop.
      rightPriceScale: { borderColor: theme.axisBorder, minimumWidth: 64, scaleMargins: metric === 'volume' ? { top: 0.18, bottom: 0 } : { top: 0.15, bottom: 0.02 } },
      timeScale: {
        borderColor: theme.axisBorder,
        borderVisible: true,
        ticksVisible: true,
        minimumHeight: 28,
        minBarSpacing: 0.2,
        timeVisible: step < FOUR_HOURS_SECONDS,
        secondsVisible: false,
        tickMarkFormatter: createTimeAxisFormatter(step),
      },
      localization: { priceFormatter: (value: number) => formatUsdAxis(value), timeFormatter: (time: Time) => formatCrosshairTime(time, step) },
    });
    const series = metric === 'volume'
      ? chart.addSeries(HistogramSeries, { color: green, lastValueVisible: false, priceLineVisible: false, priceFormat: { type: 'custom', formatter: (value: number) => formatUsdAxis(value), minMove: 0.01 } })
      : chart.addSeries(AreaSeries, { lineColor: green, topColor: `${green}45`, bottomColor: `${green}00`, lineWidth: 2, lineType: LineType.Simple,
        lastValueVisible: false, priceLineVisible: false,
        crosshairMarkerRadius: 5, crosshairMarkerBorderColor: theme.background, crosshairMarkerBackgroundColor: green,
        autoscaleInfoProvider: (original: () => AutoscaleRange | null) => withZeroBaseline(original()),
        priceFormat: { type: 'custom', formatter: (value: number) => formatUsdAxis(value), minMove: 0.01 } });
    chartRef.current = chart;
    seriesRef.current = series;
    setChartApi(chart);
    setSeriesApi(series);
    const observer = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
        const nextTheme = readChartThemeColors(container);
        chart.applyOptions({
          layout: { textColor: nextTheme.axisText },
          rightPriceScale: { borderColor: nextTheme.axisBorder },
          timeScale: { borderColor: nextTheme.axisBorder },
        });
        if (metric === 'tvl' && 'applyOptions' in series) {
          (series as ISeriesApi<'Area'>).applyOptions?.({ crosshairMarkerBorderColor: nextTheme.background } as never);
        }
      })
      : null;
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    const onMove = (param: MouseEventParams<Time>) => {
      setHoverX(param.point?.x ?? null);
      if (metric === 'volume' && param.time !== undefined) {
        const ts = chart.timeScale();
        const center = ts.timeToCoordinate(param.time);
        const next = ts.timeToCoordinate((Number(param.time) + step) as UTCTimestamp);
        const prev = next === null ? ts.timeToCoordinate((Number(param.time) - step) as UTCTimestamp) : null;
        const neighbor = next ?? prev;
        const fallbackSpacing = typeof ts.options === 'function' ? ts.options().barSpacing : 10;
        const width = center !== null
          ? (neighbor !== null ? Math.max(4, Math.abs(neighbor - center)) : Math.max(4, fallbackSpacing))
          : null;
        setBar(center !== null && width !== null ? { x: center, width } : null);
      } else setBar(null);
      setHovered(param.time === undefined ? null : byTimeRef.current.get(Number(param.time)) ?? null);
    };
    chart.subscribeCrosshairMove(onMove);
    return () => {
      observer?.disconnect();
      chart.unsubscribeCrosshairMove(onMove);
      chart.remove();
      setChartApi(null);
      setSeriesApi(null);
      chartRef.current = null;
      seriesRef.current = null;
    };
  }, [metric, step]);

  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    const timeScale = chartRef.current?.timeScale();
    if (metric === 'tvl') {
      const points = tvlSeries?.points ?? [];
      (series as ISeriesApi<'Area'>).setData(points as never);
      if (points.length > 0 && timeScale?.setVisibleLogicalRange) {
        // Leave left & right breathing room so neither the leftmost nor rightmost X-axis tick (`22:00`) clips against the border.
        const leftPad = Math.max(1, Math.round(points.length * 0.03));
        const rightPad = Math.max(2, Math.round(points.length * 0.05));
        timeScale.setVisibleLogicalRange({ from: -leftPad, to: points.length - 1 + rightPad });
      } else {
        timeScale?.fitContent();
      }
      return;
    }
    const displayItems = volumeSeries?.items ?? items;
    const points = displayItems.map((item) => {
      const raw = valueOf(item, metric);
      return !isPlottableHistoryValue(raw) ? { time: item.day as UTCTimestamp } : { time: item.day as UTCTimestamp, value: Number(raw) };
    });
    (series as ISeriesApi<'Histogram'>).setData(points);
    // Frame 100% of the aggregated full-window Volume bars (exact Uniswap parity) so the bars
    // shown on screen always visually reconcile with the window total in the header.
    if (points.length > 0 && timeScale?.setVisibleLogicalRange) {
      timeScale.setVisibleLogicalRange({ from: -0.75, to: points.length - 1 + RIGHT_PADDING_BARS });
    } else {
      timeScale?.fitContent();
    }
  }, [items, metric, step, tvlSeries, volumeSeries]);

  const label = metric === 'volume' ? 'Volume' : 'TVL';
  const total = metric === 'volume' ? windowTotal(items) : null;
  const latest = metric === 'tvl' ? latestTvl(items) : null;
  const figure = hovered ? valueOf(hovered, metric) : metric === 'volume' ? total?.total ?? null : latest?.tvlUsd ?? null;
  const partial = !hovered && total !== null && total.missing > 0;
  const tzLabel = step >= DAY_SECONDS ? 'UTC' : localTimezoneOffsetLabel();
  const hoverSnapshotSuffix = hovered && metric === 'tvl' && hovered.snapshotDay !== undefined && hovered.snapshotDay !== hovered.day
    ? ` (snapshot ${formatBucketTime(hovered.snapshotDay, rawStep)})`
    : '';
  const caption = hovered
    ? `${formatBucketTime(hovered.day, step)}${hoverSnapshotSuffix}`
    : metric === 'volume'
      ? `Total, last ${windowLabel(items.length * rawStep)}${partial ? ` · ${total.missing} of ${items.length} buckets unavailable` : ''}`
      : latest ? `Latest, ${formatBucketTime(latest.day, rawStep)}` : 'No snapshot in this range';

  return (
    <section aria-label="Pool history">
      <div className="mb-2 min-h-20" data-testid="pool-history-readout">
        {!loading && !error && items.length > 0 && <>
          <p className={headerClassName}>
            {figure === null ? 'Unavailable' : <RollingText key={metric} text={`${formatUsdCompact(figure, 2)}${partial ? '+' : ''}`} value={figure} flash={hovered === null} />}
          </p>
          <p className="text-sm text-muted-foreground" suppressHydrationWarning>
            {label} · {caption} <span className="text-xs">{tzLabel}</span>
          </p>
        </>}
      </div>
      {loading && <div role="status" aria-label="Loading history" className="h-80 w-full animate-pulse rounded-lg bg-muted" />}
      {error && <p role="alert" className="flex h-80 items-center justify-center text-sm text-muted-foreground">Could not load this history.</p>}
      {!loading && !error && !hasAny && (
        <p role="status" className="flex h-80 items-center justify-center text-center text-sm text-muted-foreground">
          {metric === 'tvl' ? `No TVL history recorded for ${allPools ? 'this token\'s pools' : 'this pool'} in this range.` : (volumeUnpriced ? 'Volume is unavailable: these trades have no USD price.' : 'Volume history is unavailable.')}
        </p>
      )}
      <div className={showChart ? 'relative overflow-hidden rounded-lg border border-border/60' : 'hidden'} onMouseLeave={() => { setHovered(null); setHoverX(null); setBar(null); }}>
        <div ref={containerRef} role="img" aria-label={`${label} over the last ${windowLabel(items.length * rawStep)}`} data-testid="history-chart-container"
          className="h-80 w-full" style={DOTTED_BACKGROUND_STYLE} />
        <ChartLeftFade />
        {metric === 'tvl' && <ChartDimAfter x={hoverX} />}
        {metric === 'volume' && <ChartBarHighlight x={bar?.x ?? null} width={bar?.width ?? 0} />}
        <ChartLiveDot chart={chartApi} series={seriesApi}
          point={metric === 'tvl' && showChart ? tvlSeries?.latestPoint ?? null : null} />
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">{leading ?? <span />}{trailing}</div>
      {!complete && <p className="mt-2 text-xs text-muted-foreground">{allPools ? 'Some pools are still being indexed' : 'This pool is still being indexed'}, so earlier days may be incomplete.</p>}
      {unvaluedPools > 0 && <p className="mt-2 text-xs text-muted-foreground">Excludes {unvaluedPools} {unvaluedPools === 1 ? 'pool' : 'pools'} without a USD price.</p>}
    </section>
  );
}
