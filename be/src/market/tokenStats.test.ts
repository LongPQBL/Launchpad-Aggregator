import { describe, expect, it, vi } from 'vitest';
import { ContractFunctionRevertedError, HttpRequestError, type Address } from 'viem';
import { computeFdvUsd, DEAD_ADDRESS, readSupplyInfo, readTotalSupply } from './tokenStats.js';
import type { UsdPriceClient } from './usdPricing.js';

describe('readTotalSupply', () => {
  it('returns null instead of throwing when the token is not a standard ERC-20', async () => {
    const client: UsdPriceClient = { readContract: vi.fn().mockRejectedValue(new Error('execution reverted')) };
    const result = await readTotalSupply(client, '0x1111111111111111111111111111111111111111' as Address);
    expect(result).toBeNull();
  });

  it('reads totalSupply() for a standard token', async () => {
    const client: UsdPriceClient = { readContract: vi.fn().mockResolvedValue(1_000_000_000_000_000_000_000n) };
    const result = await readTotalSupply(client, '0x1111111111111111111111111111111111111111' as Address);
    expect(result).toBe(1_000_000_000_000_000_000_000n);
  });
});

describe('readSupplyInfo', () => {
  it('subtracts balanceOf(0x...dEaD) from totalSupply for circulatingSupply (matching Pons Market Cap)', async () => {
    const client: UsdPriceClient = {
      readContract: vi.fn().mockImplementation(async ({ functionName, args }) => {
        if (functionName === 'totalSupply') return 1_000_000_000n * 10n ** 18n;
        if (functionName === 'balanceOf' && args?.[0] === DEAD_ADDRESS) return 63_555_000n * 10n ** 18n;
        throw new Error(`unexpected ${functionName}`);
      }),
    };
    const info = await readSupplyInfo(client, '0x41560d89c7dbf3acdcae24230b5248b0bc7b9789' as Address);
    expect(info).toEqual({
      totalSupply: 1_000_000_000n * 10n ** 18n,
      circulatingSupply: 936_445_000n * 10n ** 18n,
    });
  });

  it('falls back to deadBalance = 0 only on a genuine contract revert', async () => {
    const client: UsdPriceClient = {
      readContract: vi.fn().mockImplementation(async ({ functionName }) => {
        if (functionName === 'totalSupply') return 500n * 10n ** 18n;
        throw new ContractFunctionRevertedError({ abi: [], functionName: 'balanceOf', message: 'execution reverted' });
      }),
    };
    const info = await readSupplyInfo(client, '0x41560d89c7dbf3acdcae24230b5248b0bc7b9789' as Address);
    expect(info).toEqual({ totalSupply: 500n * 10n ** 18n, circulatingSupply: 500n * 10n ** 18n });
  });

  it('returns null on transient transport/RPC errors on balanceOf(dead) instead of over-counting burned supply', async () => {
    const client: UsdPriceClient = {
      readContract: vi.fn().mockImplementation(async ({ functionName }) => {
        if (functionName === 'totalSupply') return 500n * 10n ** 18n;
        throw new HttpRequestError({ url: 'https://rpc.example', status: 429, details: 'Too Many Requests' });
      }),
    };
    const info = await readSupplyInfo(client, '0x41560d89c7dbf3acdcae24230b5248b0bc7b9789' as Address);
    expect(info).toBeNull();
  });
});

describe('computeFdvUsd', () => {
  it('returns null when the price numerator is unavailable', () => {
    expect(computeFdvUsd(1_000_000_000_000_000_000_000n, 18, null, 10n, 2691.70)).toBeNull();
  });

  it('returns null when the denominator is zero or non-positive (never returns Infinity)', () => {
    expect(computeFdvUsd(1_000_000_000_000_000_000_000n, 18, 10n, 0n, 2691.70)).toBeNull();
    expect(computeFdvUsd(1_000_000_000_000_000_000_000n, 18, -1n, 10n, 2691.70)).toBeNull();
    expect(computeFdvUsd(1_000_000_000_000_000_000_000n, 18, 10n, 10n, Number.NaN)).toBeNull();
  });

  it('returns null when the quote-asset USD price is unavailable', () => {
    expect(computeFdvUsd(1_000_000_000_000_000_000_000n, 18, 1n, 10_000n, null)).toBeNull();
  });

  it('multiplies total supply (in token units) by price-in-quote-asset by quote-asset USD price', () => {
    // 1000 tokens (18 decimals) * 0.0001 ETH/token * $2691.70/ETH = $269.17
    const result = computeFdvUsd(1_000n * 10n ** 18n, 18, 1n, 10_000n, 2691.70);
    expect(Number(result)).toBeCloseTo(269.17, 2);
  });

  it('does not underflow to zero for a price far smaller than 18 decimal places (fixed-decimal formatting would round it away)', () => {
    // A freshly launched curve's very first trade: price = 9e18 / 1e45 = 9e-27 quote per token.
    // 1e9 tokens (18 decimals) * 9e-27 ETH/token * $2700/ETH = 2.43e-14, tiny but not zero.
    const result = computeFdvUsd(1_000_000_000n * 10n ** 18n, 18, 9_000_000_000_000_000_000n,
      1_000_000_000_000_000_000_000_000_000_000_000_000_000_000_000n, 2700);
    expect(result).not.toBeNull();
    expect(result).not.toMatch(/e/i);
    expect(Number(result)).toBeGreaterThan(0);
    expect(Number(result)).toBeCloseTo(2.43e-14, 16);
  });

  it('computes exact BigInt rational FDV without float overflow (> 2^1024) or invalid decimals', () => {
    const huge = 1n << 1100n;
    const result = computeFdvUsd(1_000n * 10n ** 18n, 18, huge, huge * 10_000n, 2691.70);
    expect(result).not.toBeNull();
    expect(result).not.toMatch(/e/i);
    expect(Number(result)).toBeCloseTo(269.17, 2);
    expect(computeFdvUsd(1_000n, -1, 1n, 1n, 100)).toBeNull();
    expect(computeFdvUsd(1_000n, 37, 1n, 1n, 100)).toBeNull();
  });
});
