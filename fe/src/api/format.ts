import { launchpadActivityLabel } from './launchpads';

export function formatQuote(value: string | null, symbol: string | null): string {
  if (value === null) return '—';
  return `${value} ${symbol ?? '—'}`;
}

// Below 1 unit, baseDecimals alone would round a routine Pons-scale value (FDV in the low cents,
// a per-token price far below $1) away to "0" — add enough extra digits to keep it meaningful.
// At or above 1 unit, every caller's stated baseDecimals applies unchanged.
function dynamicDecimals(numeric: number, baseDecimals: number): number {
  const abs = Math.abs(numeric);
  if (!Number.isFinite(abs) || abs <= 0 || abs >= 1) return Math.min(100, baseDecimals);
  return Math.min(100, -Math.floor(Math.log10(abs)) + baseDecimals - 1);
}

// For a per-token unit price, not a token/quote amount — formatQuote above keeps those exact,
// unrounded.
export function formatPrice(value: string | null, symbol: string | null): string {
  if (value === null || value.trim() === '') return '—';
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return '—';
  // Below 1 unit, show exactly 3 significant (non-zero-leading) digits instead of a fixed decimal
  // count — a fixed 2-decimal count would round every Pons-scale price (far below $1) to 0.00.
  // At or above 1 unit, 2 decimals is always enough and this intentionally does NOT scale up to 3.
  const abs = Math.abs(numeric);
  const decimals = abs > 0 && abs < 1
    ? Math.min(100, -Math.floor(Math.log10(abs)) + 2)
    : 2;
  const formatted = abs.toFixed(decimals);
  const sign = numeric < 0 && Number(formatted) !== 0 ? '-' : '';
  return `${sign}${formatted} ${symbol ?? '—'}`;
}

// Transaction-row amounts (token/quote/USD columns): 2 decimals, but never silently round a real
// non-zero amount down to "0.00" — show the honest "<0.01" instead. Distinct from formatUsd's
// dynamic-decimals behavior (FDV/TVL/market cap), which expands precision instead of truncating
// the display — do not reuse this for those call sites.
const COMPACT_AMOUNT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });

export function formatAmount(value: string | null, decimals = 2): string {
  if (value === null || value.trim() === '') return '—';
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return '—';
  if (numeric === 0) return (0).toFixed(0);
  const abs = Math.abs(numeric);
  if (abs < 0.01) return numeric < 0 ? '-<0.01' : '<0.01';
  // From 1,000 up, abbreviate the way Uniswap's transaction table does ("12.3M") instead of a long digit string.
  if (decimals === 2 && abs >= 1_000) return COMPACT_AMOUNT.format(numeric);
  const fixed = abs.toFixed(Math.min(100, decimals));
  const sign = numeric < 0 && Number(fixed) !== 0 ? '-' : '';
  const trimmed = decimals === 2 ? fixed.replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1') : fixed;
  return `${sign}${trimmed}`;
}

// Transaction-row USD amounts: places sign and sub-cent comparator outside `$` (`<$0.01`, `-<$0.01`, `-$100.00`).
export function formatUsdAmount(value: string | null): string {
  if (value === null || value.trim() === '') return '—';
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return '—';
  if (numeric === 0) return '$0.00';
  const abs = Math.abs(numeric);
  if (abs < 0.01) return numeric < 0 ? '-<$0.01' : '<$0.01';
  if (abs >= 1_000) return `${numeric < 0 ? '-' : ''}$${COMPACT_AMOUNT.format(abs)}`;
  const fixed = abs.toFixed(2);
  const sign = numeric < 0 && Number(fixed) !== 0 ? '-' : '';
  return `${sign}$${fixed}`;
}

// decimals is required, not defaulted: callers state their own context explicitly (1 for list/detail
// figures — FDV, TVL, market cap, volume, liquidity; 2 for transaction-row figures) rather than
// silently inheriting whatever a shared default happens to be. Only applies once the value reaches
// 1 unit — see dynamicDecimals.
export function formatUsd(value: string | null, decimals: number): string {
  if (value === null || value.trim() === '') return '—';
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return '—';
  const abs = Math.abs(numeric);
  const formatted = abs.toFixed(dynamicDecimals(abs, decimals));
  const sign = numeric < 0 && Number(formatted) !== 0 ? '-' : '';
  return `${sign}$${formatted}`;
}

