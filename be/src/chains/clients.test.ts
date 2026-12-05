import { describe, expect, it, vi } from 'vitest';
import { createChainClientRegistry, hasLiveRpc, resolveChainClient } from './clients.js';
import { CHAIN_CONFIGS, DEFAULT_CHAIN_ID } from './registry.js';
import type { UsdPriceClient } from '../market/usdPricing.js';

describe('chain client registry and resolution', () => {
  it('resolves matching single client and rejects cross-chain client to prevent wrong-chain reads', () => {
    const rhClient: UsdPriceClient = { chain: { id: 4663 }, readContract: vi.fn(), getBlockNumber: vi.fn() };
    const chainlessMock: UsdPriceClient = { readContract: vi.fn() };

    expect(resolveChainClient(rhClient, 4663)).toBe(rhClient);
    expect(resolveChainClient(rhClient, 8453)).toBeUndefined();
    expect(resolveChainClient(chainlessMock, 4663)).toBe(chainlessMock);
    expect(resolveChainClient(chainlessMock, 8453)).toBe(chainlessMock);
    expect(resolveChainClient(undefined, 4663)).toBeUndefined();
  });

  it('routes by chainId through a function provider and rejects mismatched returned clients', () => {
    const c4663: UsdPriceClient = { chain: { id: 4663 }, readContract: vi.fn(), getBlockNumber: vi.fn() };
    const c8453: UsdPriceClient = { chain: { id: 8453 }, readContract: vi.fn(), getBlockNumber: vi.fn() };
    const lookup = (chainId: number) => (chainId === 4663 ? c4663 : chainId === 8453 ? c8453 : undefined);

    expect(resolveChainClient(lookup, 4663)).toBe(c4663);
    expect(resolveChainClient(lookup, 8453)).toBe(c8453);
    expect(resolveChainClient(lookup, 1)).toBeUndefined();
    expect(resolveChainClient(() => c4663, 8453)).toBeUndefined();
  });

  it('detects live RPC capability for both single clients and chain providers', () => {
    expect(hasLiveRpc(undefined)).toBe(false);
    expect(hasLiveRpc({ readContract: vi.fn() })).toBe(false);
    expect(hasLiveRpc({ readContract: vi.fn(), getBlockNumber: vi.fn() })).toBe(true);
    expect(hasLiveRpc(() => undefined)).toBe(true);
  });

  it('creates one public client per configured chain and cleans up keep-warm timers', () => {
    const registry = createChainClientRegistry({ RH_HTTP_RPC_URL: 'https://rpc.example.test' });
    expect(registry.all().map((entry) => entry.chain.id)).toEqual(CHAIN_CONFIGS.map((chain) => chain.id));
    expect(registry.get(DEFAULT_CHAIN_ID)?.chain.id).toBe(DEFAULT_CHAIN_ID);
    expect(registry.resolve(DEFAULT_CHAIN_ID)?.chain?.id).toBe(DEFAULT_CHAIN_ID);
    expect(registry.resolve(999_999)).toBeUndefined();

    const stop = registry.startKeepWarm({ RPC_KEEP_WARM_MS: '0' });
    expect(() => stop()).not.toThrow();
  });
});
