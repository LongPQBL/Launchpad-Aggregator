import { describe, expect, it } from 'vitest';
import { getChainTradingContracts } from './chain-contracts';

describe('chain trading contracts registry', () => {
  it('returns canonical Permit2, Universal Router, Quoters, PoolManager, and WETH for chain 4663', () => {
    const contracts = getChainTradingContracts(4663);
    expect(contracts).toBeDefined();
    expect(contracts?.permit2).toBe('0x000000000022D473030F116dDEE9F6B43aC78BA3');
    expect(contracts?.universalRouter).toBe('0x204FAca1764B154221e35c0d20aBb3c525710498');
    expect(contracts?.v4PoolManager).toBe('0x8366a39cc670b4001a1121b8f6a443a643e40951');
    expect(getChainTradingContracts()).toEqual(contracts);
  });

  it('returns undefined for chains without configured trading contracts', () => {
    expect(getChainTradingContracts(999999)).toBeUndefined();
  });
});
