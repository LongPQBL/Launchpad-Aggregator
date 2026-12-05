'use client';

import type { Address } from 'viem';
import { DEFAULT_CHAIN_ID } from '@/api/chains';
import { getChainTradingContracts } from './chain-contracts';
import { useQuoterSimulation } from './use-quoter-simulation';
import { v3QuoterAbi } from './v3QuoterAbi';
import { decodeTradeError } from './decodeTradeError';

export interface V3SwapQuoteParams {
  tokenIn: Address | undefined;
  tokenOut: Address | undefined;
  fee: number | null;
  amountIn: bigint;
  chainId?: number;
}

export interface V3SwapQuoteResult {
  outputAmount: bigint | null;
  isLoading: boolean;
  errorMessage: string | null;
}

// Unlike the old use-swap-quote.ts this replaces, this quote is fully decoupled from the
// connected account's approval state — the chain's V3 Quoter needs no allowance at all, so there
// is no recipient/account parameter and no need for pre-approval-revert workarounds.
export function useV3SwapQuote({ tokenIn, tokenOut, fee, amountIn, chainId = DEFAULT_CHAIN_ID }: V3SwapQuoteParams): V3SwapQuoteResult {
  const quoterAddress = getChainTradingContracts(chainId)?.v3Quoter;
  const enabled = Boolean(quoterAddress && tokenIn && tokenOut && fee !== null && amountIn > 0n);
  const { data, isLoading, error } = useQuoterSimulation<readonly [bigint, bigint, number, bigint]>({
    address: quoterAddress,
    abi: v3QuoterAbi,
    functionName: 'quoteExactInputSingle',
    args: enabled ? [{
      tokenIn: tokenIn as Address,
      tokenOut: tokenOut as Address,
      amountIn,
      fee: fee as number,
      sqrtPriceLimitX96: 0n,
    }] : undefined,
    enabled,
    chainId,
  });

  return {
    // data.result is [amountOut, sqrtPriceX96After, initializedTicksCrossed, gasEstimate] —
    // only amountOut is ever shown to a user or used to compute amountOutMinimum.
    outputAmount: data?.result?.[0] ?? null,
    isLoading,
    errorMessage: error ? decodeTradeError(error) : null,
  };
}
