'use client';

import type { Address } from 'viem';
import { useSimulateContract } from 'wagmi';
import { DEFAULT_CHAIN_ID } from '@/api/chains';
import { curveTradeAbi } from './curveAbi';
import { decodeTradeError } from './decodeTradeError';

export interface CurveQuoteParams {
  curveAddress: Address | undefined;
  direction: 'buy' | 'sell';
  amountIn: bigint;
  recipient: Address | undefined;
  // Only read for direction: 'buy' on a native-ETH-quoted launch — undefined/0 for an
  // ERC20-quoted launch, where the curve pulls funds via transferFrom instead (see curveAbi.ts).
  nativeValue: bigint | undefined;
  chainId?: number;
}

export interface CurveQuoteResult {
  outputAmount: bigint | null;
  isLoading: boolean;
  errorMessage: string | null;
  // Exposed so a caller can re-run the quote once an approval confirms — useSimulateContract
  // caches a pre-approval revert (e.g. the curve's transferFrom on an ERC20-quoted buy/sell)
  // under the same query key, since none of curveAddress/direction/amountIn/recipient change
  // across the approval, and its own retry budget is already exhausted by the time a real user
  // finishes approving. See use-v3-swap-quote.ts's identical fix for the same bug shape.
  refetch: () => void;
}

export function useCurveQuote({ curveAddress, direction, amountIn, recipient, nativeValue, chainId = DEFAULT_CHAIN_ID }: CurveQuoteParams): CurveQuoteResult {
  const enabled = Boolean(curveAddress && recipient && amountIn > 0n);
  const args = recipient ? ([amountIn, 0n, recipient] as const) : undefined;

  const buyResult = useSimulateContract({
    address: curveAddress,
    abi: curveTradeAbi,
    functionName: 'buy',
    args,
    value: nativeValue,
    chainId,
    query: { enabled: enabled && direction === 'buy' },
  });
  const sellResult = useSimulateContract({
    address: curveAddress,
    abi: curveTradeAbi,
    functionName: 'sell',
    args,
    chainId,
    query: { enabled: enabled && direction === 'sell' },
  });

  const { data, isLoading, error, refetch } = direction === 'buy' ? buyResult : sellResult;

  return {
    outputAmount: data?.result ?? null,
    isLoading,
    errorMessage: error ? decodeTradeError(error) : null,
    // Guarded on `enabled` — a caller re-running this right as the amount clears or the wallet
    // disconnects must not fire a query the hook itself has already decided to suppress.
    refetch: () => { if (enabled) void refetch(); },
  };
}
