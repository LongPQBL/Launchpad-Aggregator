import { describe, expect, it } from 'vitest';
import { computeDerivedUsdAnswerRaw, DERIVED_POOL_SOURCE, DERIVED_PRICE_DECIMALS, isDirectOracleFeed } from './derivedReference.js';

describe('derived intermediate USD pricing math', () => {
  it('computes exact 18-decimal BigInt USD price for micro-cap tokens without truncating to zero', () => {
    // Token = 0.000000001 ETH (1e-9 ETH), ETH = $2,000.00 (8 decimals) => $0.000002 = 2e12 at 18 decimals
    const answer = computeDerivedUsdAnswerRaw(1n, 1_000_000_000n, 200_000_000_000n, 8);
    expect(answer).toBe(2_000_000_000_000n);
    expect(DERIVED_PRICE_DECIMALS).toBe(18);
  });

  it('floors conservatively on repeating fractions and rejects zero/negative/invalid inputs', () => {
    // 1/3 * $1.00 = 0.333333333333333333
    expect(computeDerivedUsdAnswerRaw(1n, 3n, 100_000_000n, 8)).toBe(333_333_333_333_333_333n);
    expect(computeDerivedUsdAnswerRaw(0n, 1n, 100_000_000n, 8)).toBeNull();
    expect(computeDerivedUsdAnswerRaw(1n, 0n, 100_000_000n, 8)).toBeNull();
    expect(computeDerivedUsdAnswerRaw(1n, 1n, -1n, 8)).toBeNull();
    expect(computeDerivedUsdAnswerRaw(1n, 1n, 100_000_000n, -1)).toBeNull();
  });

  it('distinguishes Tier-0 direct oracle feeds from Tier-1 derived-pool feeds', () => {
    expect(isDirectOracleFeed({ discoverySource: 'known-seed-2026-10-04' })).toBe(true);
    expect(isDirectOracleFeed({ discoverySource: 'directory' })).toBe(true);
    expect(isDirectOracleFeed({ discoverySource: 'stock-reference' })).toBe(true);
    expect(isDirectOracleFeed({ discoverySource: DERIVED_POOL_SOURCE })).toBe(false);
  });
});
