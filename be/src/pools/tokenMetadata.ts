import { parseAbi, zeroAddress, type Address } from 'viem';
import { DEFAULT_CHAIN_ID, getChainConfig } from '../chains/registry.js';
import type { UsdPriceClient } from '../market/usdPricing.js';

export interface TokenMetadata { symbol: string | null; name: string | null; logoUri: string | null }

export interface AssetMetadataRegistry {
  resolveMetadata(address: string): Promise<{ name: string | null; logoUri: string | null } | null>;
}

const erc20MetadataAbi = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
]);

// Quote/pool-currency tokens are not launchpad-minted, so unlike a launch token they never have a
// custom `logo()` function — name/symbol come from the standard ERC20 read any token supports, and
// logo comes from the chain's asset directory (AssetMetadataRegistry) or bundled per-chain entries.
// A resolved address's metadata is immutable for the process lifetime (an ERC20's name/symbol
// never change), so this is a plain never-expiring cache.
const STATIC_BY_CHAIN: Readonly<Record<string, TokenMetadata>> = {
  // Global Dollar (USDG) and Wrapped Ether (WETH) on Robinhood Chain are not in the stock asset directory; bundle by chain + address, never by symbol.
  '4663:0x5fc5360d0400a0fd4f2af552add042d716f1d168': { symbol: 'USDG', name: 'Global Dollar', logoUri: '/images/tokens/usdg.png' },
  '4663:0x0bd7d308f8e1639fab988df18a8011f41eacad73': { symbol: 'WETH', name: 'Wrapped Ether', logoUri: '/images/tokens/eth.svg' },
};

function nativeMetadataForChain(chainId: number): TokenMetadata {
  const chain = getChainConfig(chainId);
  const symbol = chain?.nativeSymbol ?? 'ETH';
  const name = chain?.viemChain.nativeCurrency.name ?? 'Ether';
  return { symbol, name, logoUri: symbol === 'ETH' ? '/images/tokens/eth.svg' : null };
}

export function createTokenMetadataResolver(rpcClient: UsdPriceClient, assetRegistry: AssetMetadataRegistry):
{ resolve(address: string): Promise<TokenMetadata> } {
  const chainId = rpcClient.chain?.id ?? DEFAULT_CHAIN_ID;
  const nativeMetadata = nativeMetadataForChain(chainId);
  const cache = new Map<string, Promise<TokenMetadata>>();

  async function resolveUncached(address: Address): Promise<TokenMetadata> {
    const [name, symbol, asset] = await Promise.all([
      rpcClient.readContract({ address, abi: erc20MetadataAbi, functionName: 'name' }).catch(() => null),
      rpcClient.readContract({ address, abi: erc20MetadataAbi, functionName: 'symbol' }).catch(() => null),
      assetRegistry.resolveMetadata(address).catch(() => null),
    ]);
    return {
      name: typeof name === 'string' && name ? name : (asset?.name ?? null),
      symbol: typeof symbol === 'string' && symbol ? symbol : null,
      logoUri: asset?.logoUri ?? null,
    };
  }

  return {
    resolve(address: string): Promise<TokenMetadata> {
      const lower = address.toLowerCase();
      if (lower === zeroAddress) return Promise.resolve(nativeMetadata);
      const known = STATIC_BY_CHAIN[`${chainId}:${lower}`];
      if (known) return Promise.resolve(known);
      let pending = cache.get(lower);
      if (!pending) {
        pending = resolveUncached(address as Address);
        cache.set(lower, pending);
        // Never poison the process cache permanently on a transient RPC outage/429 that leaves every field null.
        void pending.then((meta) => {
          if (meta.name === null && meta.symbol === null && meta.logoUri === null && cache.get(lower) === pending) {
            cache.delete(lower);
          }
        });
      }
      return pending;
    },
  };
}
