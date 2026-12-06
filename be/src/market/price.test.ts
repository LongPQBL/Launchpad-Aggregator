import { describe, expect, it } from 'vitest';
import { formatPriceRational, formatRational, multiplyRationalByUsd, parseRawBigInt } from './price.js';

describe('parseRawBigInt', () => {
  it('parses integer strings and strips exact PostgreSQL numeric trailing zeros', () => {
    expect(parseRawBigInt('123456789012345678901234567890')).toBe(123456789012345678901234567890n);
    expect(parseRawBigInt('900000000000000000000000000.0000000000')).toBe(900000000000000000000000000n);
    expect(parseRawBigInt(' 42.0 ')).toBe(42n);
  });

  it('rejects genuine non-zero fractional values, empty strings, and hex literals', () => {
    expect(() => parseRawBigInt('42.5')).toThrow();
    expect(() => parseRawBigInt('100.0001')).toThrow();
    expect(() => parseRawBigInt('')).toThrow();
    expect(() => parseRawBigInt('   ')).toThrow();
    expect(() => parseRawBigInt('.000')).toThrow();
    expect(() => parseRawBigInt('0x10')).toThrow();
  });
});

describe('formatPriceRational', () => {
  it('matches formatRational for normal prices >= 1e-12', () => {
    expect(formatPriceRational(58_187_586_720_047n, 10n ** 18n)).toBe(formatRational(58_187_586_720_047n, 10n ** 18n, 18));
    expect(formatPriceRational(250n, 100n)).toBe('2.5');
    expect(formatPriceRational(0n, 1n)).toBe('0');
  });

  it('preserves precision for tiny sub-1e-18 prices instead of silently rounding to 0', () => {
    // 1.5248e-20 quote per token
    const formatted = formatPriceRational(152_481n, 10n ** 25n, 18, 6);
    expect(formatted).not.toBe('0');
    expect(Number(formatted)).toBeCloseTo(1.52481e-20, 26);
    expect(formatted).not.toContain('e');
  });
});

describe('multiplyRationalByUsd', () => {
  it('computes exact plain decimal USD prices without scientific notation', () => {
    // Live Pons PONS V3 spot price: 5.8187586720047096e-5 WETH * $1335.67110285 = $0.077719478...
    const q192 = 2n ** 192n;
    const sqrtP = 604_473_715_435_304_750_000_000_000n;
    const result = multiplyRationalByUsd(sqrtP * sqrtP, q192, 1335.67110285);
    expect(result).not.toBeNull();
    expect(result).not.toMatch(/e/i);
    // Live SPHX curve spot price: 1.749271137026239e-9 ETH * $1335.67110285 = $0.00000233645...
    const sphx = multiplyRationalByUsd(1_714_285_714_285_714_291n * 10n ** 18n, 979_999_999_999_999_998_121_666_667n * 10n ** 18n, 1335.67110285);
    expect(sphx).not.toBeNull();
    expect(sphx).not.toMatch(/e/i);
    expect(Number(sphx)).toBeCloseTo(0.0000023364509, 12);
  });

  it('handles tiny USD oracle rates in scientific notation and rejects non-positive inputs', () => {
    const tiny = multiplyRationalByUsd(1n, 10n ** 12n, 1.5e-7);
    expect(tiny).toBe('0.00000000000000000015');
    expect(multiplyRationalByUsd(1n, 1n, 0)).toBeNull();
    expect(multiplyRationalByUsd(1n, 1n, -1)).toBeNull();
    expect(multiplyRationalByUsd(1n, 1n, Number.NaN)).toBeNull();
  });
});
