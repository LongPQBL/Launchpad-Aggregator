import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, parseAbi, zeroAddress, type Address } from 'viem';
import { DEFAULT_CHAIN_ID, getChainConfig } from '../chains/registry.js';
import type { UsdPriceClient } from '../market/usdPricing.js';

const MAX_TOKEN_METADATA_CACHE_ENTRIES = 10_000;

function isTerminalContractMiss(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false;
  return Boolean(error.walk((e) => e instanceof ContractFunctionRevertedError || e instanceof ContractFunctionZeroDataError));
}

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

  async function resolveUncached(address: Address): Promise<{ meta: TokenMetadata; cacheable: boolean }> {
    let hadTransientFailure = false;
    const readStr = (functionName: 'name' | 'symbol') =>
      rpcClient.readContract({ address, abi: erc20MetadataAbi, functionName }).catch((error: unknown) => {
        if (!isTerminalContractMiss(error)) hadTransientFailure = true;
        return null;
      });
    const readAsset = () =>
      assetRegistry.resolveMetadata(address).catch(() => {
        hadTransientFailure = true;
        return null;
      });
    const [name, symbol, asset] = await Promise.all([readStr('name'), readStr('symbol'), readAsset()]);
    const meta: TokenMetadata = {
      name: typeof name === 'string' && name ? name : (asset?.name ?? null),
      symbol: typeof symbol === 'string' && symbol ? symbol : null,
      logoUri: asset?.logoUri ?? null,
    };
    const allNull = meta.name === null && meta.symbol === null && meta.logoUri === null;
    return { meta, cacheable: !hadTransientFailure && !allNull };
  }

  return {
    resolve(address: string): Promise<TokenMetadata> {
      const lower = address.toLowerCase();
      if (lower === zeroAddress) return Promise.resolve(nativeMetadata);
      const known = STATIC_BY_CHAIN[`${chainId}:${lower}`];
      if (known) return Promise.resolve(known);
      let pending = cache.get(lower);
      if (!pending) {
        if (cache.size >= MAX_TOKEN_METADATA_CACHE_ENTRIES) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        const resolved = resolveUncached(address as Address);
        pending = resolved.then((r) => r.meta);
        cache.set(lower, pending);
        // Never poison the process cache permanently on a partial or total transient RPC/registry failure (e.g. 429 or 3s timeout).
        void resolved.then(({ cacheable }) => {
          if (!cacheable && cache.get(lower) === pending) cache.delete(lower);
        });
      }
      return pending;
    },
  };
}
