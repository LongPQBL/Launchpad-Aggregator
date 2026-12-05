import type { Time } from 'lightweight-charts';

// What the library labels a tick as: a year or month boundary, a day boundary, or a time of day.
const YEAR = 0;
const MONTH = 1;
const DAY_OF_MONTH = 2;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Time-axis labels in the viewer's local timezone (matching Pons and the chart's own hover readout):
 * "00:18" inside a day, "Dec 6" at a day boundary, "Dec" at a month boundary, "2026" at a year boundary.
 */
export function formatTimeAxisTick(time: Time, tickMarkType: number): string | null {
  if (typeof time !== 'number') return null;
  const date = new Date(time * 1000);
  switch (tickMarkType) {
    case YEAR: return String(date.getFullYear());
    case MONTH: return MONTHS[date.getMonth()]!;
    case DAY_OF_MONTH: return `${MONTHS[date.getMonth()]!} ${date.getDate()}`;
    default: return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }
}

/** Crosshair time-pill formatter in the viewer's local timezone so the bottom axis pill never lags behind the hover header. */
export function formatCrosshairTime(time: Time): string {
  if (typeof time !== 'number') return String(time);
  const date = new Date(time * 1000);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${MONTHS[date.getMonth()]!} ${date.getDate()}, ${hh}:${mm}`;
}
