import { defineChain, type Chain } from 'viem';
import { createConfig, http, type Transport } from 'wagmi';
import { injected } from 'wagmi/connectors';
import { DEFAULT_CHAIN_ID, getActiveChains, getChainMetadata, type ChainMetadata } from '@/api/chains';

function toViemChain(meta: ChainMetadata): Chain {
  const rpcUrl = meta.defaultRpcUrl ?? '';
  return defineChain({
    id: meta.id,
    name: meta.name,
    nativeCurrency: {
      name: meta.nativeSymbol === 'ETH' ? 'Ether' : meta.nativeSymbol,
      symbol: meta.nativeSymbol,
      decimals: meta.nativeDecimals,
    },
    rpcUrls: { default: { http: rpcUrl ? [rpcUrl] : [] } },
    ...(meta.explorerBase
      ? { blockExplorers: { default: { name: meta.explorerName ?? 'Explorer', url: meta.explorerBase } } }
      : {}),
  });
}

// In the browser each chain is read through this app's /api/rpc?chainId=<id> (the provider's URL, with its key,
// stays on the server); on the server, and as the URL offered to a wallet when adding the chain, the public RPC is used.
function readTransportUrl(meta: ChainMetadata): string {
  if (typeof window === 'undefined') return meta.defaultRpcUrl ?? '';
  return meta.id === DEFAULT_CHAIN_ID
    ? `${window.location.origin}/api/rpc`
    : `${window.location.origin}/api/rpc?chainId=${meta.id}`;
}

const activeMeta = getActiveChains();
export const activeViemChains = activeMeta.map(toViemChain);

const defaultMeta = getChainMetadata(DEFAULT_CHAIN_ID)!;
export const robinhoodChain = activeViemChains.find((chain) => chain.id === DEFAULT_CHAIN_ID) ?? toViemChain(defaultMeta);

export function getViemChain(chainId: number): Chain | undefined {
  return activeViemChains.find((chain) => chain.id === chainId);
}

const transports: Record<number, Transport> = {};
for (const meta of activeMeta) {
  transports[meta.id] = http(readTransportUrl(meta));
}

export const walletConfig = createConfig({
  chains: activeViemChains as unknown as readonly [Chain, ...Chain[]],
  connectors: [injected()],
  multiInjectedProviderDiscovery: true,
  ssr: true,
  transports,
});
