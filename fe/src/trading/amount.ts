import { parseUnits } from 'viem';
import { resolveAutoSlippageBps } from './use-trade-settings';

// Keep swap inputs editable as text while discarding signs, letters and duplicate decimal points.
// Accept a comma as the decimal separator for keyboards that emit it in decimal mode.
export function sanitizeAmountInput(value: string): string {
  const normalized = value.replace(/,/g, '.').replace(/[^\d.]/g, '');
  const decimal = normalized.indexOf('.');
  return decimal === -1 ? normalized : `${normalized.slice(0, decimal + 1)}${normalized.slice(decimal + 1).replace(/\./g, '')}`;
}

// A plain decimal string only — rejects scientific notation ("1e5") and anything else
// viem's parseUnits would throw on. Callers run this during render (computing amountIn),
// so a throw here would crash the whole page, not just one trading panel.
export function parseAmountSafe(amount: string, decimals: number): bigint {
  if (amount === '' || !/^\d*\.?\d*$/.test(amount)) return 0n;
  try {
    return parseUnits(amount, decimals);
  } catch {
    return 0n;
  }
}

export function applySlippage(amount: bigint, slippageBps: number | 'auto', venueKind: 'curve' | 'pool'): bigint {
  if (amount <= 0n) return 0n;
  const rawBps = slippageBps === 'auto' ? resolveAutoSlippageBps(venueKind) : slippageBps;
  // Clamp defensively and round to an integer — a fractional value from localStorage would throw
  // RangeError in BigInt(), and a value > 100% would make (10_000 - bps) negative.
  // 50% matches the settings UI's own ceiling; for any positive output amount, clamp minOut >= 1n
  // so dust trades never strip slippage protection down to 0n.
  const bps = Number.isFinite(rawBps) ? Math.min(5_000, Math.max(0, Math.round(rawBps))) : resolveAutoSlippageBps(venueKind);
  const minOut = (amount * BigInt(10_000 - bps)) / 10_000n;
  return minOut > 0n ? minOut : 1n;
}
