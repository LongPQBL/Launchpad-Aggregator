const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const KNOWN_QUOTE_ASSETS: Readonly<Record<string, { symbol: string; logoUri: string }>> = {
  // Global Dollar (USDG) and Wrapped Ether (WETH) on Robinhood Chain: matches be/src/pools/tokenMetadata.ts STATIC_BY_CHAIN.
  '4663:0x5fc5360d0400a0fd4f2af552add042d716f1d168': { symbol: 'USDG', logoUri: '/images/tokens/usdg.png' },
  '4663:0x0bd7d308f8e1639fab988df18a8011f41eacad73': { symbol: 'WETH', logoUri: '/images/tokens/eth.svg' },
};

export function knownQuoteAsset(chainId: number | undefined, address: string): { symbol: string; logoUri: string } | null {
  const lower = address.toLowerCase();
  if (lower === ZERO_ADDRESS) return { symbol: 'ETH', logoUri: '/images/tokens/eth.svg' };
  if (chainId === undefined) return null;
  return KNOWN_QUOTE_ASSETS[`${chainId}:${lower}`] ?? null;
}

// The native asset has no on-chain or directory logo, so the zero address maps to a bundled icon; every other
// quote asset uses the logo the API resolved for it (null when none is known — the UI then shows a letter).
export function quoteLogoUri(address: string, logoUri: string | null, chainId?: number): string | null {
  if (logoUri !== null) return logoUri;
  return knownQuoteAsset(chainId, address)?.logoUri ?? null;
}
