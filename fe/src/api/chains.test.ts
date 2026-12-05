import { describe, expect, it } from 'vitest';
import {
  ACTIVE_CHAIN_IDS,
  DEFAULT_CHAIN_ID,
  ROADMAP_CHAIN_IDS,
  chainExplorerBase,
  chainIcon,
  chainName,
  chainNativeSymbol,
  getActiveChains,
  getChainMetadata,
  getRpcUpstreamForChain,
  isActiveChain,
} from './chains';

describe('frontend chain registry', () => {
  it('exposes Robinhood Chain as active default and keeps roadmap chains inactive until onboarded', () => {
    expect(DEFAULT_CHAIN_ID).toBe(4663);
    expect(ACTIVE_CHAIN_IDS).toEqual([4663]);
    expect(getActiveChains().map((chain) => chain.id)).toEqual([4663]);
    expect(isActiveChain(4663)).toBe(true);
    expect(isActiveChain(8453)).toBe(false);
    expect(isActiveChain(1)).toBe(false);
    expect(isActiveChain(undefined)).toBe(false);
    expect(ROADMAP_CHAIN_IDS).toContain(4663);
    expect(ROADMAP_CHAIN_IDS).toContain(8453);
  });

  it('resolves chain names, native symbols, icons, and explorers with safe fallbacks for unknown chains', () => {
    expect(chainName(4663)).toBe('Robinhood Chain');
    expect(chainNativeSymbol(4663)).toBe('ETH');
    expect(chainIcon(4663)).toBe('/images/chains/robinhood-chain.png');
    expect(chainExplorerBase(4663)).toBe('https://robinhoodchain.blockscout.com');

    expect(chainName(56)).toBe('BNB Smart Chain');
    expect(chainNativeSymbol(56)).toBe('BNB');
    expect(chainIcon(8453)).toBe('/images/chains/base.png');
    expect(chainExplorerBase(8453)).toBe('https://basescan.org');

    // Unregistered chains return safe defaults and hide icons/explorers.
    expect(chainName(1)).toBe('Chain 1');
    expect(chainIcon(1)).toBeUndefined();
    expect(chainExplorerBase(1)).toBeUndefined();
    expect(getChainMetadata(999999)).toBeUndefined();
  });

  it('resolves RPC upstream only for active chains using env override with public fallback', () => {
    expect(getRpcUpstreamForChain(4663, { RH_HTTP_RPC_URL: 'https://private.rpc.test' })).toBe('https://private.rpc.test');
    expect(getRpcUpstreamForChain(4663, {})).toBe('https://rpc.mainnet.chain.robinhood.com');
    // Inactive/unknown chains are rejected by the RPC proxy.
    expect(getRpcUpstreamForChain(8453, { BASE_HTTP_RPC_URL: 'https://base.rpc.test' })).toBeUndefined();
    expect(getRpcUpstreamForChain(1, {})).toBeUndefined();
  });
});
