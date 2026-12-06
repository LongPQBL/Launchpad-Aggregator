'use client';

import { useCallback, type ComponentProps } from 'react';
import { getLaunchHistory, type PoolHistory } from '@/api/client';
import { DEFAULT_CHART_RANGE, type ChartRangeId } from '@/features/chart/ranges';
import { ChartTypePanel } from '@/features/pools/pool-chart-panel';
import { CurveDepthChart, CurveShapeChart } from '@/features/pools/pool-liquidity';
import { displaySymbol } from '@/api/format';
import { LAUNCH_CHANGED_EVENT, POOL_CHANGED_EVENT, TRADE_CREATED_EVENT } from '@/hooks/live-events';
import type { SseEventPayload } from '@/hooks/resource-keys';
import { OfficialPriceChart } from './official-price-chart';

// The launch page's chart area: the price chart plus Volume and TVL over the token's pools for one shared time range
// (scoped to the bonding curve, Volume is the curve's alone).
export function LaunchChartPanel({ chainId, tokenAddress, history, venue, showCurve = false, quoteUsd = null, initialRange = DEFAULT_CHART_RANGE, ...price }: Omit<ComponentProps<typeof OfficialPriceChart>, 'trailing' | 'range' | 'onSelectRange' | 'chartStyle'> & {
  chainId: number; tokenAddress: string; history: PoolHistory | null;
  /** The range the server rendered `history` and `candles` for (from the page URL). */
  initialRange?: ChartRangeId;
  /** Scope the Volume series to one venue (the bonding curve). A scoped panel has no TVL tab: TVL belongs to the V4 pool. An unscoped panel has one only when
   * the token has a pool to measure: a token still on its bonding curve has none, so the tab is left out instead of showing "Unavailable". */
  venue?: 'curve';
  /** Show the bonding-curve shape tab when the launch is actively trading on a bonding curve. */
  showCurve?: boolean;
  /** USD per quote unit, for the bonding-curve chart. */
  quoteUsd?: number | null;
}) {
  const loadHistory = useCallback((range: ChartRangeId) => getLaunchHistory(chainId, tokenAddress, range, venue), [chainId, tokenAddress, venue]);
  // The bonding curve (a constant-product curve with a fee) exposes Curve shape on active curve launches (and Depth on the dedicated curve view).
  const extra = venue === 'curve' || showCurve ? {
    curve: ({ tabs }: { tabs: React.ReactNode }) => (
      <CurveShapeChart chainId={chainId} tokenAddress={tokenAddress} baseSymbol={displaySymbol(price.tokenSymbol ?? null)} quoteSymbol={displaySymbol(price.quoteSymbol)} quoteUsd={quoteUsd} trailing={tabs} />),
    ...(venue === 'curve' ? {
      depth: ({ tabs }: { tabs: React.ReactNode }) => (
        <CurveDepthChart chainId={chainId} tokenAddress={tokenAddress} baseSymbol={displaySymbol(price.tokenSymbol ?? null)} quoteSymbol={displaySymbol(price.quoteSymbol)} trailing={tabs} />),
    } : {}),
  } : undefined;
  // Volume and TVL cover every pool of the token: the launch's own announcements and any swap in a pool holding it (via the pool's tokens).
  const live = { eventName: venue === undefined ? [TRADE_CREATED_EVENT, LAUNCH_CHANGED_EVENT, POOL_CHANGED_EVENT] : [TRADE_CREATED_EVENT, LAUNCH_CHANGED_EVENT], key: `${chainId}:${tokenAddress}:${venue ?? ''}`,
    matches: (payload: SseEventPayload) => payload.chainId === chainId && (payload.tokenAddress?.toLowerCase() === tokenAddress.toLowerCase()
      || (venue === undefined && payload.poolTokens?.includes(tokenAddress.toLowerCase()) === true)) };
  return <ChartTypePanel loadHistory={loadHistory} history={history} initialRange={initialRange} showTvl={venue === undefined && (history?.poolCount ?? 0) > 0} allPools={venue === undefined} extra={extra} live={live} headerClassName="min-h-8 text-2xl"
    price={({ tabs, range, onSelectRange, chartStyle }) => <OfficialPriceChart {...price} range={range} candlesRange={initialRange} onSelectRange={onSelectRange} trailing={tabs} chartStyle={chartStyle} />} />;
}
