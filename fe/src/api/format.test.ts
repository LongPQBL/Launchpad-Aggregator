import { describe, expect, it } from 'vitest';
import {
  computeChartPrecision,
  formatActivityKind,
  formatAmount,
  formatLifecycleStatus,
  formatPercent,
  formatPrice,
  formatQuote,
  formatSide,
  formatUsd,
  formatUsdAmount,
  formatUsdCompact,
  formatUsdPrice,
  formatVenueKind,
  toChartValue,
} from './format';

describe('formatUsd', () => {
  it('shows "—" instead of a fabricated value when null', () => {
    expect(formatUsd(null, 1)).toBe('—');
  });

  it('prefixes the value with $ and rounds to the given decimal places (list/detail figures: 1)', () => {
    expect(formatUsd('269.17', 1)).toBe('$269.2');
  });

  it('rounds to 2 decimal places for transaction figures', () => {
    expect(formatUsd('45.875', 2)).toBe('$45.88');
  });

  it('places the minus sign before the dollar sign for negative values', () => {
    expect(formatUsd('-100', 2)).toBe('-$100.00');
    expect(formatUsd('-0.0042', 2)).toBe('-$0.0042');
  });

  it('keeps enough decimal digits for a sub-$1 FDV that the fixed decimal count alone would round away to $0.0', () => {
    // A freshly launched curve's first trade: see be/src/market/tokenStats.test.ts for the same figure.
    expect(formatUsd('0.00000000000002437968643389', 1)).toBe('$0.00000000000002');
  });
});

describe('formatUsdPrice', () => {
  it('shows "—" for null, empty, or non-finite values and $0.00 for zero', () => {
    expect(formatUsdPrice(null)).toBe('—');
    expect(formatUsdPrice('')).toBe('—');
    expect(formatUsdPrice('   ')).toBe('—');
    expect(formatUsdPrice('NaN')).toBe('—');
    expect(formatUsdPrice('0')).toBe('$0.00');
  });

  it('shows 2 fixed decimals at or above $1 with proper negative sign placement', () => {
    expect(formatUsdPrice('2')).toBe('$2.00');
    expect(formatUsdPrice('12.5')).toBe('$12.50');
    expect(formatUsdPrice('-100')).toBe('-$100.00');
  });

  it('keeps 3 significant digits for sub-$1 prices while trimming trailing zeros past 2 decimal places', () => {
    expect(formatUsdPrice('0.00000273')).toBe('$0.00000273');
    expect(formatUsdPrice('0.077719')).toBe('$0.0777');
    expect(formatUsdPrice('0.00043721')).toBe('$0.000437');
    expect(formatUsdPrice('0.113')).toBe('$0.113');
    expect(formatUsdPrice('0.0000042')).toBe('$0.0000042');
    expect(formatUsdPrice('0.05')).toBe('$0.05');
    expect(formatUsdPrice('0.5')).toBe('$0.50');
    expect(formatUsdPrice('-0.113')).toBe('-$0.113');
  });
});

describe('formatAmount', () => {
  it('abbreviates amounts from 1,000 up and keeps smaller ones to 2 decimals', () => {
    expect(formatAmount('12345678.9')).toBe('12.35M');
    expect(formatAmount('1500')).toBe('1.5K');
    expect(formatAmount('523.1349')).toBe('523.13');
  });
});

describe('formatUsdAmount', () => {
  it('formats sub-cent, negative, compact, and unavailable USD amounts with uniform 2-decimal precision', () => {
    expect(formatUsdAmount(null)).toBe('—');
    expect(formatUsdAmount('')).toBe('—');
    expect(formatUsdAmount('NaN')).toBe('—');
    expect(formatUsdAmount('0')).toBe('$0.00');
    expect(formatUsdAmount('0.004')).toBe('<$0.01');
    expect(formatUsdAmount('-0.004')).toBe('-<$0.01');
    expect(formatUsdAmount('-100')).toBe('-$100.00');
    expect(formatUsdAmount('12.50')).toBe('$12.50');
    expect(formatUsdAmount('1500')).toBe('$1.5K');
  });
});

describe('formatUsdCompact', () => {
  it('abbreviates from $1,000 up and uses uniform 2-decimal USD or <$0.01 below $1,000', () => {
    expect(formatUsdCompact('1234567.8', 1)).toBe('$1.2M');
    expect(formatUsdCompact('45200', 1)).toBe('$45.2K');
    expect(formatUsdCompact('-1250000', 1)).toBe('-$1.3M');
    expect(formatUsdCompact('269.17', 1)).toBe('$269.17');
    expect(formatUsdCompact('19.3', 1)).toBe('$19.30');
    expect(formatUsdCompact('0', 1)).toBe('$0.00');
    expect(formatUsdCompact('0.004', 1)).toBe('<$0.01');
    expect(formatUsdCompact('-0.004', 1)).toBe('-<$0.01');
    expect(formatUsdCompact(null, 1)).toBe('—');
  });
});

describe('formatPercent', () => {
  it('does not mark a change that rounds to 0.00 as a down or up move', () => {
    expect(formatPercent('-0.001')).toEqual({ text: '0.00%', className: 'text-muted-foreground', direction: 'flat' });
  });

  it('shows "—" instead of a fabricated value when null', () => {
    expect(formatPercent('1589.34').text).toBe('1.59K%');
    expect(formatPercent('-3014.95').text).toBe('3.01K%');
    expect(formatPercent('999.5').text).toBe('999.50%');
    expect(formatPercent(null)).toEqual({ text: '—', className: 'text-muted-foreground', direction: 'flat' });
  });

  it('rounds a positive change to 2 decimal places, unsigned, with an "up" direction and a green class', () => {
    expect(formatPercent('12.3456')).toEqual({ text: '12.35%', className: 'text-success', direction: 'up' });
  });

  it('rounds a negative change to 2 decimal places, unsigned (the caller renders the down arrow), with a red class', () => {
    expect(formatPercent('-3.456')).toEqual({ text: '3.46%', className: 'text-destructive', direction: 'down' });
  });

  it('shows exactly zero with a flat direction, in a neutral class', () => {
    expect(formatPercent('0')).toEqual({ text: '0.00%', className: 'text-muted-foreground', direction: 'flat' });
  });
});

