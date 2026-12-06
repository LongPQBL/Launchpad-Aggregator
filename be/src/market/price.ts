export function parseRawBigInt(value: unknown): bigint {
  const text = String(value).trim();
  // PostgreSQL `numeric` casts can append trailing fractional zeros (e.g. "900000.0000000000")
  // for exact integers; require strict base-10 integer (with optional `.0+`) so "", ".000",
  // hex strings, and non-zero fractions always fail closed.
  if (!/^-?\d+(?:\.0+)?$/.test(text)) {
    throw new Error(`Invalid integer string: ${text}`);
  }
  const normalized = text.includes('.') ? text.replace(/\.0+$/, '') : text;
  return BigInt(normalized);
}

export function formatRational(numerator: bigint, denominator: bigint, decimals: number): string {
  if (numerator < 0n || denominator <= 0n || !Number.isInteger(decimals) || decimals < 0 || decimals > 100) {
    throw new Error('Invalid price rational');
  }
  const whole = numerator / denominator;
  if (decimals === 0) return whole.toString();
  const fractional = ((numerator % denominator) * 10n ** BigInt(decimals) / denominator)
    .toString().padStart(decimals, '0').replace(/0+$/, '');
  return fractional ? `${whole}.${fractional}` : whole.toString();
}

/**
 * Formats a non-negative rational price to at least `minDecimals` decimal places while guaranteeing
 * at least `minSignificantDigits` significant digits for tiny sub-1e-18 prices (never silently
 * rounding a positive on-chain price down to "0"). Output is always a plain decimal string (no e-notation).
 */
export function formatPriceRational(numerator: bigint, denominator: bigint, minDecimals = 18, minSignificantDigits = 6): string {
  if (numerator < 0n || denominator <= 0n || !Number.isInteger(minDecimals) || minDecimals < 0 || minDecimals > 100
    || !Number.isInteger(minSignificantDigits) || minSignificantDigits < 1) {
    throw new Error('Invalid price rational');
  }
  if (numerator === 0n) return '0';
  if (numerator >= denominator) return formatRational(numerator, denominator, minDecimals);
  // Count leading fractional zeros without losing precision to JS Number: ratio = denominator / numerator >= 1.
  const ratioDigits = (denominator / numerator).toString().length;
  // denominator / numerator in [10^(k-1), 10^k) has k-1 or k leading zeros after the decimal point.
  const neededDecimals = Math.min(100, Math.max(minDecimals, ratioDigits + minSignificantDigits));
  return formatRational(numerator, denominator, neededDecimals);
}

/**
 * Multiplies an exact BigInt rational price (`numerator / denominator`, quote per token) by a positive
 * finite USD price per quote unit and returns a plain decimal string (never scientific notation).
 */
export function multiplyRationalByUsd(numerator: bigint, denominator: bigint, usdPrice: number, minDecimals = 18): string | null {
  if (numerator < 0n || denominator <= 0n || !Number.isFinite(usdPrice) || usdPrice <= 0) return null;
  if (numerator === 0n) return '0';
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(usdPrice.toString());
  if (!match) return null;
  const digits = BigInt(`${match[1]}${match[2] ?? ''}`);
  if (digits <= 0n) return null;
  const exponent = Number(match[3] ?? '0') - (match[2]?.length ?? 0);
  const scaledNum = exponent >= 0 ? numerator * digits * 10n ** BigInt(exponent) : numerator * digits;
  const scaledDen = exponent >= 0 ? denominator : denominator * 10n ** BigInt(-exponent);
  return formatPriceRational(scaledNum, scaledDen, minDecimals, 8);
}
