import { notFound } from 'next/navigation';
import { getPoolCandles, getPoolDetail, getPoolHistory, getPoolTrades } from '@/api/client';
import { parseChartRange } from '@/features/chart/ranges';
import { PoolDetail } from '@/features/pools/pool-detail';
import { LiveRefreshIndicator } from '@/components/live-refresh-indicator';
import { poolResourceKey } from '@/hooks/resource-keys';

interface Props {
  params: Promise<{ chainId: string; protocol: string; poolId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}
function first(value: string | string[] | undefined): string | undefined { return Array.isArray(value) ? value[0] : value; }
export default async function PoolDetailPage({ params, searchParams }: Props) {
  const { chainId: raw, protocol, poolId } = await params;
  const query = await searchParams;
  const chainId = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(chainId) || chainId < 1
    || !['uniswap_v4', 'uniswap_v3', 'uniswap_v2'].includes(protocol)
    || (protocol === 'uniswap_v4' ? !/^0x[0-9a-fA-F]{64}$/.test(poolId) : !/^0x[0-9a-fA-F]{40}$/.test(poolId))) notFound();
  const requestedDisplayedToken = first(query.displayedToken);
  const cursor = first(query.cursor);
  const chartRange = parseChartRange(first(query.range));
  // Pool links always carry displayedToken in the query string; when present, start the secondary
  // reads concurrently with getPoolDetail and reuse them whenever the resolved token matches.
  const speculativeRef = requestedDisplayedToken && /^0x[0-9a-fA-F]{40}$/.test(requestedDisplayedToken)
    ? { chainId, protocol, poolId, displayedToken: requestedDisplayedToken.toLowerCase() }
    : null;
  const speculativeTrades = speculativeRef ? getPoolTrades(speculativeRef, cursor).catch(() => null) : null;
  const speculativeCandles = speculativeRef ? getPoolCandles(speculativeRef, chartRange).catch(() => null) : null;
  const speculativeHistory = speculativeRef ? getPoolHistory(speculativeRef, chartRange).catch(() => null) : null;

  let detail;
  try { detail = await getPoolDetail(chainId, protocol, poolId, requestedDisplayedToken); }
  catch { return <><p role="alert">Could not load this pool. Please try again.</p></>; }
  if (!detail) notFound();
  const sameDisplayed = speculativeRef !== null && speculativeRef.displayedToken === detail.displayedToken.toLowerCase();
  const [trades, candles, history] = await Promise.all([
    sameDisplayed && speculativeTrades ? speculativeTrades : getPoolTrades(detail, cursor).catch(() => null),
    sameDisplayed && speculativeCandles ? speculativeCandles : getPoolCandles(detail, chartRange).catch(() => null),
    sameDisplayed && speculativeHistory ? speculativeHistory : getPoolHistory(detail, chartRange).catch(() => null),
  ]);
  return <><LiveRefreshIndicator resourceKeys={[poolResourceKey(chainId, poolId)]} skipRouterRefresh /><PoolDetail pool={detail} trades={trades} candles={candles} history={history} chartRange={chartRange} liveTrades={!cursor} /></>;
}
