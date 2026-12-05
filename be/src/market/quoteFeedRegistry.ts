import type { Address } from 'viem';
import { DEFAULT_CHAIN_ID, getChainConfig } from '../chains/registry.js';

// Chainlink's own list of the tokens it bridges (CCIP): it gives the contract address of a crypto token on a chain,
// which chain-specific asset directories (like Robinhood's stock tokens) do not carry. An address is matched to a
// feed by the symbol the directory lists for it, never by what a token calls itself on chain.
const CCIP_TOKENS_URL = 'https://docs.chain.link/api/ccip/v1/tokens?environment=mainnet';
const REFRESH_MS = 60 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

interface Asset { tokenSymbol?: unknown; tokenName?: unknown; logoUrl?: unknown; status?: unknown;
  deployments?: { chainId?: unknown; contractAddress?: unknown }[] }
interface Feed { name?: unknown; proxyAddress?: unknown }
export interface RobinhoodAssetMetadata { name: string | null; logoUri: string | null }

export interface QuoteFeedRegistryOptions {
  chainId?: number;
  assetsUrl?: string | null;
  feedsUrl?: string | null;
}

export interface QuoteFeedRegistry {
  resolve(address: string): Promise<Address | null>;
  resolveMetadata(address: string): Promise<RobinhoodAssetMetadata | null>;
  resolveSymbol(address: string): Promise<string | null>;
}

function feedSymbol(name: string): string | null {
  // Tokenized-stock feeds are named "Robinhood SYMBOL / USD" or "Robinhood SYMBOL-USD"; crypto
  // quote feeds (ETH, USDG, ...) use the same "SYMBOL / USD" suffix without that prefix.
  const match = /^(?:Robinhood )?([A-Z0-9]+)(?: \/ USD|-USD)$/i.exec(name);
  return match?.[1]?.toUpperCase() ?? null;
}

