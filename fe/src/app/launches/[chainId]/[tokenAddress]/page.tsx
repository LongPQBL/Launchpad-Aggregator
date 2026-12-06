import { notFound } from 'next/navigation';
import { launchpadDefaultCurrency } from '@/api/launchpads';
import { parseChartRange } from '@/features/chart/ranges';
import { LiveRefreshIndicator } from '@/components/live-refresh-indicator';
import { LaunchDetail } from '@/features/launch/launch-detail';
import { findActiveVenue, getLaunchCandles, getLaunchDetail, getLaunchPools, getLaunchTransactions, getPoolDetail, getLaunchHistory } from '@/api/client';
import { launchResourceKey } from '@/hooks/resource-keys';

interface LaunchDetailPageProps {
  params: Promise<{ chainId: string; tokenAddress: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function parseChainId(value: string): number | null {
  const parsed = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function isTokenAddress(value: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/.test(value);
}

export default async function LaunchDetailPage({ params, searchParams }: LaunchDetailPageProps) {
  const { chainId: chainIdParam, tokenAddress } = await params;
  const search = await searchParams;
  const explicitChartCurrency: 'quote' | 'usd' | null =
    search.currency === 'usd' ? 'usd' : search.currency === 'quote' ? 'quote' : null;
  const chartRange = parseChartRange(search.range);
  const showSwapPreview = process.env.NODE_ENV !== 'production' && search.previewSwap === 'true';
  const chainId = parseChainId(chainIdParam);
  if (chainId === null || !isTokenAddress(tokenAddress)) notFound();

  // Start detail-independent queries alongside getLaunchDetail to avoid a full SSR waterfall round-trip.
  const transactionsPromise = getLaunchTransactions(chainId, tokenAddress).catch(() => null);
  const poolsPromise = getLaunchPools(chainId, tokenAddress, { excludeOfficial: true }).catch(() => null);
  const historyPromise = getLaunchHistory(chainId, tokenAddress, chartRange).catch(() => null);
  const explicitCandlesPromise = explicitChartCurrency !== null
    ? getLaunchCandles(chainId, tokenAddress, { currency: explicitChartCurrency, range: chartRange }).catch(() => null)
    : null;

  let detail;
  try {
    detail = await getLaunchDetail(chainId, tokenAddress);
  } catch {
    return (
      <>
        <div role="alert">
          <p>Could not load launch details from the server. Please try again.</p>
          <a href={`/launches/${chainId}/${tokenAddress}`}>Retry</a>
        </div>
      </>
    );
  }
  if (detail === null) notFound();

  // Default each launchpad to its registered chart currency (e.g. USD for Pons), while honoring an explicit ?currency=quote|usd choice.
  const chartCurrency: 'quote' | 'usd' = explicitChartCurrency ?? launchpadDefaultCurrency(detail.platform);

  const activeV4Venue = findActiveVenue(detail.officialVenues, 'v4_pool');

  const [transactions, candles, pools, v4Pool, history] = await Promise.all([
    transactionsPromise,
    explicitCandlesPromise ?? getLaunchCandles(chainId, tokenAddress, { currency: chartCurrency, range: chartRange }).catch(() => null),
    poolsPromise,
    activeV4Venue ? getPoolDetail(chainId, 'uniswap_v4', activeV4Venue.ref, tokenAddress).catch(() => null) : Promise.resolve(null),
    historyPromise,
  ]);
  const hasPendingTrade = transactions?.items.some((trade) => trade.usdValueStatus === 'pending') ?? false;

  return (
    <>
      {/* Launch-only (not chainResourceKey): matchesResourceKeys() already lets a launch key
          through for chain-wide events with no tokenAddress, so this page won't refetch on
          every other token's trade — see the Task 4 review-fix ruling in the plan ledger. */}
      <LiveRefreshIndicator resourceKeys={[launchResourceKey(chainId, tokenAddress)]} retryWhilePending={hasPendingTrade} skipRouterRefresh />
      <LaunchDetail detail={detail} transactions={transactions} candles={candles} pools={pools} v4Pool={v4Pool} history={history} chartCurrency={chartCurrency} chartRange={chartRange} showSwapPreview={showSwapPreview} />
    </>
  );
}
