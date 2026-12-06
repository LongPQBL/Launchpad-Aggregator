'use client';

import { useState, type ReactNode } from 'react';
import type { CandlePage } from '@/api/client';
import { formatPrice, formatUsdPrice } from '@/api/format';
import { PercentChange, RollingText } from '@/components/percent-change';
import { formatVisibleSpanLabel, rangeIntervalSeconds, type ChartRangeId } from '@/features/chart/ranges';
import { formatHoverTimestamp } from '@/features/chart/time-axis';
import { OfficialChart, type OfficialChartHoverPoint, type PriceChartStyle, type OfficialChartRange, type OfficialChartSource } from './official-chart';

// Uniswap-style: change from the first point of the visible range to the latest price, or to the
// hovered point while scrubbing. Null (shown as "—") when either end isn't a usable positive price.
export function rangeChangePercent(startClose: number, endClose: number): string | null {
  if (!Number.isFinite(startClose) || !Number.isFinite(endClose) || startClose <= 0) return null;
  return String(((endClose - startClose) / startClose) * 100);
}

// Owns the hover state so the headline price (Uniswap-style: the big number itself tracks the
// cursor, not a separate OHLC readout) and the chart stay in sync. A plain server component
// can't hold this state itself, hence this dedicated client wrapper around the two.
export function OfficialPriceChart({
  priceText,
  priceValue,
  priceStale,
  candles,
  graduationTime,
  quoteSymbol,
  coverageStatus,
  currency,
  range,
  candlesRange,
  onSelectRange,
  tokenSymbol,
  source,
  showCurrencyToggle = true,
  trailing,
  chartStyle,
}: {
  priceText: string;
  priceValue?: string | null;
  priceStale: boolean;
  candles: CandlePage | null;
  graduationTime: number | null;
  quoteSymbol: string | null;
  coverageStatus: string;
  currency: 'quote' | 'usd';
  range: ChartRangeId;
  candlesRange?: ChartRangeId;
  onSelectRange?: (range: ChartRangeId) => void;
  tokenSymbol: string | null;
  source: OfficialChartSource;
  showCurrencyToggle?: boolean;
  /** Right side of the range row (the Price / Volume / TVL switcher). */
  trailing?: ReactNode;
  chartStyle?: PriceChartStyle;
}) {
  const [hover, setHover] = useState<OfficialChartHoverPoint | null>(null);
  const [visibleRange, setVisibleRange] = useState<OfficialChartRange | null>(null);
  const [liveClose, setLiveClose] = useState<{ close: string; currency: 'quote' | 'usd'; forPriceText: string } | null>(null);
  const change = visibleRange === null ? null : rangeChangePercent(visibleRange.startClose, hover?.close ?? visibleRange.latestClose);
  const hoverText = hover === null
    ? null
    : hover.currency === 'usd' ? formatUsdPrice(String(hover.close)) : formatPrice(String(hover.close), quoteSymbol);
  const activeLiveClose = liveClose && liveClose.forPriceText === priceText && liveClose.currency === currency ? liveClose : null;
  const liveText = activeLiveClose === null
    ? null
    : activeLiveClose.currency === 'usd' ? formatUsdPrice(activeLiveClose.close) : formatPrice(activeLiveClose.close, quoteSymbol);

  return (
    <div>
      <p data-testid="official-price" className="mb-2 text-2xl tabular-nums">
        <RollingText text={hoverText ?? liveText ?? priceText} value={hover?.close ?? activeLiveClose?.close ?? priceValue} />
        {hover === null && priceStale && activeLiveClose === null && <span className="ml-2 text-xs text-muted-foreground">(stale price)</span>}
        {change !== null && (
          <span data-testid="official-price-change" className="ml-2 inline-flex items-baseline gap-1 text-sm">
            <PercentChange value={change} />
            {hover === null && (
              <span className="text-xs text-muted-foreground">
                {formatVisibleSpanLabel(visibleRange?.range ?? range, visibleRange?.firstTime, visibleRange?.lastTime)}
              </span>
            )}
          </span>
        )}
        {hover !== null && (
          <span className="ml-2 text-xs text-muted-foreground">
            <RollingText text={formatHoverTimestamp(hover.time, rangeIntervalSeconds(hover.range ?? range))} />
          </span>
        )}
      </p>
      {candles && (
        <OfficialChart
          candles={candles.items}
          graduationTime={graduationTime}
          quoteSymbol={quoteSymbol}
          coverageStatus={coverageStatus}
          currency={currency}
          range={range}
          candlesRange={candlesRange}
          onSelectRange={onSelectRange}
          tokenSymbol={tokenSymbol}
          source={source}
          showCurrencyToggle={showCurrencyToggle}
          onHoverPoint={setHover}
          onRangeChange={setVisibleRange}
          onLiveClose={(point) => setLiveClose(point ? { ...point, forPriceText: priceText } : null)}
          trailing={trailing}
          chartStyle={chartStyle}
        />
      )}
    </div>
  );
}
