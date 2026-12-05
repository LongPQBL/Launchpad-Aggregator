import type { Address } from 'viem';
import { DEFAULT_CHAIN_ID } from '@/api/chains';
import { PERMIT2_ADDRESS } from './permit2Abi';
import { UNIVERSAL_ROUTER_ADDRESS } from './universalRouterAbi';
import { V3_QUOTER_ADDRESS } from './v3QuoterAbi';
import { WETH_ADDRESS } from './v3SwapEncoding';
import { V4_QUOTER_ADDRESS } from './v4QuoterAbi';
import { V4_POOL_MANAGER_ADDRESS } from './v4SwapEncoding';

/** Per-chain DEX, quoter, Permit2, and wrapped-native contract addresses used by the trading panels. */
export interface ChainTradingContracts {
  permit2: Address;
  universalRouter: Address;
  wrappedNative: Address;
  v3Quoter: Address;
  v4Quoter: Address;
  v4PoolManager: Address;
}

export const CHAIN_TRADING_CONTRACTS: Readonly<Record<number, ChainTradingContracts>> = {
  4663: {
    permit2: PERMIT2_ADDRESS,
    universalRouter: UNIVERSAL_ROUTER_ADDRESS,
    wrappedNative: WETH_ADDRESS,
    v3Quoter: V3_QUOTER_ADDRESS,
    v4Quoter: V4_QUOTER_ADDRESS,
    v4PoolManager: V4_POOL_MANAGER_ADDRESS,
  },
};

export function getChainTradingContracts(chainId: number = DEFAULT_CHAIN_ID): ChainTradingContracts | undefined {
  return CHAIN_TRADING_CONTRACTS[chainId];
}
