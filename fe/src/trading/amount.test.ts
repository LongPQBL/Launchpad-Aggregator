import { describe, expect, it } from 'vitest';
import { MAX_AMOUNT_INPUT_LENGTH, parseAmountSafe, applySlippage, sanitizeAmountInput } from './amount';

describe('parseAmountSafe', () => {
  it('parses a plain decimal string', () => {
    expect(parseAmountSafe('1.5', 18)).toBe(1_500_000_000_000_000_000n);
  });

  it('returns 0n for an empty string', () => {
    expect(parseAmountSafe('', 18)).toBe(0n);
  });

  it('returns 0n instead of throwing for scientific notation', () => {
    expect(parseAmountSafe('1e5', 18)).toBe(0n);
  });

  it('returns 0n instead of throwing for other malformed input', () => {
    expect(parseAmountSafe('abc', 18)).toBe(0n);
    expect(parseAmountSafe('-1', 18)).toBe(0n);
  });

  it('caps oversized 30k-digit pasted amounts to neutralize BigInt/render DoS', () => {
    const huge = '9'.repeat(30_000);
    expect(sanitizeAmountInput(huge).length).toBe(MAX_AMOUNT_INPUT_LENGTH);
    expect(parseAmountSafe(huge, 18)).toBe(0n);
  });

  it('distinguishes pasted comma-thousands separators from European decimal commas', () => {
    expect(sanitizeAmountInput('1,000.50')).toBe('1000.50');
    expect(sanitizeAmountInput('1,000,000')).toBe('1000000');
    expect(sanitizeAmountInput('12,345')).toBe('12345');
    expect(sanitizeAmountInput('1,5')).toBe('1.5');
    expect(sanitizeAmountInput('0,001')).toBe('0.001');
  });

  it('truncates (floors) extra fractional digits past decimals and rejects > MAX_UINT256 or invalid decimals', () => {
    // 1.9999999 USDC (7 frac digits, 6 decimals) must floor to 1_999_999n, NEVER round up to 2_000_000n.
    expect(parseAmountSafe('1.9999999', 6)).toBe(1_999_999n);
    expect(parseAmountSafe('1.9', 0)).toBe(1n);
    // Exceeds MAX_UINT256
    expect(parseAmountSafe('115792089237316195423570985008687907853269984665640564039457584007913129639936', 0)).toBe(0n);
    // Invalid decimals
    expect(parseAmountSafe('1', -1)).toBe(0n);
    expect(parseAmountSafe('1', 37)).toBe(0n);
  });
});

describe('applySlippage', () => {
  it('uses a wider auto default on the curve than on a graduated pool', () => {
    const curveResult = applySlippage(1_000_000n, 'auto', 'curve');
    const poolResult = applySlippage(1_000_000n, 'auto', 'pool');
    expect(curveResult).toBeLessThan(poolResult);
  });

  it('uses a custom slippage value when provided, regardless of venueKind', () => {
    // 500 bps = 5%
    expect(applySlippage(1_000_000n, 500, 'pool')).toBe(950_000n);
    expect(applySlippage(1_000_000n, 500, 'curve')).toBe(950_000n);
  });

  it('clamps an out-of-range custom value instead of ever producing a negative minimum', () => {
    // 15_000 bps = 150% — would make (10_000 - bps) negative without clamping.
    // Capped at 50% (the settings UI's ceiling), so the minimum output is never zero.
    expect(applySlippage(1_000_000n, 15_000, 'pool')).toBe(500_000n);
    expect(applySlippage(1_000_000n, -500, 'pool')).toBe(1_000_000n);
  });
});
