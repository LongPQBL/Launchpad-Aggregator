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

  it('uses already-human-scaled launch trade rationals (e.g. 18-dec token / 6-dec USDG) without double-scaling and rejects drained extreme ticks', () => {
    // Real VRAX/USDG launch trade rational: priceNumeratorRaw = 2^192 * 10^18, priceDenominatorRaw = sqrtPriceX96^2 * 10^6
    // => human USDG per VRAX = ~0.00145294, USDG oracle = 1.00010000 (8 dec) => ~$0.00145308 (NOT $1.45 billion!).
    const pNum = 6277101735386680763835789423207666416102355444464034512896000000000000000000n;
    const pDen = 4320282112803323099562786676815738765375316348439047039556801246791443600000000n;
    const answer = computeDerivedUsdAnswerRaw(pNum, pDen, 100_010_000n, 8);
    expect(answer).not.toBeNull();
    // 0.00145308 * 1e18 = ~1.453e15
    expect(answer!).toBeGreaterThan(1_400_000_000_000_000n);
    expect(answer!).toBeLessThan(1_500_000_000_000_000n);
    // Extreme drained V4 pool tick (e.g. 1e40 per token) must be rejected cleanly.
    expect(computeDerivedUsdAnswerRaw(10n ** 40n, 1n, 100_000_000n, 8)).toBeNull();
  });
});
