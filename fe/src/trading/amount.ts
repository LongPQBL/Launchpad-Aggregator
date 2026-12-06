import { parseUnits } from 'viem';
import { resolveAutoSlippageBps } from './use-trade-settings';

// Maximum characters accepted in a numeric token amount input (covers full uint256 range + decimal point
// while neutralizing 30k-digit paste/BigInt DoS attacks).
export const MAX_AMOUNT_INPUT_LENGTH = 78;
const MAX_UINT256 = (1n << 256n) - 1n;

// Keep swap inputs editable as text while discarding signs, letters and duplicate decimal points.
// Preserves comma-thousands separators pasted from explorers/tables ("1,000.50" -> "1000.50",
// "1,000,000" -> "1000000", "12,345" -> "12345") while still accepting a single European decimal
// comma ("1,5" -> "1.5", "0,001" -> "0.001").
export function sanitizeAmountInput(value: string): string {
  const stripped = value.slice(0, MAX_AMOUNT_INPUT_LENGTH * 2).replace(/[^\d.,]/g, '');
  let normalized: string;
  if (stripped.includes(',') && stripped.includes('.')) {
    // Mixed separators: commas are thousands separators, dot is the decimal point.
    normalized = stripped.replace(/,/g, '');
  } else if (stripped.includes(',')) {
    // Pure comma input: treat standard 3-digit grouping starting with 1-9 ("1,000", "12,345", "1,000,000")
    // as thousands separators; otherwise treat the first comma as a decimal point ("1,5", "0,001").
    normalized = /^[1-9]\d{0,2}(,\d{3})+$/.test(stripped)
      ? stripped.replace(/,/g, '')
      : stripped.replace(/,/g, '.');
  } else {
    normalized = stripped;
  }
  const decimal = normalized.indexOf('.');
  const clean = decimal === -1 ? normalized : `${normalized.slice(0, decimal + 1)}${normalized.slice(decimal + 1).replace(/\./g, '')}`;
  return clean.slice(0, MAX_AMOUNT_INPUT_LENGTH);
}

// A plain decimal string only — rejects scientific notation ("1e5") and anything else
// viem's parseUnits would throw on. Truncates (floors) extra fractional digits past `decimals`
// so spend amounts NEVER silently round UP beyond what the user typed, and rejects values > MAX_UINT256.
export function parseAmountSafe(amount: string, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return 0n;
  if (amount === '' || amount.length > MAX_AMOUNT_INPUT_LENGTH || !/^\d*\.?\d*$/.test(amount)) return 0n;
  const [wholeRaw, fracRaw = ''] = amount.split('.');
  const whole = wholeRaw ?? '';
  if (whole === '' && fracRaw === '') return 0n;
  const truncatedFrac = decimals === 0 ? '' : fracRaw.slice(0, decimals);
  const normalized = truncatedFrac.length > 0 ? `${whole || '0'}.${truncatedFrac}` : (whole || '0');
  try {
    const parsed = parseUnits(normalized, decimals);
    if (parsed < 0n || parsed > MAX_UINT256) return 0n;
    return parsed;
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