export function createQuoteFeedRegistry(
  fetchJson: (url: string) => Promise<unknown>,
  now: () => number = Date.now,
  options: QuoteFeedRegistryOptions = {},
): QuoteFeedRegistry {
  const chainId = options.chainId ?? DEFAULT_CHAIN_ID;
  const chainConfig = getChainConfig(chainId);
  const assetsUrl = options.assetsUrl !== undefined ? options.assetsUrl : (chainConfig?.assetDirectoryUrl ?? null);
  const feedsUrl = options.feedsUrl !== undefined ? options.feedsUrl : (chainConfig?.feedDirectoryUrl ?? null);
  let feeds = new Map<string, Address>();
  let metadata = new Map<string, RobinhoodAssetMetadata>();
  let symbols = new Map<string, string>();
  let expiresAt = 0;
  let inFlight: Promise<void> | null = null;

  async function refresh(): Promise<void> {
    if (!feedsUrl && !assetsUrl) {
      expiresAt = now() + REFRESH_MS;
      return;
    }
    const [assetsResponse, feedsResponse, ccipResponse] = await Promise.all([
      assetsUrl ? fetchJson(assetsUrl) : Promise.resolve({ assets: [] }),
      feedsUrl ? fetchJson(feedsUrl) : Promise.resolve([]),
      fetchJson(CCIP_TOKENS_URL).catch(() => null),
    ]);
    if (!assetsResponse || typeof assetsResponse !== 'object' || !('assets' in assetsResponse)
      || !Array.isArray(assetsResponse.assets) || !Array.isArray(feedsResponse)) throw new Error('Invalid quote feed registry response');
    const bySymbol = new Map<string, Address | null>();
    for (const raw of feedsResponse as Feed[]) {
      if (typeof raw.name !== 'string' || typeof raw.proxyAddress !== 'string' || !ADDRESS.test(raw.proxyAddress)) continue;
      const symbol = feedSymbol(raw.name);
      if (!symbol) continue;
      bySymbol.set(symbol, bySymbol.has(symbol) ? null : raw.proxyAddress as Address);
    }
    const nextFeeds = new Map<string, Address>();
    const nextMetadata = new Map<string, RobinhoodAssetMetadata>();
    const nextSymbols = new Map<string, string>();
    for (const asset of assetsResponse.assets as Asset[]) {
      if (asset.status !== 'ASSET_STATUS_ACTIVE' || typeof asset.tokenSymbol !== 'string' || !Array.isArray(asset.deployments)) continue;
      const feed = bySymbol.get(asset.tokenSymbol.toUpperCase());
      const assetMetadata: RobinhoodAssetMetadata = {
        name: typeof asset.tokenName === 'string' ? asset.tokenName : null,
        logoUri: typeof asset.logoUrl === 'string' ? asset.logoUrl : null,
      };
      for (const deployment of asset.deployments) {
        if (deployment.chainId === chainId && typeof deployment.contractAddress === 'string' && ADDRESS.test(deployment.contractAddress)) {
          const key = deployment.contractAddress.toLowerCase();
          if (feed) nextFeeds.set(key, feed);
          nextMetadata.set(key, assetMetadata);
          nextSymbols.set(key, asset.tokenSymbol.toUpperCase());
        }
      }
    }
    // Crypto tokens of the CCIP directory on this chain; an address the asset directory already maps keeps its mapping.
    const ccipTokens = (ccipResponse as { data?: Record<string, Record<string, { tokenAddress?: unknown }>> } | null)?.data;
    if (ccipTokens && typeof ccipTokens === 'object') {
      const chainKey = String(chainId);
      for (const [symbol, chains] of Object.entries(ccipTokens)) {
        const tokenAddress = chains?.[chainKey]?.tokenAddress;
        const feed = bySymbol.get(symbol.toUpperCase());
        if (typeof tokenAddress !== 'string' || !ADDRESS.test(tokenAddress) || !feed) continue;
        const key = tokenAddress.toLowerCase();
        if (!nextFeeds.has(key)) nextFeeds.set(key, feed);
      }
    }
    feeds = nextFeeds;
    metadata = nextMetadata;
    symbols = nextSymbols;
    expiresAt = now() + REFRESH_MS;
  }

  return {
    async resolve(address: string): Promise<Address | null> {
      if (!ADDRESS.test(address)) return null;
      if (now() >= expiresAt) {
        inFlight ??= refresh().finally(() => { inFlight = null; });
        try { await inFlight; } catch {
          expiresAt = now() + RETRY_MS;
          return feeds.get(address.toLowerCase()) ?? null;
        }
      }
      return feeds.get(address.toLowerCase()) ?? null;
    },
    async resolveMetadata(address: string): Promise<RobinhoodAssetMetadata | null> {
      if (!ADDRESS.test(address)) return null;
      if (now() >= expiresAt) {
        inFlight ??= refresh().finally(() => { inFlight = null; });
        try { await inFlight; } catch {
          expiresAt = now() + RETRY_MS;
          return metadata.get(address.toLowerCase()) ?? null;
        }
      }
      return metadata.get(address.toLowerCase()) ?? null;
    },
    async resolveSymbol(address: string): Promise<string | null> {
      if (!ADDRESS.test(address)) return null;
      if (now() >= expiresAt) {
        inFlight ??= refresh().finally(() => { inFlight = null; });
        try { await inFlight; } catch { expiresAt = now() + RETRY_MS; }
      }
      return symbols.get(address.toLowerCase()) ?? null;
    },
  };
}

async function defaultFetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(3_000) });
  if (!response.ok) throw new Error(`Quote registry request failed: ${response.status}`);
  return response.json();
}

export const quoteFeedRegistry = createQuoteFeedRegistry(defaultFetchJson);

const registryByChain = new Map<number, QuoteFeedRegistry>([[DEFAULT_CHAIN_ID, quoteFeedRegistry]]);

/** Returns a cached quote/asset directory registry scoped to `chainId` using `CHAIN_CONFIGS`. */
export function getQuoteFeedRegistryForChain(chainId: number): QuoteFeedRegistry {
  let registry = registryByChain.get(chainId);
  if (!registry) {
    registry = createQuoteFeedRegistry(defaultFetchJson, Date.now, { chainId });
    registryByChain.set(chainId, registry);
  }
  return registry;
}
