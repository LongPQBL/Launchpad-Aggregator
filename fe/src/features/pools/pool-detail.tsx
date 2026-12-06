'use client';

import { useState } from 'react';
import type { ChartRangeId } from '@/features/chart/ranges';
import { ChevronRight } from '@/components/chevron-right';
import { getPoolDetail, poolHref, type PoolCandlePage, type PoolHistory, type PoolSummary, type PoolTradePage } from '@/api/client';
import { POOL_CHANGED_EVENT } from '@/hooks/live-events';
import { useLiveFirstPage } from '@/hooks/use-live-first-page';
import { chainExplorerBase, chainIcon, chainName } from '@/api/chains';
import { Card, CardHeader } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import Image from 'next/image';
import Link from 'next/link';
import { ShareMenu } from '@/components/share-menu';
import { CopyableTokenAddress } from '@/features/launch/copyable-token-address';
import { PoolChartPanel } from './pool-chart-panel';
import { PoolLogo } from './pool-logo';
import { PoolStats } from './pool-stats';
import { PoolLinks } from './pool-links';
import { PoolTransactionList } from './pool-transaction-list';
import { SwapTrigger } from './swap-trigger';
import type { UsdPrices } from '@/trading/trade-usd';
import { formatPoolFee, isHighFeePool, short as symbol } from './pool-format';
import { StickyDetailHeader } from '@/components/sticky-detail-header';

