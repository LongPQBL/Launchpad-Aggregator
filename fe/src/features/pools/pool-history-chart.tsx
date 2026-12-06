'use client';

import { formatCrosshairTime, formatTimeAxisTick } from '@/features/chart/time-axis';
import { AreaSeries, HistogramSeries, LineType, createChart, type IChartApi, type ISeriesApi, type MouseEventParams, type SeriesType, type Time, type UTCTimestamp } from 'lightweight-charts';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { PoolDayHistory } from '@/api/client';
import { formatUsdCompact } from '@/api/format';
import { ChartBarHighlight, ChartDimAfter, ChartLeftFade, ChartLiveDot, DOTTED_BACKGROUND_STYLE, readChartThemeColors } from '@/components/chart-decor';
import { RollingText } from '@/components/percent-change';

export type HistoryMetric = 'volume' | 'tvl';

const FALLBACK_GREEN = '#22c55e';
// How many volume bars are in view: wide enough to see, whatever the tab's bar size (see the effect that sets the visible range).
export const MIN_VISIBLE_VOLUME_BARS = 24;
export const MAX_VISIBLE_VOLUME_BARS = 60;
const RIGHT_PADDING_BARS = 0.5;

/** Volume and TVL are never negative; the crosshair can sit below the baseline, where it would otherwise read "$-0.00". */
export function formatUsdAxis(value: number): string {
  // Below half a cent is zero on this axis (the zero baseline can carry float noise like 1.4e-16).
  return formatUsdCompact(String(value < 0.005 ? 0 : value), 2);
}

interface AutoscaleRange { priceRange: { minValue: number; maxValue: number }; margins?: { above: number; below: number } }

/** TVL is a stock, so its axis starts at 0 like Uniswap's: the area fills the chart and small moves are not exaggerated. */
export function withZeroBaseline(range: AutoscaleRange | null): AutoscaleRange | null {
  if (range === null) return range;
  const { minValue, maxValue } = range.priceRange;
  if (maxValue <= 0) return range;
  return { ...range, priceRange: { minValue: Math.min(0, minValue), maxValue } };
}
const DAY_SECONDS = 86_400;

function valueOf(item: PoolDayHistory, metric: HistoryMetric): string | null {
  return metric === 'volume' ? item.volumeUsd : item.tvlUsd;
}

// Total of the buckets that have a value, plus how many do not (the total is then a minimum). Null when no bucket has a value.
export function windowTotal(items: readonly PoolDayHistory[]): { total: string; missing: number } | null {
  let total = 0;
  let known = 0;
  for (const item of items) {
    if (item.volumeUsd === null) continue;
    total += Number(item.volumeUsd);
    known += 1;
  }
  return known === 0 || !Number.isFinite(total) ? null : { total: String(total), missing: items.length - known };
}

export function latestTvl(items: readonly PoolDayHistory[]): PoolDayHistory | null {
  for (let index = items.length - 1; index >= 0; index -= 1) if (items[index]!.tvlUsd !== null) return items[index]!;
  return null;
}