describe('formatQuote', () => {
  it('shows the raw decimal string with its symbol when a value is available', () => {
    expect(formatQuote('12.5', 'ROBIN')).toBe('12.5 ROBIN');
  });

  it('shows "—" instead of a fabricated zero when the value is null', () => {
    expect(formatQuote(null, 'ROBIN')).toBe('—');
  });

  it('keeps the exact decimal string for a 6-decimal ERC-20 amount, without rounding', () => {
    expect(formatQuote('123.456789', 'USDC')).toBe('123.456789 USDC');
  });
});

describe('formatPrice', () => {
  it('shows "—" instead of a fabricated value when null', () => {
    expect(formatPrice(null, 'ETH')).toBe('—');
  });

  it('rounds to 2 decimal places once the price is at or above 1 unit', () => {
    expect(formatPrice('1459.0671', 'USDG')).toBe('1459.07 USDG');
  });

  it('keeps enough decimal digits that a sub-1 Pons-scale price is not rounded away to 0.00', () => {
    expect(formatPrice('0.000000152480063034', 'ETH')).toBe('0.000000152 ETH');
  });

  it('rounds to exactly 3 significant (non-zero-leading) digits below 1 unit', () => {
    expect(formatPrice('0.00312344', 'ETH')).toBe('0.00312 ETH');
    expect(formatPrice('0.0003426', 'ETH')).toBe('0.000343 ETH');
    expect(formatPrice('0.08', 'ROBIN')).toBe('0.0800 ROBIN');
    expect(formatPrice('0.001', 'ROBIN')).toBe('0.00100 ROBIN');
  });

  it('shows exactly 0 at the standard 2 decimal places, not an unbounded number of zeros', () => {
    expect(formatPrice('0', 'ETH')).toBe('0.00 ETH');
  });
});

describe('formatAmount', () => {
  it('shows "—" instead of a fabricated value when null', () => {
    expect(formatAmount(null)).toBe('—');
  });

  it('shows exactly 0, not <0.01, for a true zero', () => {
    expect(formatAmount('0')).toBe('0');
  });

  it('shows "<0.01" instead of rounding a sub-cent amount down to 0.00', () => {
    expect(formatAmount('0.004')).toBe('<0.01');
  });

  it('rounds an ordinary amount to 2 decimal places by default', () => {
    expect(formatAmount('12.9649')).toBe('12.96');
  });

  it('accepts a custom decimals count', () => {
    expect(formatAmount('12.9649', 1)).toBe('13.0');
  });
});

describe('formatSide', () => {
  it('labels a buy as "Buy"', () => {
    expect(formatSide('buy')).toBe('Buy');
  });

  it('labels a sell as "Sell"', () => {
    expect(formatSide('sell')).toBe('Sell');
  });
});

describe('formatActivityKind', () => {
  it('labels a protocol buyback as done by Pons, not the user', () => {
    expect(formatActivityKind('protocol_buyback')).toBe('Buyback by Pons');
  });

  it('labels a protocol fee conversion as done by Pons, not the user', () => {
    expect(formatActivityKind('protocol_fee_conversion')).toBe('Fee conversion by Pons');
  });

  it('labels an unattributed protocol swap neutrally, without guessing it is a buyback', () => {
    expect(formatActivityKind('protocol_internal')).toBe('Internal Pons transaction');
  });

  it('returns null for an ordinary user trade so callers fall back to the buy/sell side label', () => {
    expect(formatActivityKind('user_trade')).toBeNull();
  });
});

describe('formatLifecycleStatus', () => {
  it('labels the swept phase', () => {
    expect(formatLifecycleStatus('swept')).toBe('Swept');
  });

  it('labels the rescued phase', () => {
    expect(formatLifecycleStatus('rescued')).toBe('Rescued');
  });
});

describe('formatVenueKind', () => {
  it('labels the bonding curve venue', () => {
    expect(formatVenueKind('curve')).toBe('Bonding curve');
  });

  it('labels the V4 pool venue', () => {
    expect(formatVenueKind('v4_pool')).toBe('Uniswap V4 Pool');
  });
});

describe('toChartValue', () => {
  it('parses a normalized decimal string into the number Lightweight Charts needs, at the render boundary only', () => {
    expect(toChartValue('0.000000152480063034')).toBeCloseTo(0.000000152480063034, 18);
  });
});

describe('computeChartPrecision', () => {
  it('uses enough decimal digits that a pons-scale sub-cent price is not rounded to 0.00', () => {
    const { precision, minMove } = computeChartPrecision(['0.000000152', '0.000000160', '0.000000140']);

    expect(precision).toBeGreaterThanOrEqual(8);
    expect(minMove).toBeLessThanOrEqual(1e-8);
  });

  it('falls back to the default 2-decimal precision for prices at or above 1', () => {
    expect(computeChartPrecision(['1.5', '2.25'])).toEqual({ precision: 2, minMove: 0.01 });
  });

  it('falls back to the default precision when given no values', () => {
    expect(computeChartPrecision([])).toEqual({ precision: 2, minMove: 0.01 });
  });
});
