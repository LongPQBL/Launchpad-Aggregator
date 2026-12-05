import type { Address, Chain } from 'viem';
import { robinhood } from './robinhood.js';

/** Canonical DEX / wrapped-native contract addresses for a single EVM chain. */
export interface ChainContracts {
  wrappedNative: Address;
  v2Factory: Address | null;
  v2DeploymentBlock: bigint | null;
  v3Factory: Address | null;
  v3DeploymentBlock: bigint | null;
  v4PoolManager: Address | null;
  v4ReservesLens: Address | null;
}

// The single list of chains the backend knows about. Code that needs "is this chain supported", a chain's name,
// its canonical DEX addresses, or which environment variable holds its RPC URL reads it from here instead of
// comparing against a literal chain id. Adding a chain = add an entry here (plus its viem chain definition,
// FE registry entry, launchpad adapter sources and Envio config — see docs/ADDING_CHAIN_OR_LAUNCHPAD.md).
export interface ChainConfig {
  id: number;
  name: string;
  nativeSymbol: string;
  nativeDecimals: number;
  viemChain: Chain;
  /** Environment variable holding this chain's HTTP RPC URL; falls back to `defaultRpcUrl`. */
  rpcUrlEnvVar: string;
  /** Optional environment variable holding this chain's WebSocket RPC URL (used by the fast lane). */
  wsUrlEnvVar?: string;
  defaultRpcUrl: string;
  explorerBaseUrl: string | null;
  contracts: ChainContracts;
  /** Optional Chainlink reference-data-directory feed JSON URL for automatic quote-asset pricing. */
  feedDirectoryUrl?: string | null;
  /** Optional chain-specific asset metadata directory URL. */
  assetDirectoryUrl?: string | null;
}

export const DEFAULT_CHAIN_ID = robinhood.id;

export const CHAIN_CONFIGS: readonly ChainConfig[] = [
  {
    id: robinhood.id,
    name: robinhood.name,
    nativeSymbol: robinhood.nativeCurrency.symbol,
    nativeDecimals: robinhood.nativeCurrency.decimals,
    viemChain: robinhood,
    rpcUrlEnvVar: 'RH_HTTP_RPC_URL',
    wsUrlEnvVar: 'RH_WS_RPC_URL',
    defaultRpcUrl: robinhood.rpcUrls.default.http[0],
    explorerBaseUrl: robinhood.blockExplorers.default.url,
    contracts: {
      wrappedNative: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73',
      v2Factory: '0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f',
      v2DeploymentBlock: 8928n,
      v3Factory: '0x1f7d7550b1b028f7571e69a784071f0205fd2efa',
      v3DeploymentBlock: 8930n,
      v4PoolManager: '0x8366a39cc670b4001a1121b8f6a443a643e40951',
      v4ReservesLens: '0x0000001b173C3bbF3984D417d8614E3eed34865B',
    },
    feedDirectoryUrl: 'https://reference-data-directory.vercel.app/feeds-robinhood-mainnet.json',
    assetDirectoryUrl: 'https://api.robinhood.com/rhj/assets',
  },
];

export function getChainConfig(chainId: number): ChainConfig | undefined {
  return CHAIN_CONFIGS.find((chain) => chain.id === chainId);
}

export function getChainContracts(chainId: number): ChainContracts | undefined {
  return getChainConfig(chainId)?.contracts;
}

export function getSupportedChainIds(): readonly number[] {
  return CHAIN_CONFIGS.map((chain) => chain.id);
}

export function isSupportedChain(chainId: number): boolean {
  return getChainConfig(chainId) !== undefined;
}

export function rpcUrlFor(chain: ChainConfig, env: Record<string, string | undefined>): string {
  return env[chain.rpcUrlEnvVar] || chain.defaultRpcUrl;
}

export function wsUrlFor(chain: ChainConfig, env: Record<string, string | undefined>): string | undefined {
  return chain.wsUrlEnvVar ? (env[chain.wsUrlEnvVar] || undefined) : undefined;
}

/**
 * A viem client knows which chain it talks to. Reading chain A's contracts through chain B's client returns a
 * plausible-looking wrong answer rather than an error, so every chain-scoped read checks this first. Clients
 * that do not declare a chain (test doubles) are accepted.
 */
export function assertClientMatchesChain(client: { chain?: { id: number } | undefined }, chainId: number): void {
  if (client.chain !== undefined && client.chain.id !== chainId) {
    throw new Error(`RPC client is for chain ${client.chain.id}, not chain ${chainId}`);
  }
}