// For per-token USD prices (headline price, hover readout, pool header, search, portfolio, 52W):
// 2 fixed decimals at or above $1; below $1, 3 significant (non-zero-leading) digits with trailing
// fractional zeros beyond 2 decimal places trimmed — matching Pons and chart-axis precision so
// sub-cent tokens like $0.00000273 or $0.0777 are never truncated to $0.000003 or $0.078.
export function formatUsdPrice(value: string | null): string {
  if (value === null || value.trim() === '') return '—';
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return '—';
  const abs = Math.abs(numeric);
  if (abs === 0) return '$0.00';
  if (abs >= 1) {
    const sign = numeric < 0 ? '-' : '';
    return `${sign}$${abs.toFixed(2)}`;
  }
  const decimals = Math.min(100, -Math.floor(Math.log10(abs)) + 2);
  const fixed = abs.toFixed(decimals);
  const dot = fixed.indexOf('.');
  let end = fixed.length;
  while (dot !== -1 && end > dot + 3 && fixed[end - 1] === '0') end -= 1;
  const trimmed = fixed.slice(0, end);
  const sign = numeric < 0 && Number(trimmed) !== 0 ? '-' : '';
  return `${sign}$${trimmed}`;
}

// For list/detail headline figures (FDV, TVL, market cap, volume): from $1,000 up, abbreviates the
// way Uniswap/Pons do ("$1.2M", "$45.2K"); below $1,000, always uses uniform 2-decimal USD ("$269.17",
// "$0.00") and "<$0.01" / "-<$0.01" for sub-cent non-zero dust (never "$0.0").
export function formatUsdCompact(value: string | null, decimals: number): string {
  if (value === null || value.trim() === '') return '—';
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return '—';
  const abs = Math.abs(numeric);
  if (abs === 0) return '$0.00';
  if (abs < 0.01) return numeric < 0 ? '-<$0.01' : '<$0.01';
  const sign = numeric < 0 ? '-' : '';
  if (abs < 1_000) return `${sign}$${abs.toFixed(2)}`;
  const maxFrac = Math.max(1, decimals);
  const formatted = new Intl.NumberFormat('en-US', {
    notation: 'compact',
    minimumFractionDigits: 1,
    maximumFractionDigits: maxFrac,
  }).format(abs);
  return `${sign}$${formatted}`;
}

export type PercentDirection = 'up' | 'down' | 'flat';

// text is unsigned — the caller renders a ▲/▼ for direction (see PercentChange in launch-list.tsx)
// instead of a +/- sign, matching the reference UI, so direction is reported separately.
export function formatPercent(value: string | null): { text: string; className: string; direction: PercentDirection } {
  if (value === null || value.trim() === '') return { text: '—', className: 'text-muted-foreground', direction: 'flat' };
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return { text: '—', className: 'text-muted-foreground', direction: 'flat' };
  // Direction follows the rounded figure: -0.001 displays as 0.00%, so it must not render as a red down arrow.
  const rounded = Math.abs(parsed).toFixed(2);
  const numeric = Number(rounded) === 0 ? 0 : parsed;
  // A move of thousands of percent (a new token's first day) is shown compact (1.59K%) so it never overflows its column.
  const shown = Math.abs(numeric) >= 1000
    ? new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(Math.abs(numeric)) : rounded;
  if (numeric > 0) return { text: `${shown}%`, className: 'text-success', direction: 'up' };
  if (numeric < 0) return { text: `${shown}%`, className: 'text-destructive', direction: 'down' };
  return { text: `${shown}%`, className: 'text-muted-foreground', direction: 'flat' };
}

// A near-realtime-synced launch is visible before its core metadata (name/symbol/decimals) resolves —
// the UI shows the token address as the name fallback rather than hiding the row or inventing a label.
export function displayName(name: string | null, tokenAddress: string): string {
  return name ?? tokenAddress;
}

