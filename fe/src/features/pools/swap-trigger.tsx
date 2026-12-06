'use client';

import { useState } from 'react';
import type { Address } from 'viem';
import { chainName, DEFAULT_CHAIN_ID } from '@/api/chains';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { SwapPanel, type SwapToken } from '@/trading/swap-panel';
import type { UsdPrices } from '@/trading/trade-usd';
import { V4SwapPanel } from '@/trading/v4-swap-panel';

export interface SwapTriggerProps {
  chainId?: number;
  protocol: 'uniswap_v4' | 'uniswap_v3' | 'uniswap_v2';
  poolId: Address;
  tokenA: SwapToken;
  tokenB: SwapToken;
  fee: number;
  tickSpacing: number;
  hooks: Address;
  explorerBase: string | null;
  targetChainName?: string;
  usdPrices?: UsdPrices;
}

export function SwapTrigger({ chainId = DEFAULT_CHAIN_ID, protocol, poolId, tokenA, tokenB, fee, tickSpacing, hooks, explorerBase, targetChainName, usdPrices }: SwapTriggerProps) {
  const [open, setOpen] = useState(false);
  const resolvedChainName = targetChainName ?? chainName(chainId);
  return (
    <>
      <Button type="button" onClick={() => setOpen(true)} className="mx-px h-12 w-[calc(100%-2px)] cursor-pointer rounded-full bg-brand text-base font-medium text-brand-foreground hover:bg-brand-hover">Swap</Button>
      <Dialog open={open} onClose={() => setOpen(false)} title={`${tokenA.symbol ?? 'Token'} / ${tokenB.symbol ?? 'Token'}`} showHeader={false} contentClassName="max-w-[480px] rounded-2xl">
        {protocol === 'uniswap_v4' ? (
          <V4SwapPanel
            chainId={chainId}
            poolKey={{ currency0: tokenA.address, currency1: tokenB.address, fee, tickSpacing, hooks }}
            tokenA={tokenA}
            tokenB={tokenB}
            explorerBase={explorerBase}
            targetChainName={resolvedChainName}
            usdPrices={usdPrices}
          />
        ) : (
          <SwapPanel chainId={chainId} poolAddress={poolId} venue={protocol === 'uniswap_v2' ? 'v2' : 'v3'} tokenA={tokenA} tokenB={tokenB} explorerBase={explorerBase} targetChainName={resolvedChainName} usdPrices={usdPrices} />
        )}
      </Dialog>
    </>
  );
}
