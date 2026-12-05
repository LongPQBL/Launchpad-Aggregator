'use client';

import { DEFAULT_CHAIN_ID } from '@/api/chains';
import { getChainTradingContracts } from './chain-contracts';
import { useQuoterSimulation } from './use-quoter-simulation';
import { v4QuoterAbi } from './v4QuoterAbi';
import { decodeTradeError } from './decodeTradeError';
import type { V4PoolKey } from './v4SwapEncoding';

export interface V4SwapQuoteParams {
  poolKey: V4PoolKey | undefined;
  zeroForOne: boolean;
  amountIn: bigint;
  chainId?: number;
}

export interface V4SwapQuoteResult {
  outputAmount: bigint | null;
  isLoading: boolean;
  errorMessage: string | null;
}

export function useV4SwapQuote({ poolKey, zeroForOne, amountIn, chainId = DEFAULT_CHAIN_ID }: V4SwapQuoteParams): V4SwapQuoteResult {
  const quoterAddress = getChainTradingContracts(chainId)?.v4Quoter;
  // exactAmount is a uint128; a larger typed amount has no quote (and would fail to encode).
  const enabled = Boolean(quoterAddress && poolKey && amountIn > 0n && amountIn < 1n << 128n);
  const { data, isLoading, error } = useQuoterSimulation<readonly [bigint, bigint]>({
    address: quoterAddress,
    abi: v4QuoterAbi,
    functionName: 'quoteExactInputSingle',
    args: enabled ? [{ poolKey: poolKey as V4PoolKey, zeroForOne, exactAmount: amountIn, hookData: '0x' }] : undefined,
    enabled,
    chainId,
  });

  return {
    // data.result is [amountOut, gasEstimate] — only amountOut is ever shown to a user or used
    // to compute amountOutMinimum; the gas estimate has no use in this app.
    outputAmount: data?.result?.[0] ?? null,
    isLoading,
    errorMessage: error ? decodeTradeError(error) : null,
  };
}
