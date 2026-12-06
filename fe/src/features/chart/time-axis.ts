import type { Time } from 'lightweight-charts';

// Lightweight Charts TickMarkType enum values: Year=0, Month=1, DayOfMonth=2, Time=3, TimeWithSeconds=4.
const YEAR = 0;
const MONTH = 1;
const DAY_OF_MONTH = 2;
const HOUR_SECONDS = 3_600;
const FOUR_HOURS_SECONDS = 14_400;
const DAY_SECONDS = 86_400;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function monthDayLocal(date: Date): string {
  return `${MONTHS[date.getMonth()]!} ${date.getDate()}`;
}

function monthDayUtc(date: Date): string {
  return `${MONTHS[date.getUTCMonth()]!} ${date.getUTCDate()}`;
}

function hhmmLocal(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/**
 * Formats a calendar boundary strictly from the local date (never from Lightweight Charts' UTC
 * `TickMarkType.Year`/`Month` enum directly), so western timezones (`UTC-5`) never label
 * `2027-01-01T00:00Z` (`Dec 31, 2026 19:00` local) as `"2026"` or `Dec 1 00:00Z` as `"Nov"`.
 */
function localCalendarAnchor(date: Date): string {
  if (date.getMonth() === 0 && date.getDate() === 1) return String(date.getFullYear());
  if (date.getDate() === 1) return MONTHS[date.getMonth()]!;
  return monthDayLocal(date);
}

/**
 * Unified 4-tier institutional time-axis tick formatter (TradingView / Uniswap standard):
 *
 * - Tier 1 — Fine intraday (`intervalSeconds < 3600`: `1m`, `5m`, `1H` span, `1D` span):
 *   Local 24h `HH:mm`, with local midnight (`00:00`) explicitly labeled via `localCalendarAnchor`
 *   (`MMM D`, `MMM` on the 1st, `YYYY` on Jan 1). Ignores Lightweight Charts' UTC-based
 *   `DAY_OF_MONTH` flag at non-midnight local hours (e.g. 07:00 in UTC+7) so the axis never
 *   prints duplicate date labels mid-day.
 * - Tier 2 — Multi-day hourly (`3600 <= intervalSeconds < 14400`: `1H` candle, `1W` span):
 *   `localCalendarAnchor(date)` on daily anchors (`<= DAY_OF_MONTH`) and local `HH:mm` within the
 *   day — guaranteed timezone-safe in `UTC-11..UTC+14` with zero wrong-year/wrong-month ticks.
 * - Tier 3 — Multi-week (`14400 <= intervalSeconds < 86400`: `4H` candle, `1M` span, `timeVisible: false`):
 *   Clean local calendar dates (`localCalendarAnchor` on daily anchors, `MMM D` fallback) with zero `04:00` clutter.
 * - Tier 4 — Daily / Yearly (`intervalSeconds >= 86400`: `1D` candle, `1Y` span, `timeVisible: false`):
 *   UTC calendar dates (`YYYY` / `MMM` / `MMM D`) matching the server's UTC daily candle boundaries
 *   worldwide (never shifted a day early in western timezones like UTC-5).
 */
export function createTimeAxisFormatter(intervalSeconds = 60): (time: Time, tickMarkType: number) => string | null {
  return (time: Time, tickMarkType: number): string | null => {
    if (typeof time !== 'number') return null;
    const date = new Date(time * 1000);
    if (!Number.isFinite(date.getTime())) return null;
    // Tier 4: Daily / Yearly bars align to UTC midnight on the backend.
    if (intervalSeconds >= DAY_SECONDS) {
      if (tickMarkType === YEAR) return String(date.getUTCFullYear());
      if (tickMarkType === MONTH) return MONTHS[date.getUTCMonth()]!;
      return monthDayUtc(date);
    }
    // Tier 1: Sub-hourly charts judge midnight boundaries strictly in the viewer's local timezone.
    if (intervalSeconds < HOUR_SECONDS) {
      if (date.getHours() === 0 && date.getMinutes() === 0) return localCalendarAnchor(date);
      return hhmmLocal(date);
    }
    // Tier 2 & 3: Hourly (`1H` / `1W`) and Multi-week (`4H` / `1M`).
    if (tickMarkType <= DAY_OF_MONTH) return localCalendarAnchor(date);
    if (intervalSeconds >= FOUR_HOURS_SECONDS) return monthDayLocal(date);
    return hhmmLocal(date);
  };
}

/** Default intraday time-axis tick formatter (local timezone). */
export function formatTimeAxisTick(time: Time, tickMarkType: number): string | null {
  return createTimeAxisFormatter(60)(time, tickMarkType);
}

/**
 * Unified crosshair bottom-axis time-pill formatter (24-hour).
 * Daily intervals (`>= 86400s`) show UTC calendar day `Dec 6, 2026`;
 * intraday intervals show local `Dec 6, 21:31`.
 */
export function formatCrosshairTime(time: Time, intervalSeconds = 60): string {
  if (typeof time !== 'number') return String(time);
  const date = new Date(time * 1000);
  if (!Number.isFinite(date.getTime())) return String(time);
  if (intervalSeconds >= DAY_SECONDS) return `${monthDayUtc(date)}, ${date.getUTCFullYear()}`;
  return `${monthDayLocal(date)}, ${hhmmLocal(date)}`;
}

/**
 * Unified top-header hover timestamp formatter across Price, Pool, Volume, and TVL charts.
 * Always matches `formatCrosshairTime` (viewer's local timezone, 24-hour, no AM/PM or UTC drift).
 */
export function formatHoverTimestamp(unixSeconds: number, intervalSeconds = 60): string {
  return formatCrosshairTime(unixSeconds as Time, intervalSeconds);
}

/** Concise local timezone label (e.g. `UTC+7`, `UTC-5`, `UTC`, `UTC+5:30`) for chart captions. */
export function localTimezoneOffsetLabel(referenceDate = new Date()): string {
  const offsetMinutes = -referenceDate.getTimezoneOffset();
  if (offsetMinutes === 0) return 'UTC';
  const sign = offsetMinutes > 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const hours = Math.floor(abs / 60);
  const minutes = abs % 60;
  return minutes === 0 ? `UTC${sign}${hours}` : `UTC${sign}${hours}:${pad2(minutes)}`;
}
