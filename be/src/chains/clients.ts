import { createPublicClient, http, type Chain, type HttpTransport, type PublicClient } from 'viem';
import type { UsdPriceClient } from '../market/usdPricing.js';
import { startRpcKeepWarm } from './keepWarm.js';
import { CHAIN_CONFIGS, rpcUrlFor, type ChainConfig } from './registry.js';

/**
 * Either a single chain-scoped client (used directly in single-chain scripts and unit tests) or a chain-aware
 * lookup function (used in the multi-chain API server and shared workers).
 */
export type RpcClientProvider = UsdPriceClient | ((chainId: number) => UsdPriceClient | undefined);

export interface ChainClientEntry {
  chain: ChainConfig;
  client: PublicClient<HttpTransport, Chain>;
}

export interface ChainClientRegistry {
  get(chainId: number): PublicClient<HttpTransport, Chain> | undefined;
  /** Bound lookup function compatible with `RpcClientProvider`. */
  readonly resolve: (chainId: number) => UsdPriceClient | undefined;
  all(): readonly ChainClientEntry[];
  /** Starts keep-warm heartbeats for every registered chain and returns a single stop callback. */
  startKeepWarm(env?: NodeJS.ProcessEnv): () => void;
}

/**
 * Creates a viem HTTP public client for any registered chain without viem's client-wide auto-batching
 * (see `chains/robinhood.ts`: unrelated concurrent calls must not be merged into one JSON-RPC batch).
 */
export function createChainPublicClient(
  chain: ChainConfig,
  env: Record<string, string | undefined> = process.env,
): PublicClient<HttpTransport, Chain> {
  return createPublicClient({
    chain: chain.viemChain,
    transport: http(rpcUrlFor(chain, env), { retryCount: 5, retryDelay: 500 }),
  });
}

/**
 * Builds one public client per configured chain in `CHAIN_CONFIGS` so multi-chain stores and workers route
 * every RPC read by `chainId` with zero hardcoded chain assumptions.
 */
export function createChainClientRegistry(
  env: Record<string, string | undefined> = process.env,
  chains: readonly ChainConfig[] = CHAIN_CONFIGS,
): ChainClientRegistry {
  const byChainId = new Map<number, ChainClientEntry>();
  for (const chain of chains) {
    byChainId.set(chain.id, { chain, client: createChainPublicClient(chain, env) });
  }
  const resolve = (chainId: number): UsdPriceClient | undefined => byChainId.get(chainId)?.client as unknown as UsdPriceClient | undefined;
  return {
    get(chainId: number) {
      return byChainId.get(chainId)?.client;
    },
    resolve,
    all() {
      return [...byChainId.values()];
    },
    startKeepWarm(keepWarmEnv: NodeJS.ProcessEnv = process.env) {
      const stops = [...byChainId.values()].map(({ client }) => startRpcKeepWarm(client, keepWarmEnv));
      return () => {
        for (const stop of stops) stop();
      };
    },
  };
}

/**
 * Resolves the RPC client for `chainId` from either a single client or a chain lookup function.
 * Never returns a client that explicitly belongs to a different chain, preventing silent cross-chain misreads.
 * Chainless test doubles (`client.chain === undefined`) remain accepted.
 */
export function resolveChainClient(provider: RpcClientProvider | undefined, chainId: number): UsdPriceClient | undefined {
  if (!provider) return undefined;
  const client = typeof provider === 'function' ? provider(chainId) : provider;
  if (!client) return undefined;
  if (client.chain !== undefined && client.chain.id !== chainId) return undefined;
  return client;
}

/** True when the provider can serve live chain reads (a registry lookup or a client with `getBlockNumber`). */
export function hasLiveRpc(provider: RpcClientProvider | undefined): boolean {
  if (!provider) return false;
  return typeof provider === 'function' || typeof provider.getBlockNumber === 'function';
}
