'use client';

import {
  AreaSeries,
  CandlestickSeries,
  LineType,
  createChart,
  createSeriesMarkers,
  type CandlestickData,
  type LineData,
  type IChartApi,
  type ISeriesApi,
  type SeriesType,
  type IPriceLine,
  type ISeriesMarkersPluginApi,
  type MouseEventParams,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { getLaunchCandles, getPoolCandles, type PoolSummary } from '@/api/client';
import { computeChartPrecision, displaySymbol, isPlottableValue, toChartValue } from '@/api/format';
import { createTimeAxisFormatter, formatCrosshairTime } from '@/features/chart/time-axis';
import { DEFAULT_CHART_RANGE, parseChartRange, rangeIntervalSeconds, rangesForStyle, rangeShowsTime, rangeSlots, withWhitespace, type ChartRangeId } from '@/features/chart/ranges';
import { ChartDimAfter, ChartLeftFade, ChartLiveDot, ChartOhlcTooltip, DOTTED_BACKGROUND_STYLE, readChartThemeColors, type OhlcHover } from '@/components/chart-decor';
import { LAUNCH_CHANGED_EVENT, POOL_CHANGED_EVENT, TRADE_CREATED_EVENT } from '@/hooks/live-events';
import { useLiveFirstPage } from '@/hooks/use-live-first-page';
import { CoverageBadge } from './coverage-badge';

/** How the price is drawn: OHLC candles, or a line through each bucket's close. */
export type PriceChartStyle = 'candles' | 'line';

export interface OfficialChartCandle { bucketStart: number; open: string; high: string; low: string; close: string }

export interface ChainedCandlePoint {
  time: UTCTimestamp;
  open: number;
  high: number;
  low: number;
  close: number;
}

/**
 * Chains consecutive sparse DeFi candles so each candle opens at the previous candle's close
 * (standard TradingView / DEXScreener / Pons candlestick continuity), preserving true trade
 * highs/lows as wicks instead of drawing floating flat single-trade dashes.
 */
export function chainCandles(candles: readonly OfficialChartCandle[]): ChainedCandlePoint[] {
  const result: ChainedCandlePoint[] = [];
  for (let i = 0; i < candles.length; i++) {
    const candle = candles[i]!;
    const rawOpen = toChartValue(candle.open);
    const rawHigh = toChartValue(candle.high);
    const rawLow = toChartValue(candle.low);
    const close = toChartValue(candle.close);
    const open = i > 0 ? result[i - 1]!.close : rawOpen;
    const high = Math.max(open, rawHigh, rawLow, close);
    const low = Math.min(open, rawHigh, rawLow, close);
    result.push({ time: candle.bucketStart as UTCTimestamp, open, high, low, close });
  }
  return result;
}

export type LineSeriesPoint = { time: UTCTimestamp; value?: number };

/**
 * Builds a continuous Uniswap-style line/area series for sparse or busy markets:
 * - Defensively sorts & deduplicates input candles ascending by `bucketStart`.
 * - Pre-launch slots (a short leading margin before the first candle) stay empty whitespace so no pre-launch price is fabricated.
 * - From the first candle through `now`, quiet buckets carry forward the latest verified candle close so Lightweight Charts
 *   `AreaSeries` draws one unbroken line all the way to the pulsing live dot instead of breaking into invisible gaps.
 */
export function buildContinuousLineSeries(
  candles: readonly OfficialChartCandle[],
  range: ChartRangeId,
  nowSeconds: number,
): LineSeriesPoint[] {
  if (candles.length === 0) {
    return withWhitespace([], range, nowSeconds) as LineSeriesPoint[];
  }
  const ordered = [...new Map([...candles].sort((a, b) => a.bucketStart - b.bucketStart).map((c) => [c.bucketStart, c])).values()];
  const slots = rangeSlots(range, nowSeconds);
  const firstTime = ordered[0]!.bucketStart;
  const spacing = slots.length > 1 ? slots[1]! - slots[0]! : rangeIntervalSeconds(range);
  const leadingPadding = Math.max(4, Math.ceil(slots.length * 0.05)) * spacing;

  const leading: LineSeriesPoint[] = slots
    .filter((time) => time >= firstTime - leadingPadding && time < firstTime)
    .map((time) => ({ time: time as UTCTimestamp }));

  const activeTimes = new Set<number>();
  for (const time of slots) {
    if (time >= firstTime) activeTimes.add(time);
  }
  for (const candle of ordered) activeTimes.add(candle.bucketStart);
  const sortedTimes = [...activeTimes].sort((a, b) => a - b);

  const carried: LineSeriesPoint[] = [];
  let candleIdx = 0;
  let lastClose = toChartValue(ordered[0]!.close);
  for (const time of sortedTimes) {
    while (candleIdx < ordered.length && ordered[candleIdx]!.bucketStart <= time) {
      lastClose = toChartValue(ordered[candleIdx]!.close);
      candleIdx += 1;
    }
    carried.push({ time: time as UTCTimestamp, value: lastClose });
  }
  // Lightweight Charts renders a 1-point AreaSeries as a bar-wide horizontal plateau centered on x
  // (`[x - barWidth/2, x + barWidth/2]`), which puts the live endpoint dot in the middle of the line.
  // Expand a single active bucket into `[bucketStart (open), endTime (close)]` so the line traces
  // cleanly to the right edge and the pulsing dot always terminates the line.
  if (carried.length === 1) {
    const only = ordered[0]!;
    const openRaw = Number(only.open);
    const startVal = openRaw > 0 && Number.isFinite(openRaw) ? toChartValue(only.open) : lastClose;
    const endTime = nowSeconds > firstTime
      ? Math.min(Math.floor(nowSeconds), firstTime + spacing)
      : firstTime + 1;
    return [
      ...leading,
      { time: firstTime as UTCTimestamp, value: startVal },
      { time: endTime as UTCTimestamp, value: lastClose },
    ];
  }
  return [...leading, ...carried];
}

// The resource this chart's range tabs refetch from — a Client Component can't take a server-
// passed closure (Server Components may only pass serializable props), so this identifies the
// launch/pool by plain data and getLaunchCandles/getPoolCandles are called from inside this
// client module instead of being injected. Provide at most one; omitting both still renders the
// initial `candles` prop, just without a working range switcher.
export interface OfficialChartSource {
  launch?: { chainId: number; tokenAddress: string; /** Only this venue's candles (the bonding curve). */ venue?: 'curve' };
  pool?: Pick<PoolSummary, 'chainId' | 'protocol' | 'poolId' | 'displayedToken'>;
}

// The point the user is currently pointing at, in whichever currency the chart is actively
// showing — a caller rendering its own headline price (launch-detail.tsx, pool-chart.tsx) uses
// this to swap its static "current price" for the hovered point's close, matching how Uniswap's
// own chart header tracks the cursor. `null` means "not hovering," i.e. show the default price.
export interface OfficialChartHoverPoint { time: number; close: number; currency: 'quote' | 'usd'; range?: ChartRangeId }

// First and latest close (plus visible time bounds) of the candles currently on the chart,
// so a caller can show the accurate % change and truthful elapsed span across the visible range.
export interface OfficialChartRange { startClose: number; latestClose: number; firstTime: number; lastTime: number; range?: ChartRangeId }

export interface OfficialChartProps {
  candles: readonly OfficialChartCandle[];
  graduationTime: number | null;
  quoteSymbol: string | null;
  coverageStatus: string;
  currency?: 'quote' | 'usd';
  /** The time range shown (the server picks the candle size). Controlled by the parent when it also passes `onSelectRange`. */
  range?: ChartRangeId;
  /** The range that the server-provided `candles` prop actually represents (defaults to `range`). */
  candlesRange?: ChartRangeId;
  /** Called when the user picks a range tab, so a parent can keep other charts on the same range. */
  onSelectRange?: (range: ChartRangeId) => void;
  tokenSymbol?: string | null;
  source?: OfficialChartSource;
  // Pools have no USD candle series (getPoolCandles takes no currency param), so their chart
  // never offers a quote/USD toggle — showing one would silently fall back to quote prices under
  // a button labeled USD, which reads as real USD data.
  showCurrencyToggle?: boolean;
  onHoverPoint?: (point: OfficialChartHoverPoint | null) => void;
  onRangeChange?: (range: OfficialChartRange | null) => void;
  /** Fired only after a live SSE candle reload so the headline price moves immediately instead of waiting for router.refresh(). */
  onLiveClose?: (point: { close: string; currency: 'quote' | 'usd' } | null) => void;
  /** Rendered on the right of the range-tabs row (e.g. a Price / Volume / TVL switcher). */
  trailing?: ReactNode;
  /** Candles (default) or a line through the closes; switching keeps the zoom and data. */
  chartStyle?: PriceChartStyle;
}

export function OfficialChart({ candles, graduationTime, quoteSymbol, coverageStatus, currency = 'quote', range = DEFAULT_CHART_RANGE, candlesRange, onSelectRange, tokenSymbol, source, showCurrencyToggle = true, onHoverPoint, onRangeChange, onLiveClose, trailing, chartStyle = 'candles' }: OfficialChartProps) {
  const effectiveCandlesRange = candlesRange ?? range;
  const sourceKey = source?.launch
    ? `launch:${source.launch.chainId}:${source.launch.tokenAddress.toLowerCase()}:${source.launch.venue ?? ''}`
    : source?.pool
      ? `pool:${source.pool.chainId}:${source.pool.protocol}:${source.pool.poolId.toLowerCase()}:${source.pool.displayedToken.toLowerCase()}`
      : 'none';
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  // The same chart / series as state too, so the overlays (live dot) re-attach when the series is swapped.
  const [chartApi, setChartApi] = useState<IChartApi | null>(null);
  const [seriesApi, setSeriesApi] = useState<ISeriesApi<SeriesType> | null>(null);
  const [hoverX, setHoverX] = useState<number | null>(null);
  const [ohlcHover, setOhlcHover] = useState<OhlcHover | null>(null);
  const [chartNow, setChartNow] = useState(() => Math.floor(Date.now() / 1000));
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | ISeriesApi<'Area'> | null>(null);
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const priceLineRef = useRef<IPriceLine | null>(null);
  const requestIdRef = useRef(0);
  const cacheEpochRef = useRef(0);
  // What `chartCandles` currently shows, keyed by `sourceKey:currency:range`; the fetch effect loads whatever the tabs select next.
  const loadedKeyRef = useRef(`${sourceKey}:${currency}:${effectiveCandlesRange}`);
  const candleCacheRef = useRef(new Map<string, readonly OfficialChartCandle[]>([[`${sourceKey}:${currency}:${effectiveCandlesRange}`, candles]]));
  const fittedKeyRef = useRef<string | null>(null);
  const [activeCurrency, setActiveCurrency] = useState(currency);
  const [activeRange, setActiveRange] = useState(range);
  const [chartCandles, setChartCandles] = useState(candles);
  const [candlesOwnerKey, setCandlesOwnerKey] = useState(`${sourceKey}:${currency}:${effectiveCandlesRange}`);

  // The crosshair-move subscription below is set up once on mount (recreating the chart on every
  // render would reset the user's zoom/pan) — a ref keeps it calling the latest onHoverPoint/
  // activeCurrency instead of whatever closure existed at mount time.
  const sourceRef = useRef(source);
  useEffect(() => { sourceRef.current = source; }, [source]);
  const onHoverPointRef = useRef(onHoverPoint);
  useEffect(() => { onHoverPointRef.current = onHoverPoint; }, [onHoverPoint]);
  const onRangeChangeRef = useRef(onRangeChange);
  useEffect(() => { onRangeChangeRef.current = onRangeChange; }, [onRangeChange]);
  const onLiveCloseRef = useRef(onLiveClose);
  useEffect(() => { onLiveCloseRef.current = onLiveClose; }, [onLiveClose]);
  const onSelectRangeRef = useRef(onSelectRange);
  useEffect(() => { onSelectRangeRef.current = onSelectRange; }, [onSelectRange]);
  const activeCurrencyRef = useRef(activeCurrency);
  useEffect(() => { activeCurrencyRef.current = activeCurrency; }, [activeCurrency]);
  const activeRangeRef = useRef(activeRange);
  useEffect(() => { activeRangeRef.current = activeRange; }, [activeRange]);
  const wantedDataKey = `${sourceKey}:${activeCurrency}:${activeRange}`;
  const isDataCurrent = candlesOwnerKey === wantedDataKey || sourceKey === 'none';
  const isDataCurrentRef = useRef(isDataCurrent);
  useEffect(() => { isDataCurrentRef.current = isDataCurrent; }, [isDataCurrent]);

  // be/src/api/store.ts's listCandles returns candles newest-first (it reverses an ascending
  // query); Lightweight Charts requires strictly ascending time and throws otherwise.
  const plottableCandles = useMemo(
    () => chartCandles.filter((candle) => [candle.open, candle.high, candle.low, candle.close].every(isPlottableValue)),
    [chartCandles],
  );
  const ascendingCandles = useMemo(
    // One candle per bucket: the chart library throws on two points with the same time, which would take the whole page down.
    () => [...new Map([...plottableCandles].sort((a, b) => a.bucketStart - b.bucketStart).map((candle) => [candle.bucketStart, candle])).values()],
    [plottableCandles],
  );
  const chainedCandles = useMemo(() => chainCandles(ascendingCandles), [ascendingCandles]);
  const priceFormat = useMemo(() => computeChartPrecision(plottableCandles.map((candle) => candle.close)), [plottableCandles]);
  const formatAxisValue = useCallback(
    (value: number) => {
      const abs = Math.abs(value);
      const formatted = abs.toFixed(priceFormat.precision);
      const sign = value < 0 && Number(formatted) !== 0 ? '-' : '';
      return `${sign}${activeCurrency === 'usd' ? '$' : ''}${formatted}`;
    },
    [activeCurrency, priceFormat],
  );
  const latestCandle = ascendingCandles.at(-1);
  const firstCandle = ascendingCandles[0];
  const latestChained = chainedCandles.at(-1);
  const linePoints = useMemo(
    () => (chartStyle === 'line' && isDataCurrent ? buildContinuousLineSeries(ascendingCandles, activeRange, chartNow) : []),
    [chartStyle, isDataCurrent, ascendingCandles, activeRange, chartNow],
  );
  // Shared baseline across % change and line tone: Candles compare from the first candle's opening price
  // (matching Pons/DEXScreener); Line charts compare from the first plotted line point so the curve's
  // visual slope and headline % change always agree (including single-bucket launches expanded to open -> close).
  const firstLineValue = useMemo(
    () => linePoints.find((point) => point.value !== undefined)?.value ?? null,
    [linePoints],
  );
  const startBaseline = firstCandle
    ? (chartStyle === 'line'
        ? (firstLineValue ?? toChartValue(firstCandle.close))
        : (Number(firstCandle.open) > 0 ? toChartValue(firstCandle.open) : toChartValue(firstCandle.close)))
    : null;
  const isBearish = chartStyle === 'candles'
    ? (latestChained !== undefined && latestChained.close < latestChained.open)
    : (startBaseline !== null && latestCandle !== undefined && toChartValue(latestCandle.close) < startBaseline);
  const lineToneColor = isBearish ? '#ef5350' : '#22c55e';
  const liveDotPoint = useMemo(() => {
    if (chartStyle !== 'line' || !isDataCurrent) return null;
    const lastPoint = linePoints.at(-1);
    return lastPoint && lastPoint.value !== undefined ? { time: Number(lastPoint.time), value: lastPoint.value } : null;
  }, [chartStyle, isDataCurrent, linePoints]);

  useEffect(() => {
    if (!isDataCurrent) return;
    onRangeChangeRef.current?.(
      startBaseline !== null && firstCandle && latestCandle
        ? { startClose: startBaseline, latestClose: Number(latestCandle.close), firstTime: firstCandle.bucketStart, lastTime: latestCandle.bucketStart, range: activeRange }
        : null,
    );
  }, [isDataCurrent, startBaseline, firstCandle, latestCandle, activeRange]);

  const selectChart = useCallback((nextCurrency: 'quote' | 'usd', nextRange: ChartRangeId, updateHistory = true) => {
    setActiveCurrency(nextCurrency);
    setActiveRange(nextRange);
    setChartNow(Math.floor(Date.now() / 1000));
    onHoverPointRef.current?.(null);
    onSelectRangeRef.current?.(nextRange);

    if (updateHistory && typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('currency', nextCurrency);
      url.searchParams.set('range', nextRange);
      window.history.pushState(null, '', `${url.pathname}${url.search}${url.hash}`);
    }
  }, []);

  // Adopt new server data during render (React's "adjust state during render" pattern); a bare range change from a
  // sibling chart only moves the tab and lets the fetch effect load that range. The server-prop ref sync effect is
  // intentionally declared BEFORE the client fetch effect so fresh server props always reset `loadedKeyRef`,
  // `candleCacheRef`, and `requestIdRef` before the fetch effect checks for cache hits or missing keys.
  const [syncedProps, setSyncedProps] = useState({ candles, currency, range, sourceKey, candlesRange });
  if (syncedProps.candles !== candles || syncedProps.currency !== currency || syncedProps.sourceKey !== sourceKey || syncedProps.candlesRange !== candlesRange) {
    setSyncedProps({ candles, currency, range, sourceKey, candlesRange });
    const serverRange = candlesRange ?? range;
    if (serverRange === activeRange || syncedProps.currency !== currency || syncedProps.sourceKey !== sourceKey) {
      setActiveCurrency(currency);
      setActiveRange(serverRange);
      setChartCandles(candles);
      setCandlesOwnerKey(`${sourceKey}:${currency}:${serverRange}`);
    }
  } else if (syncedProps.range !== range) {
    setSyncedProps({ candles, currency, range, sourceKey, candlesRange });
    setActiveRange(range);
  }
  useEffect(() => {
    const serverRange = candlesRange ?? range;
    const serverKey = `${sourceKey}:${currency}:${serverRange}`;
    cacheEpochRef.current += 1;
    candleCacheRef.current = new Map([[serverKey, candles]]);
    if (serverRange === activeRange && currency === activeCurrency) {
      requestIdRef.current += 1;
      loadedKeyRef.current = serverKey;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only reset cache when server data/currency/source/candlesRange changes; a range-only change from a sibling chart must still fetch
  }, [candles, currency, sourceKey, candlesRange]);

  // Loads the candles for the selected currency/range, whether the user clicked here or a sibling chart moved the shared range.
  useEffect(() => {
    const key = `${sourceKey}:${activeCurrency}:${activeRange}`;
    if (key === loadedKeyRef.current) return;
    loadedKeyRef.current = key;
    const cached = candleCacheRef.current.get(key);
    if (cached) {
      const requestId = ++requestIdRef.current;
      void Promise.resolve(cached).then((items) => {
        if (requestId === requestIdRef.current) {
          setChartCandles(items);
          setCandlesOwnerKey(key);
        }
      });
      return;
    }
    const currentSource = sourceRef.current;
    const fetchPage = currentSource?.launch
      ? getLaunchCandles(currentSource.launch.chainId, currentSource.launch.tokenAddress, { currency: activeCurrency, range: activeRange, venue: activeCurrency === 'usd' ? undefined : currentSource.launch.venue })
      : currentSource?.pool
        ? getPoolCandles(currentSource.pool, activeRange)
        : undefined;
    if (!fetchPage) return;
    const requestId = ++requestIdRef.current;
    const epoch = cacheEpochRef.current;
    void fetchPage
      .then((page) => {
        if (epoch === cacheEpochRef.current) candleCacheRef.current.set(key, page.items);
        if (requestId === requestIdRef.current) {
          setChartCandles(page.items);
          setCandlesOwnerKey(key);
        }
      })
      .catch(() => {
        if (requestId === requestIdRef.current) {
          setChartCandles([]);
          setCandlesOwnerKey(key);
        }
      });
  }, [activeCurrency, activeRange, sourceKey]);

  // A trade (or pool swap) announced for what this chart shows reloads its candles for the range and currency on screen, so the
  // last candle moves without waiting for the page-wide refresh. A stale answer (the user switched range meanwhile) is dropped.
  const liveSelectionRef = useRef({ currency: activeCurrency, range: activeRange, sourceKey });
  useEffect(() => { liveSelectionRef.current = { currency: activeCurrency, range: activeRange, sourceKey }; });
  const reloadLatest = useCallback(async (isStale: () => boolean) => {
    const { currency: wantedCurrency, range: wantedRange, sourceKey: wantedSourceKey } = liveSelectionRef.current;
    const currentSource = sourceRef.current;
    const page = currentSource?.launch
      ? await getLaunchCandles(currentSource.launch.chainId, currentSource.launch.tokenAddress, { currency: wantedCurrency, range: wantedRange, venue: wantedCurrency === 'usd' ? undefined : currentSource.launch.venue })
      : currentSource?.pool ? await getPoolCandles(currentSource.pool, wantedRange) : undefined;
    const now = liveSelectionRef.current;
    if (!page || isStale() || now.currency !== wantedCurrency || now.range !== wantedRange || now.sourceKey !== wantedSourceKey) return;
    requestIdRef.current += 1;
    cacheEpochRef.current += 1;
    const key = `${wantedSourceKey}:${wantedCurrency}:${wantedRange}`;
    loadedKeyRef.current = key;
    candleCacheRef.current = new Map([[key, page.items]]);
    setChartNow(Math.floor(Date.now() / 1000));
    setChartCandles(page.items);
    setCandlesOwnerKey(key);
    let newest: OfficialChartCandle | null = null;
    for (const item of page.items) {
      if (isPlottableValue(item.close) && (newest === null || item.bucketStart > newest.bucketStart)) newest = item;
    }
    onLiveCloseRef.current?.(newest ? { close: newest.close, currency: wantedCurrency } : null);
  }, []);
  const launchSource = source?.launch;
  const poolSource = source?.pool;
  useLiveFirstPage(
    (payload) => launchSource !== undefined && payload.chainId === launchSource.chainId && payload.tokenAddress?.toLowerCase() === launchSource.tokenAddress.toLowerCase(),
    reloadLatest, [launchSource?.chainId, launchSource?.tokenAddress, launchSource?.venue], [TRADE_CREATED_EVENT, LAUNCH_CHANGED_EVENT]);
  useLiveFirstPage(
    (payload) => poolSource !== undefined && payload.chainId === poolSource.chainId && payload.poolId === poolSource.poolId.toLowerCase(),
    reloadLatest, [poolSource?.chainId, poolSource?.protocol, poolSource?.poolId], POOL_CHANGED_EVENT);

  useEffect(() => {
    const handlePopState = () => {
      const params = new URLSearchParams(window.location.search);
      const requested = params.get('currency');
      const nextCurrency = showCurrencyToggle ? (requested === 'usd' ? 'usd' : requested === 'quote' ? 'quote' : currency) : currency;
      selectChart(nextCurrency, parseChartRange(params.get('range')), false);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [selectChart, showCurrencyToggle, currency]);

  // Apply unified range-aware time-axis rules in lockstep with current data (never mismatch an in-flight range's formatter with stale candles).
  useEffect(() => {
    if (!isDataCurrent) return;
    const interval = rangeIntervalSeconds(activeRange);
    chartApi?.applyOptions({
      timeScale: {
        timeVisible: rangeShowsTime(activeRange),
        tickMarkFormatter: createTimeAxisFormatter(interval),
      },
      localization: {
        timeFormatter: (time: Time) => formatCrosshairTime(time, interval),
      },
    });
  }, [chartApi, activeRange, isDataCurrent]);
  useEffect(() => {
    onHoverPointRef.current?.(null);
  }, [candles, currency, range]);

  // Creates the chart once. Re-creating it on every data update (candles is a fresh array
  // reference each live-refresh) would reset the user's zoom/pan every time.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const theme = readChartThemeColors(container);
    const chart = createChart(container, {
      autoSize: true,
      layout: {
        attributionLogo: true,
        background: { color: 'transparent' },
        textColor: theme.axisText,
      },
      grid: { vertLines: { visible: false }, horzLines: { visible: false } },
      rightPriceScale: { borderColor: theme.axisBorder, scaleMargins: { top: 0.15, bottom: 0.16 } },
      // Unified local time-axis rules: crisp tick anchors, generous height, zero clipped midnight ticks.
      // Keep default greedy tick placement (not `uniformDistribution: true`) so short 2-5 day daily charts still show date ticks instead of dropping all DayOfMonth marks.
      timeScale: {
        borderColor: theme.axisBorder,
        borderVisible: true,
        ticksVisible: true,
        minimumHeight: 28,
        maxBarSpacing: 72,
        rightOffset: 6,
        tickMarkFormatter: createTimeAxisFormatter(rangeIntervalSeconds(DEFAULT_CHART_RANGE)),
      },
      localization: { timeFormatter: (time: Time) => formatCrosshairTime(time, rangeIntervalSeconds(DEFAULT_CHART_RANGE)) },
    });
    chartRef.current = chart;
    setChartApi(chart);

    // Sync canvas axis text, borders, and area crosshair dot border live on Light/Dark theme switch.
    const observer = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
        const nextTheme = readChartThemeColors(container);
        chart.applyOptions({
          layout: { textColor: nextTheme.axisText },
          rightPriceScale: { borderColor: nextTheme.axisBorder },
          timeScale: { borderColor: nextTheme.axisBorder },
        });
        if (seriesRef.current && 'applyOptions' in seriesRef.current) {
          (seriesRef.current as ISeriesApi<'Area'>).applyOptions?.({ crosshairMarkerBorderColor: nextTheme.background } as never);
        }
      })
      : null;
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

    // Reports the point the user is pointing at (param.time is undefined outside the chart's
    // data range, e.g. on mouse leave) so a caller's own headline price can track the cursor.
    const handleCrosshairMove = (param: MouseEventParams<Time>) => {
      if (!isDataCurrentRef.current) {
        setHoverX(null);
        setOhlcHover(null);
        onHoverPointRef.current?.(null);
        return;
      }
      setHoverX(param.point?.x ?? null);
      const series = seriesRef.current;
      const data = param.time !== undefined && series ? (param.seriesData.get(series) as (CandlestickData<Time> | LineData<Time>) | undefined) : undefined;
      const close = data === undefined ? undefined : 'close' in data ? data.close : data.value;
      setOhlcHover(data && 'close' in data && param.point ? { x: param.point.x, y: param.point.y, width: container.clientWidth, open: data.open, high: data.high, low: data.low, close: data.close } : null);
      onHoverPointRef.current?.(data && close !== undefined ? { time: Number(data.time), close, currency: activeCurrencyRef.current, range: activeRangeRef.current } : null);
    };
    chart.subscribeCrosshairMove(handleCrosshairMove);

    return () => {
      observer?.disconnect();
      chart.unsubscribeCrosshairMove(handleCrosshairMove);
      chart.remove();
      fittedKeyRef.current = null;
      setChartApi(null);
      chartRef.current = null;
      seriesRef.current = null;
      markersRef.current = null;
      priceLineRef.current = null;
    };
  }, []);

  // Swaps the series when the style changes, on the same chart so the zoom/pan survives. Declared before the data effect so
  // that, in the same commit, the data effect redraws onto the new series.
  useEffect(() => {
    const chart = chartRef.current;
    const container = containerRef.current;
    if (!chart || !container) return;
    const theme = readChartThemeColors(container);
    // Suppress the built-in last-value axis label/price line so our single custom createPriceLine below
    // is the sole price badge on the right axis (prevents double colliding green/red pills).
    const series = chartStyle === 'line'
      ? chart.addSeries(AreaSeries, {
        lineColor: theme.success, topColor: '#22c55e38', bottomColor: '#22c55e00', lineWidth: 2, lineType: LineType.Simple,
        crosshairMarkerRadius: 5, crosshairMarkerBorderColor: theme.background, crosshairMarkerBackgroundColor: theme.success,
        lastValueVisible: false, priceLineVisible: false,
      })
      : chart.addSeries(CandlestickSeries, {
        lastValueVisible: false, priceLineVisible: false,
      });
    seriesRef.current = series;
    // A line chart is scrubbed with a vertical line and a dot on the line; candles keep the full crosshair.
    chart.applyOptions({ crosshair: { horzLine: { visible: chartStyle !== 'line', labelVisible: chartStyle !== 'line' } } });
    setSeriesApi(series);
    markersRef.current = createSeriesMarkers(series, []);
    priceLineRef.current = null;
    return () => {
      // On unmount the chart's own cleanup (declared earlier) has already removed the chart and its series.
      if (chartRef.current === chart) chart.removeSeries(series);
      setSeriesApi(null);
      setHoverX(null);
      if (seriesRef.current === series) { seriesRef.current = null; markersRef.current = null; priceLineRef.current = null; }
    };
  }, [chartStyle]);

  // Updates data on the existing chart/series instead of recreating them.
  useEffect(() => {
    const series = seriesRef.current;
    const markers = markersRef.current;
    if (!series || !markers || !isDataCurrent) return;

    series.applyOptions({
      priceFormat: {
        type: 'custom',
        minMove: priceFormat.minMove,
        formatter: formatAxisValue,
      },
    });

    if (chartStyle === 'line') {
      const areaColor = isBearish ? '#ef5350' : '#22c55e';
      (series as ISeriesApi<'Area'>).applyOptions({
        lineColor: areaColor,
        topColor: `${areaColor}38`,
        bottomColor: `${areaColor}00`,
        crosshairMarkerBackgroundColor: areaColor,
      });
      (series as ISeriesApi<'Area'>).setData(linePoints as never);
    } else {
      // Plot chained active candlesticks compactly (matching Pons / DEXScreener) without blank
      // dead-minute voids tearing sparse launch candles apart; `maxBarSpacing` keeps few bars crisp.
      (series as ISeriesApi<'Candlestick'>).setData(chainedCandles as never);
    }

    // Show the whole range once the candles for this exact range/currency have loaded (never lock `fitKey` on stale previous-range bars).
    const fitKey = `${wantedDataKey}:${chartStyle}`;
    if (fittedKeyRef.current !== fitKey && ascendingCandles.length > 0) {
      const ts = chartRef.current?.timeScale();
      if (chartStyle === 'line' && linePoints.length > 0 && ts?.setVisibleLogicalRange) {
        // Add left & right breathing room so the leftmost X-axis tick never clips (`0:05`, `:20`) and the live dot clears the price axis.
        const leftPad = Math.max(2, Math.round(linePoints.length * 0.04));
        const rightPad = Math.max(2, Math.round(linePoints.length * 0.05));
        ts.setVisibleLogicalRange({ from: -leftPad, to: linePoints.length - 1 + rightPad });
      } else if (chartStyle === 'candles' && chainedCandles.length > 0 && chainedCandles.length < 24) {
        // Use generous spacing on few daily bars (`<= 6` daily -> 64px) so every daily bar renders its own `Dec 4 | Dec 5 | Dec 6` tick.
        const intervalSec = rangeIntervalSeconds(activeRange);
        const spacing = chainedCandles.length <= 6
          ? (intervalSec >= 86_400 ? 64 : intervalSec >= 14_400 ? 36 : 18)
          : 14;
        ts?.applyOptions?.({ barSpacing: spacing, rightOffset: 6 });
        ts?.scrollToRealTime?.();
      } else {
        ts?.fitContent();
      }
      fittedKeyRef.current = fitKey;
    }

    const priceLineColor = chartStyle === 'candles'
      ? (isBearish ? '#ef5350' : '#26a69a')
      : lineToneColor;

    if (priceLineRef.current) series.removePriceLine(priceLineRef.current);
    priceLineRef.current = latestCandle
      ? series.createPriceLine({
          price: toChartValue(latestCandle.close),
          color: priceLineColor,
          lineWidth: 1,
          axisLabelVisible: true,
          title: '',
        })
      : null;

    markers.setMarkers(
      graduationTime !== null
        ? [
            {
              time: graduationTime as UTCTimestamp,
              position: 'aboveBar',
              color: '#ccff00',
              shape: 'arrowDown',
              text: 'First V4 trade',
            },
          ]
        : [],
    );
  }, [isDataCurrent, wantedDataKey, ascendingCandles, chainedCandles, linePoints, isBearish, lineToneColor, priceFormat, formatAxisValue, graduationTime, tokenSymbol, latestCandle, chartStyle, activeRange]);

  const currencyTabClass = (active: boolean) => active
    ? 'rounded px-2.5 py-1.5 text-foreground bg-background shadow-sm'
    : 'rounded px-2.5 py-1.5 text-muted-foreground hover:bg-background/70 hover:text-foreground';

  return (
    <div>
      <div className="mb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CoverageBadge status={coverageStatus} />
          {showCurrencyToggle && (
          <nav aria-label="Chart currency" className="ml-auto inline-flex flex-wrap gap-1 rounded-md border border-border bg-muted p-1 text-xs">
            <a className={currencyTabClass(activeCurrency === 'quote')} href={`?currency=quote&range=${activeRange}`} aria-current={activeCurrency === 'quote' ? 'page' : undefined}
              onClick={(event) => { event.preventDefault(); selectChart('quote', activeRange); }}>{displaySymbol(quoteSymbol)}</a>
            <a className={currencyTabClass(activeCurrency === 'usd')} href={`?currency=usd&range=${activeRange}`} aria-current={activeCurrency === 'usd' ? 'page' : undefined}
              onClick={(event) => { event.preventDefault(); selectChart('usd', activeRange); }}>USD</a>
          </nav>
          )}
        </div>
      </div>
      <div className="relative overflow-hidden rounded-lg border border-border/60" onMouseLeave={() => { setHoverX(null); setOhlcHover(null); }}>
        <div ref={containerRef} data-testid="official-chart-container" data-latest-candle-close={latestCandle?.close ?? ''}
          className="h-80 w-full" style={DOTTED_BACKGROUND_STYLE} />
        <ChartLeftFade />
        {chartStyle === 'line' && <ChartDimAfter x={hoverX} />}
        {chartStyle === 'candles' && <ChartOhlcTooltip hover={ohlcHover} format={formatAxisValue} />}
        <ChartLiveDot chart={chartApi} series={seriesApi} color={lineToneColor} point={liveDotPoint} />
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
      <nav aria-label={chartStyle === 'line' ? 'Time range' : 'Candle size'} className="chart-interval-tabs inline-flex flex-wrap gap-1 rounded-md p-1 text-xs">
        {rangesForStyle(chartStyle).map((item) => (
          <a key={item.id} className="chart-interval-tab rounded px-2.5 py-1.5" href={`?currency=${activeCurrency}&range=${item.id}`}
            aria-current={item.id === activeRange ? 'page' : undefined}
            onClick={(event) => { event.preventDefault(); selectChart(activeCurrency, item.id); }}>{item.label}</a>
        ))}
      </nav>
      {trailing}
      </div>
    </div>
  );
}

// The same range tabs as the price chart's own, for charts that fetch a different series (Volume / TVL history).
export function ChartRangeTabs({ active, onSelect, chartStyle = 'candles' }: { active: ChartRangeId; onSelect: (range: ChartRangeId) => void; chartStyle?: PriceChartStyle }) {
  return (
    <nav aria-label={chartStyle === 'line' ? 'Time range' : 'Candle size'} className="chart-interval-tabs inline-flex flex-wrap gap-1 rounded-md p-1 text-xs">
      {rangesForStyle(chartStyle).map((item) => (
        <a key={item.id} className="chart-interval-tab rounded px-2.5 py-1.5" href={`?range=${item.id}`}
          aria-current={item.id === active ? 'page' : undefined}
          onClick={(event) => { event.preventDefault(); onSelect(item.id); }}>{item.label}</a>
      ))}
    </nav>
  );
}
