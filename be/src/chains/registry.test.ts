import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CHAIN_ID,
  assertClientMatchesChain,
  getChainConfig,
  getChainContracts,
  getSupportedChainIds,
  isSupportedChain,
  rpcUrlFor,
  wsUrlFor,
} from './registry.js';

describe('chain registry', () => {
  it('knows Robinhood Chain with its canonical DEX contracts and nothing else yet', () => {
    expect(DEFAULT_CHAIN_ID).toBe(4663);
    expect(getSupportedChainIds()).toEqual([4663]);
    expect(isSupportedChain(4663)).toBe(true);
    expect(isSupportedChain(1)).toBe(false);
    expect(getChainConfig(4663)).toMatchObject({ name: 'Robinhood Chain', nativeSymbol: 'ETH', nativeDecimals: 18 });
    expect(getChainContracts(4663)).toMatchObject({
      wrappedNative: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73',
      v3Factory: '0x1f7d7550b1b028f7571e69a784071f0205fd2efa',
      v2Factory: '0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f',
      v4PoolManager: '0x8366a39cc670b4001a1121b8f6a443a643e40951',
    });
    expect(getChainContracts(1)).toBeUndefined();
  });

  it('takes HTTP and WS RPC URLs from the chain\'s environment variables, falling back cleanly', () => {
    const chain = getChainConfig(4663)!;
    expect(rpcUrlFor(chain, { RH_HTTP_RPC_URL: 'https://private.example' })).toBe('https://private.example');
    expect(rpcUrlFor(chain, {})).toBe(chain.defaultRpcUrl);
    expect(wsUrlFor(chain, { RH_WS_RPC_URL: 'wss://ws.example' })).toBe('wss://ws.example');
    expect(wsUrlFor(chain, {})).toBeUndefined();
  });

  it('rejects a client that belongs to another chain, and accepts one that declares no chain', () => {
    expect(() => assertClientMatchesChain({ chain: { id: 1 } }, 4663)).toThrow('chain 1, not chain 4663');
    expect(() => assertClientMatchesChain({ chain: { id: 4663 } }, 4663)).not.toThrow();
    expect(() => assertClientMatchesChain({}, 4663)).not.toThrow();
  });
});