export function PoolDetail({ pool: initialPool, trades, candles, history = null, chartRange, liveTrades = false }: { pool: PoolSummary; trades: PoolTradePage | null; candles: PoolCandlePage | null; history?: PoolHistory | null; chartRange?: ChartRangeId; liveTrades?: boolean }) {
  const [pool, setPool] = useState(initialPool);
  const [syncedPool, setSyncedPool] = useState(initialPool);
  if (syncedPool !== initialPool) {
    setSyncedPool(initialPool);
    setPool(initialPool);
  }
  const poolIdLower = pool.poolId.toLowerCase();
  useLiveFirstPage(
    (payload) => payload.chainId === pool.chainId && payload.poolId?.toLowerCase() === poolIdLower,
    async (isStale) => {
      const fresh = await getPoolDetail(pool.chainId, pool.protocol, pool.poolId, pool.displayedToken);
      if (isStale() || !fresh) return;
      setPool(fresh);
    },
    [pool.chainId, pool.protocol, poolIdLower, pool.displayedToken],
    POOL_CHANGED_EVENT,
  );
  const displayedIsCurrency0 = pool.displayedToken === pool.currency0;
  const other = displayedIsCurrency0 ? pool.currency1 : pool.currency0;
  const otherSymbol = displayedIsCurrency0 ? pool.currency1Symbol : pool.currency0Symbol;
  const otherLogoUri = displayedIsCurrency0 ? pool.currency1LogoUri : pool.currency0LogoUri;
  const displayedSymbol = displayedIsCurrency0 ? pool.currency0Symbol : pool.currency1Symbol;
  const displayedLogoUri = displayedIsCurrency0 ? pool.currency0LogoUri : pool.currency1LogoUri;
  const displayedDecimals = displayedIsCurrency0 ? pool.currency0Decimals : pool.currency1Decimals;
  const otherDecimals = displayedIsCurrency0 ? pool.currency1Decimals : pool.currency0Decimals;
  const quote = otherSymbol ?? symbol(other);
  const explorerBase = chainExplorerBase(pool.chainId);
  // Both the title and the logo stack follow displayedToken's order (not always currency0/
  // currency1) so the Flip link swaps which token reads first and which logo sits in front,
  // together — never one without the other.
  const pairLabel = `${displayedSymbol ?? symbol(pool.displayedToken)} / ${quote}`;
  const icon = chainIcon(pool.chainId);
  // Derive per-token USD prices for the Swap modal: `pool.priceUsd` is the USD price of
  // `pool.displayedToken`, and `pool.priceInQuote` is `other` units per 1 `displayedToken`.
  const displayedUsdNum = pool.priceUsd !== null ? Number(pool.priceUsd) : NaN;
  const priceInQuoteNum = pool.priceInQuote !== null ? Number(pool.priceInQuote) : NaN;
  const otherUsdNum = Number.isFinite(displayedUsdNum) && displayedUsdNum > 0
    && Number.isFinite(priceInQuoteNum) && priceInQuoteNum > 0
    ? displayedUsdNum / priceInQuoteNum
    : NaN;
  const usdPrices: UsdPrices = {
    [pool.displayedToken.toLowerCase()]: Number.isFinite(displayedUsdNum) && displayedUsdNum > 0 ? pool.priceUsd : null,
    [other.toLowerCase()]: Number.isFinite(otherUsdNum) && otherUsdNum > 0 ? String(otherUsdNum) : null,
  };
  return <article className="space-y-4">
    <nav aria-label="Breadcrumb" className="flex items-center gap-1 text-base text-muted-foreground">
      <Link href="/pools">Pools</Link>
      <ChevronRight />
      <span className="text-foreground">{pairLabel}</span>
    </nav>
    <StickyDetailHeader>
    <Card className="border-0 bg-background"><CardHeader className="flex-row items-center gap-3 px-0 py-4 transition-[padding] duration-200 group-data-[compact=true]:gap-2 group-data-[compact=true]:py-2">
      <PoolLogo
        size="detail"
        token0={{ symbol: displayedSymbol ?? symbol(pool.displayedToken), logoUri: displayedLogoUri }}
        token1={{ symbol: otherSymbol ?? symbol(other), logoUri: otherLogoUri }}
        chainId={pool.chainId}
      />
      <div>
        <h1 className="flex items-center gap-2 text-2xl transition-[font-size] duration-200 group-data-[compact=true]:text-base">
          {pairLabel}
          <Link href={poolHref(pool, other)} aria-label="Flip token order" className="text-muted-foreground hover:text-foreground">
            <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" className="shrink-0 transition-[width,height] duration-200 group-data-[compact=true]:h-3.5 group-data-[compact=true]:w-3.5">
              <path d="M4 3v8.5M4 11.5 1.5 9M4 11.5 6.5 9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M12 13V4.5M12 4.5 9.5 7M12 4.5 14.5 7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </Link>
        </h1>
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
          {icon && <Image src={icon} alt="" width={17} height={17} unoptimized className="h-[17px] w-[17px] rounded-full" />}
          <span>{chainName(pool.chainId)}</span>
          <Badge variant="secondary">{pool.protocol.replace('uniswap_', '')}</Badge>
          <Badge variant="secondary">{formatPoolFee(pool.fee, pool.hooks)}</Badge>
          {isHighFeePool(pool.fee) && <Badge variant="destructive">High fee</Badge>}
          <CopyableTokenAddress address={pool.poolId} addressClassName="!text-base" />
          {pool.ponsDesignated && <span>Official Pons pool</span>}
        </div>
      </div>
      <div className="ml-auto"><ShareMenu buttonClassName="flex h-8 w-8 items-center justify-center rounded-full text-muted-foreground hover:bg-foreground/5 hover:text-foreground" /></div>
    </CardHeader></Card>
    </StickyDetailHeader>

    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_360px] lg:items-start lg:gap-x-[7.143%]">
      <div className="flex flex-col gap-4">
        <PoolChartPanel pool={pool} candles={candles} history={history} coverageStatus={pool.coverageStatus} quoteSymbol={quote} tokenSymbol={displayedSymbol} initialRange={chartRange} />
        <section aria-labelledby="pool-transactions-heading" className="space-y-3">
          <h2 id="pool-transactions-heading" className="text-2xl">Transactions</h2>
          {trades ? <>
            <PoolTransactionList
              trades={trades.items}
              displayedSymbol={displayedSymbol}
              otherSymbol={otherSymbol}
              displayedDecimals={displayedDecimals}
              otherDecimals={otherDecimals}
              displayedIsCurrency0={displayedIsCurrency0}
              explorerBase={explorerBase ?? null}
              livePool={liveTrades ? pool : undefined}
            />
            {trades.nextCursor && <Link className="mt-3 block" href={`${poolHref(pool, pool.displayedToken)}&cursor=${encodeURIComponent(trades.nextCursor)}`}>Next trades</Link>}
          </>
            : <p role="status">Could not load pool trades.</p>}
        </section>
      </div>

      <div className="flex flex-col gap-4">
        {/* Swap execution uses Universal Router + Permit2 for both: V3_SWAP_EXACT_IN/PERMIT2_PERMIT
            commands for V3 pools, V4_SWAP/PERMIT2_PERMIT commands for V4 pools (its shared
            PoolManager has no per-pool router). Hidden, never guessed, when either currency's
            decimals is unknown (same convention as launch-detail.tsx's own SwapPanel gate). */}
        {pool.currency0Decimals !== null && pool.currency1Decimals !== null && (
          <SwapTrigger
            chainId={pool.chainId}
            protocol={pool.protocol as 'uniswap_v4' | 'uniswap_v3' | 'uniswap_v2'}
            poolId={pool.poolId as `0x${string}`}
            tokenA={{ address: pool.currency0 as `0x${string}`, symbol: pool.currency0Symbol, decimals: pool.currency0Decimals, logoUri: pool.currency0LogoUri }}
            tokenB={{ address: pool.currency1 as `0x${string}`, symbol: pool.currency1Symbol, decimals: pool.currency1Decimals, logoUri: pool.currency1LogoUri }}
            fee={pool.fee}
            tickSpacing={pool.tickSpacing}
            hooks={pool.hooks as `0x${string}`}
            explorerBase={explorerBase ?? null}
            targetChainName={chainName(pool.chainId)}
            usdPrices={usdPrices}
          />
        )}
        <PoolStats
          chainId={pool.chainId}
          protocol={pool.protocol}
          poolAddress={pool.poolId as `0x${string}`}
          fee={pool.fee}
          hooks={pool.hooks}
          tvlUsd={pool.tvlUsd}
          volume24hUsd={pool.volume24hUsd}
          volume24hChange={pool.volume24hChange}
          tvlChange={pool.tvlChange}
          createdTimestamp={pool.createdTimestamp}
          priceInQuote={pool.priceInQuote}
          poolBalances={pool.poolBalances}
          displayed={{ address: pool.displayedToken as `0x${string}`, symbol: displayedSymbol, decimals: displayedDecimals }}
          other={{ address: other as `0x${string}`, symbol: otherSymbol, decimals: otherDecimals }}
        />
        <PoolLinks pool={pool} />
      </div>
    </div>
  </article>;
}
