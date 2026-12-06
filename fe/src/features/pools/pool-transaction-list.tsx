'use client';

import { useState } from 'react';
import { formatUnits } from 'viem';
import { displaySymbol, formatAmount, formatSide, formatUsdAmount } from '@/api/format';
import { getPoolTrades, type PoolSummary, type PoolTrade } from '@/api/client';
import { POOL_CHANGED_EVENT } from '@/hooks/live-events';
import { useLiveFirstPage } from '@/hooks/use-live-first-page';
import { mergeRefreshedPage } from '@/lib/merge-refreshed-page';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatRelativeTime, useNow } from '@/lib/relative-time';
import { RollingText } from '@/components/percent-change';
import { cn } from '@/lib/utils';

function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

// decimals unknown (API returned null) shows '—' rather than guessing a magnitude for a raw
// integer amount — same rule as everywhere else on this page.
function formatRawAmount(raw: string, decimals: number | null): string {
  if (decimals === null) return '—';
  return formatAmount(formatUnits(BigInt(raw), decimals));
}

export interface PoolTransactionListProps {
  trades: readonly PoolTrade[];
  displayedSymbol: string | null;
  otherSymbol: string | null;
  displayedDecimals: number | null;
  otherDecimals: number | null;
  displayedIsCurrency0: boolean;
  explorerBase: string | null;
  /** When set, a swap announced in this pool is fetched and merged in at the top without a page refresh. */
  livePool?: PoolSummary;
}

const tradeKey = (trade: PoolTrade) => `${trade.blockNumber}-${trade.txHash}-${trade.logIndex}`;

// Pool swap legs are signed (pool-signed on V2/V3, trader-signed on V4); the row shows the magnitude of each leg while Type says Buy/Sell.
function unsigned(raw: string): string {
  return raw.startsWith('-') ? raw.slice(1) : raw;
}

export function PoolTransactionList({ trades: serverTrades, displayedSymbol, otherSymbol, displayedDecimals, otherDecimals, displayedIsCurrency0, explorerBase, livePool }: PoolTransactionListProps) {
  const now = useNow();
  const [trades, setTrades] = useState(serverTrades);
  // A server refresh hands over a new first page; merge it instead of dropping rows fetched live.
  const [syncedTrades, setSyncedTrades] = useState(serverTrades);
  if (syncedTrades !== serverTrades) {
    setSyncedTrades(serverTrades);
    setTrades(mergeRefreshedPage(serverTrades, null, trades, null, tradeKey).items);
  }
  useLiveFirstPage(
    (payload) => livePool !== undefined && payload.chainId === livePool.chainId && payload.poolId === livePool.poolId.toLowerCase(),
    async (isStale) => {
      if (!livePool) return;
      const page = await getPoolTrades(livePool);
      if (isStale()) return;
      setTrades((shown) => mergeRefreshedPage(page.items, null, shown, null, tradeKey).items);
    },
    [livePool?.chainId, livePool?.protocol, livePool?.poolId, livePool?.displayedToken],
    POOL_CHANGED_EVENT,
  );
  return (
    <Table aria-label="Transactions" className="border-separate border-spacing-y-2">
      <TableHeader>
        <TableRow className="h-10 border-0 bg-card/80 backdrop-blur-md [&>th:first-child]:rounded-l-lg [&>th:last-child]:rounded-r-lg">
          <TableHead className="pl-4">Time</TableHead>
          <TableHead >Type</TableHead>
          <TableHead className="text-right">USD</TableHead>
          <TableHead className="text-right">{displaySymbol(displayedSymbol)}</TableHead>
          <TableHead className="text-right">{displaySymbol(otherSymbol)}</TableHead>
          <TableHead className="text-right">Wallet</TableHead>
          <TableHead className="text-right">Explorer</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {trades.map((trade) => {
          const displayedRaw = displayedIsCurrency0 ? trade.amount0Raw : trade.amount1Raw;
          const otherRaw = displayedIsCurrency0 ? trade.amount1Raw : trade.amount0Raw;
          // GET /v1/pools/.../trades?displayedToken=... already computes `trade.side` relative
          // to `displayedToken` (be/src/pools/stats.ts:readPoolTrades); flipping here would double-invert
          // every swap whenever the displayed token is currency1 (including every ETH-paired V4 pool).
          const side = trade.side;
          return (
            <TableRow key={`${trade.blockNumber}-${trade.txHash}-${trade.logIndex}`} className="border-0 transition-colors duration-100 hover:bg-muted/40">
              <TableCell className="pl-4 text-base text-foreground tabular-nums" title={new Date(trade.timestamp * 1000).toLocaleString('en-US')}>
                <RollingText text={formatRelativeTime(trade.timestamp, now)} />
              </TableCell>
              <TableCell className="text-base">
                <span className={cn(side === 'buy' && 'text-success', side === 'sell' && 'text-destructive')}>
                  {side === 'buy' || side === 'sell' ? `${formatSide(side)} ${displaySymbol(displayedSymbol)}` : formatSide(side)}
                </span>
              </TableCell>
              <TableCell
                className="text-right text-base tabular-nums"
                title={trade.usdValueStatus === 'priced' ? 'Converted at the historical quote price near this trade\'s own execution time, not the current price' : undefined}
              >
                {formatUsdAmount(trade.usdValue)}
              </TableCell>
              <TableCell className="text-right text-base tabular-nums">{formatRawAmount(unsigned(displayedRaw), displayedDecimals)}</TableCell>
              <TableCell className="text-right text-base tabular-nums">{formatRawAmount(unsigned(otherRaw), otherDecimals)} {displaySymbol(otherSymbol)}</TableCell>
              <TableCell className="text-right text-base">
                {explorerBase ? (
                  <a href={`${explorerBase}/address/${trade.traderAddress}`} target="_blank" rel="noreferrer noopener">
                    <span className="cursor-pointer">{shortAddress(trade.traderAddress)}</span>
                  </a>
                ) : <span className="cursor-pointer">{shortAddress(trade.traderAddress)}</span>}
              </TableCell>
              <TableCell className="text-right text-base">
                {explorerBase ? (
                  <a className="cursor-pointer" href={`${explorerBase}/tx/${trade.txHash}`} target="_blank" rel="noreferrer noopener">
                    {shortAddress(trade.txHash)}
                  </a>
                ) : <span className="cursor-pointer">{shortAddress(trade.txHash)}</span>}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
