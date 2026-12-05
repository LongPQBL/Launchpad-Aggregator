/**
 * Single source of truth for chains in the frontend.
 * Adding a new active chain = add (or flip `active: true` on) its entry in `CHAIN_REGISTRY` below,
 * add its DEX contract addresses in `fe/src/trading/chain-contracts.ts`, and mirror it in `be/src/chains/registry.ts`.
 */
export interface ChainMetadata {
  id: number;
  name: string;
  nativeSymbol: string;
  nativeDecimals: number;
  icon: string;
  explorerBase?: string;
  explorerName?: string;
  /** True when the chain is actively indexed and selectable in wallet/RPC routing; false for roadmap filter placeholders. */
  active: boolean;
  /** Public fallback HTTP RPC URL (used on SSR and when adding the chain to a wallet). */
  defaultRpcUrl?: string;
  /** Server-side environment variable holding this chain's private/keyed HTTP RPC URL for `/api/rpc`. */
  rpcUrlEnvVar?: string;
}

export const DEFAULT_CHAIN_ID = 4663;

export const CHAIN_REGISTRY: Readonly<Record<number, ChainMetadata>> = {
  4663: {
    id: 4663,
    name: 'Robinhood Chain',
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    icon: '/images/chains/robinhood-chain.png',
    explorerBase: 'https://robinhoodchain.blockscout.com',
    explorerName: 'Blockscout',
    active: true,
    defaultRpcUrl: 'https://rpc.mainnet.chain.robinhood.com',
    rpcUrlEnvVar: 'RH_HTTP_RPC_URL',
  },
  8453: {
    id: 8453,
    name: 'Base',
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    icon: '/images/chains/base.png',
    explorerBase: 'https://basescan.org',
    explorerName: 'BaseScan',
    active: false,
    defaultRpcUrl: 'https://mainnet.base.org',
    rpcUrlEnvVar: 'BASE_HTTP_RPC_URL',
  },
  42161: {
    id: 42161,
    name: 'Arbitrum',
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    icon: '/images/chains/arbitrum.png',
    explorerBase: 'https://arbiscan.io',
    explorerName: 'Arbiscan',
    active: false,
    defaultRpcUrl: 'https://arb1.arbitrum.io/rpc',
    rpcUrlEnvVar: 'ARBITRUM_HTTP_RPC_URL',
  },
  5042: {
    id: 5042,
    name: 'Arc',
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    icon: '/images/chains/arc.jpeg',
    active: false,
    rpcUrlEnvVar: 'ARC_HTTP_RPC_URL',
  },
  4326: {
    id: 4326,
    name: 'MegaETH',
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    icon: '/images/chains/megaeth.webp',
    active: false,
    rpcUrlEnvVar: 'MEGAETH_HTTP_RPC_URL',
  },
  143: {
    id: 143,
    name: 'Monad',
    nativeSymbol: 'MON',
    nativeDecimals: 18,
    icon: '/images/chains/monad.png',
    active: false,
    rpcUrlEnvVar: 'MONAD_HTTP_RPC_URL',
  },
  1155: {
    id: 1155,
    name: 'Intuition',
    nativeSymbol: 'TRUST',
    nativeDecimals: 18,
    icon: '/images/chains/intuition.jpg',
    active: false,
    rpcUrlEnvVar: 'INTUITION_HTTP_RPC_URL',
  },
  988: {
    id: 988,
    name: 'Stable',
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    icon: '/images/chains/stable.png',
    active: false,
    rpcUrlEnvVar: 'STABLE_HTTP_RPC_URL',
  },
  4200: {
    id: 4200,
    name: 'Merlin',
    nativeSymbol: 'BTC',
    nativeDecimals: 18,
    icon: '/images/chains/merlin.webp',
    explorerBase: 'https://scan.merlinchain.io',
    explorerName: 'Merlin Scan',
    active: false,
    rpcUrlEnvVar: 'MERLIN_HTTP_RPC_URL',
  },
  56: {
    id: 56,
    name: 'BNB Smart Chain',
    nativeSymbol: 'BNB',
    nativeDecimals: 18,
    icon: '/images/chains/bnb-smart-chain.png',
    explorerBase: 'https://bscscan.com',
    explorerName: 'BscScan',
    active: false,
    defaultRpcUrl: 'https://bsc-dataseed.binance.org',
    rpcUrlEnvVar: 'BSC_HTTP_RPC_URL',
  },
};

// Every chain offered in the chain filters, indexed or not yet (a filter on a not-yet-indexed chain simply shows nothing).
export const ROADMAP_CHAIN_IDS = [4663, 8453, 42161, 5042, 4326, 143, 1155, 988, 4200, 56] as const;

export function getChainMetadata(chainId: number): ChainMetadata | undefined {
  return CHAIN_REGISTRY[chainId];
}

export function getActiveChains(): readonly ChainMetadata[] {
  return ROADMAP_CHAIN_IDS.map((id) => CHAIN_REGISTRY[id]).filter((chain): chain is ChainMetadata => Boolean(chain?.active));
}

export const ACTIVE_CHAIN_IDS: readonly number[] = getActiveChains().map((chain) => chain.id);

export function isActiveChain(chainId: number | undefined): boolean {
  return chainId !== undefined && Boolean(CHAIN_REGISTRY[chainId]?.active);
}

/** Resolves the upstream HTTP RPC URL for an active chain from server env, falling back to its public RPC. */
export function getRpcUpstreamForChain(chainId: number, env: Record<string, string | undefined> = process.env): string | undefined {
  const chain = CHAIN_REGISTRY[chainId];
  if (!chain?.active) return undefined;
  const fromEnv = chain.rpcUrlEnvVar ? env[chain.rpcUrlEnvVar] : undefined;
  return fromEnv || chain.defaultRpcUrl;
}

export function chainName(chainId: number): string {
  return CHAIN_REGISTRY[chainId]?.name ?? `Chain ${chainId}`;
}

export function chainNativeSymbol(chainId: number): string {
  return CHAIN_REGISTRY[chainId]?.nativeSymbol ?? 'ETH';
}

export function chainIcon(chainId: number): string | undefined {
  return CHAIN_REGISTRY[chainId]?.icon;
}

export function chainExplorerBase(chainId: number): string | undefined {
  return CHAIN_REGISTRY[chainId]?.explorerBase;
}