// UTC, like the chart's own time axis.
export function formatBucketTime(time: number, intervalSeconds: number): string {
  return intervalSeconds >= DAY_SECONDS
    ? new Date(time * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
    : new Date(time * 1000).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' });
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

// Volume bars and TVL area for one launch or pool over the selected range. A bucket with no value is a gap in the
// series and reads "Unavailable" on hover — never a zero-height bar, which would claim a real $0.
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
  const [hovered, setHovered] = useState<PoolDayHistory | null>(null);
  const [chartApi, setChartApi] = useState<IChartApi | null>(null);
  const [seriesApi, setSeriesApi] = useState<ISeriesApi<SeriesType> | null>(null);
  const [hoverX, setHoverX] = useState<number | null>(null);
  const [bar, setBar] = useState<{ x: number; width: number } | null>(null);
  const step = stepOf(items, intervalSeconds);
  const byTime = useMemo(() => new Map(items.map((item) => [item.day, item])), [items]);
  const byTimeRef = useRef(byTime);
  useEffect(() => { byTimeRef.current = byTime; }, [byTime]);
  // Trades exist but none could be valued in USD (no price for the tokens): the volume is unknown, and a flat $0 line would claim otherwise.
  const volumeUnpriced = metric === 'volume' && items.some((item) => item.volumeUsd === null && item.tradeCount > 0)
    && items.every((item) => item.volumeUsd === null || Number(item.volumeUsd) === 0);
  const hasAny = items.some((item) => valueOf(item, metric) !== null) && !volumeUnpriced;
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
      // Area charts are scrubbed with a vertical line and a dot on the line; bars keep the full crosshair.
      // Volume is read from the highlighted bar alone, so its crosshair lines are hidden.
      crosshair: metric === 'tvl'
        ? { horzLine: { visible: false, labelVisible: false } }
        : { vertLine: { visible: false, labelVisible: false }, horzLine: { visible: false, labelVisible: false } },
      rightPriceScale: { borderColor: theme.axisBorder, scaleMargins: { top: 0.15, bottom: 0.12 } },
      timeScale: { borderColor: theme.axisBorder, timeVisible: step < DAY_SECONDS, secondsVisible: false, uniformDistribution: true, tickMarkFormatter: formatTimeAxisTick },
      localization: { priceFormatter: (value: number) => formatUsdAxis(value), timeFormatter: formatCrosshairTime },
    });
    const series = metric === 'volume'
      ? chart.addSeries(HistogramSeries, { color: green, lastValueVisible: false, priceLineVisible: false, priceFormat: { type: 'custom', formatter: (value: number) => formatUsdAxis(value), minMove: 0.01 } })
      : chart.addSeries(AreaSeries, { lineColor: green, topColor: `${green}59`, bottomColor: `${green}00`, lineWidth: 2, lineType: LineType.Curved,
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
      })
      : null;
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    const onMove = (param: MouseEventParams<Time>) => {
      setHoverX(param.point?.x ?? null);
      if (metric === 'volume' && param.time !== undefined) {
        const center = chart.timeScale().timeToCoordinate(param.time);
        const next = chart.timeScale().timeToCoordinate((Number(param.time) + step) as UTCTimestamp);
        setBar(center !== null && next !== null ? { x: center, width: Math.max(4, Math.abs(next - center)) } : null);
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
    const points = items.map((item) => {
      const raw = valueOf(item, metric);
      return raw === null ? { time: item.day as UTCTimestamp } : { time: item.day as UTCTimestamp, value: Number(raw) };
    });
    (series as ISeriesApi<'Histogram'>).setData(points);
    const timeScale = chartRef.current?.timeScale();
    if (metric === 'volume') {
      // A tab fixes the number of bars (168 hourly ones is a week), so fitting them all squeezes each bar to a few pixels, and most tokens have trades in only
      // the last few of them. Show the stretch that has data, at least MIN and at most MAX bars wide enough to read; older bars are still there to scroll to.
      const firstWithValue = points.findIndex((point) => 'value' in point);
      const dataBars = firstWithValue === -1 ? 0 : points.length - firstWithValue;
      const visible = Math.min(points.length, Math.min(MAX_VISIBLE_VOLUME_BARS, Math.max(MIN_VISIBLE_VOLUME_BARS, dataBars + 2)));
      timeScale?.setVisibleLogicalRange({ from: points.length - visible, to: points.length - 1 + RIGHT_PADDING_BARS });
    } else timeScale?.fitContent();
  }, [items, metric, step]);

  const label = metric === 'volume' ? 'Volume' : 'TVL';
  const total = metric === 'volume' ? windowTotal(items) : null;
  const latest = metric === 'tvl' ? latestTvl(items) : null;
  const figure = hovered ? valueOf(hovered, metric) : metric === 'volume' ? total?.total ?? null : latest?.tvlUsd ?? null;
  const partial = !hovered && total !== null && total.missing > 0;
  const caption = hovered
    ? formatBucketTime(hovered.day, step)
    : metric === 'volume'
      ? `Total, last ${windowLabel(items.length * step)}${partial ? ` · ${total.missing} of ${items.length} buckets unavailable` : ''}`
      : latest ? `Latest, ${formatBucketTime(latest.day, step)}` : 'No snapshot in this range';

  return (
    <section aria-label="Pool history">
      <div className="mb-2 min-h-20" data-testid="pool-history-readout">
        {!loading && !error && items.length > 0 && <>
          <p className={headerClassName}>
            {figure === null ? 'Unavailable' : <RollingText text={`${formatUsdCompact(figure, 2)}${partial ? '+' : ''}`} value={figure} flash />}
          </p>
          <p className="text-sm text-muted-foreground">{label} · {caption} <span className="text-xs">UTC</span></p>
        </>}
      </div>
      {loading && <div role="status" aria-label="Loading history" className="h-80 w-full animate-pulse rounded-lg bg-muted" />}
      {error && <p role="alert" className="flex h-80 items-center justify-center text-sm text-muted-foreground">Could not load this history.</p>}
      {!loading && !error && !hasAny && (
        <p role="status" className="flex h-80 items-center justify-center text-center text-sm text-muted-foreground">
          {metric === 'tvl' ? `No TVL history recorded for ${allPools ? 'this token\'s pools' : 'this pool'} in this range.` : (volumeUnpriced ? 'Volume is unavailable: these trades have no USD price.' : 'Volume history is unavailable.')}
        </p>
      )}
      <div className={showChart ? 'relative' : 'hidden'} onMouseLeave={() => { setHovered(null); setHoverX(null); setBar(null); }}>
        <div ref={containerRef} role="img" aria-label={`${label} over the last ${windowLabel(items.length * step)}`} data-testid="history-chart-container"
          className="h-80 w-full" style={DOTTED_BACKGROUND_STYLE} />
        <ChartLeftFade />
        {metric === 'tvl' && <ChartDimAfter x={hoverX} />}
        {metric === 'volume' && <ChartBarHighlight x={bar?.x ?? null} width={bar?.width ?? 0} />}
        <ChartLiveDot chart={chartApi} series={seriesApi}
          point={metric === 'tvl' && showChart && latest?.tvlUsd ? { time: latest.day, value: Number(latest.tvlUsd) } : null} />
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">{leading ?? <span />}{trailing}</div>
      {!complete && <p className="mt-2 text-xs text-muted-foreground">{allPools ? 'Some pools are still being indexed' : 'This pool is still being indexed'}, so earlier days may be incomplete.</p>}
      {unvaluedPools > 0 && <p className="mt-2 text-xs text-muted-foreground">Excludes {unvaluedPools} {unvaluedPools === 1 ? 'pool' : 'pools'} without a USD price.</p>}
    </section>
  );
}