export function displaySymbol(symbol: string | null): string {
  return symbol ?? '—';
}

export function tvlTooltip(value: {
  tvlBasis: string | null;
  tvlUnavailableReason: string | null;
  tvlPriceSource: string | null;
  tvlPriceUpdatedAt: number | null;
}): string {
  if (value.tvlUnavailableReason === 'quote_price_unavailable') return 'TVL unavailable: no current trusted USD price for this quote asset.';
  if (value.tvlUnavailableReason) return 'TVL unavailable: current on-chain venue data is incomplete.';
  const basis = value.tvlBasis === 'curve_real_quote'
    ? 'Value of the real quote reserve in the bonding curve; excludes virtual reserves and unsold launch tokens.'
    : 'Market value of both tokens held as liquidity in the pool.';
  if (value.tvlPriceSource === 'chainlink' && value.tvlPriceUpdatedAt !== null) {
    return `${basis} Quote USD price: Chainlink oracle, updated ${new Date(value.tvlPriceUpdatedAt * 1000).toISOString()}.`;
  }
  return basis;
}

export function formatSide(side: string): string {
  if (side === 'buy') return 'Buy';
  if (side === 'sell') return 'Sell';
  return side;
}

// Returns null for an ordinary user trade: callers fall back to formatSide instead of
// implying the trade was placed by the user's own wallet.
export function formatActivityKind(activityKind: string, platform = 'pons'): string | null {
  return launchpadActivityLabel(activityKind, platform);
}

const LIFECYCLE_STATUS_LABELS: Record<string, string> = {
  trading: 'Trading',
  swept: 'Swept',
  graduated: 'Graduated',
  rescued: 'Rescued',
};

export function formatLifecycleStatus(status: string, protocolVersion?: string): string {
  if (protocolVersion?.toLowerCase() === 'v3' && status === 'graduated') return 'Live';
  return LIFECYCLE_STATUS_LABELS[status] ?? status;
}

const VENUE_KIND_LABELS: Record<string, string> = {
  curve: 'Bonding curve',
  v3_pool: 'Uniswap V3 Pool',
  v4_pool: 'Uniswap V4 Pool',
};

export function formatVenueKind(kind: string): string {
  return VENUE_KIND_LABELS[kind] ?? kind;
}

const COVERAGE_STATUS_LABELS: Record<string, string> = {
  caught_up: 'Caught up',
  backfilling: 'Backfilling',
  degraded: 'Degraded',
};

export function formatCoverageStatus(status: string): string {
  return COVERAGE_STATUS_LABELS[status] ?? status;
}

// The only place price/volume decimal strings are converted with Number(): Lightweight Charts
// requires numeric OHLC values, so this boundary conversion happens once, at chart render time.
export function toChartValue(value: string): number {
  return Number(value);
}

// Lightweight Charts throws (and takes the whole page down) for a value beyond about 9e13. A pool pushed to the edge of its price range quotes a
// price near 1e38, which no axis can show; such a point is left out of the chart rather than failing it.
export const MAX_CHART_VALUE = 9e13;
export function isPlottableValue(value: string): boolean {
  const number = Number(value);
  return Number.isFinite(number) && Math.abs(number) <= MAX_CHART_VALUE;
}

const DEFAULT_CHART_PRICE_FORMAT = { precision: 2, minMove: 0.01 };

// Lightweight Charts' default price format (precision 2) rounds pons-scale prices like
// 0.000000152 to 0.00, making the chart axis meaningless. Derive enough decimal digits from
// the actual data instead, at the same render boundary as toChartValue.
export function computeChartPrecision(values: readonly string[]): { precision: number; minMove: number } {
  const numbers = values.map(Number).filter((value) => Number.isFinite(value) && value > 0);
  if (numbers.length === 0) return DEFAULT_CHART_PRICE_FORMAT;
  const min = Math.min(...numbers);
  if (min >= 1) return DEFAULT_CHART_PRICE_FORMAT;
  const magnitude = Math.floor(Math.log10(min));
  const precision = Math.min(20, Math.max(2, -magnitude + 2));
  return { precision, minMove: 10 ** -precision };
}
