import { describe, expect, it } from 'vitest';
import { createTimeAxisFormatter, formatCrosshairTime, formatHoverTimestamp, formatTimeAxisTick, localTimezoneOffsetLabel } from './time-axis';

const localEpoch = (y: number, m: number, d: number, hh = 0, mm = 0) => Math.floor(new Date(y, m, d, hh, mm, 0).getTime() / 1000) as never;
const utcEpoch = (y: number, m: number, d: number, hh = 0, mm = 0) => Math.floor(Date.UTC(y, m, d, hh, mm, 0) / 1000) as never;

describe('formatTimeAxisTick & createTimeAxisFormatter', () => {
  it('writes a time of day as HH:mm in the local timezone', () => {
    expect(formatTimeAxisTick(localEpoch(2026, 9, 14, 6, 5), 3)).toBe('06:05');
  });
  it('labels local midnight explicitly with the calendar date instead of ambiguous 00:00', () => {
    expect(formatTimeAxisTick(localEpoch(2026, 9, 14, 0, 0), 3)).toBe('Oct 14');
    expect(formatTimeAxisTick(localEpoch(2026, 10, 1, 0, 0), 3)).toBe('Nov');
    expect(formatTimeAxisTick(localEpoch(2027, 0, 1, 0, 0), 3)).toBe('2027');
  });
  it('ignores non-midnight UTC DAY_OF_MONTH markers on sub-hourly intervals so local daytime never prints duplicate dates', () => {
    const fine = createTimeAxisFormatter(300);
    expect(fine(localEpoch(2026, 11, 6, 7, 0), 2)).toBe('07:00');
    expect(fine(localEpoch(2026, 11, 6, 0, 0), 2)).toBe('Dec 6');
  });
  it('uses local calendar anchors on hourly (1H / 1W) and 4H (1M) so western timezones never print wrong year/month on UTC boundaries', () => {
    const hourly = createTimeAxisFormatter(3_600);
    expect(hourly(localEpoch(2026, 9, 14, 7, 0), 2)).toBe('Oct 14');
    expect(hourly(localEpoch(2026, 9, 14, 15, 0), 3)).toBe('15:00');
    expect(hourly(localEpoch(2026, 10, 1, 7, 0), 1)).toBe('Nov');
    expect(hourly(localEpoch(2027, 0, 1, 7, 0), 0)).toBe('2027');
    // Simulate UTC-5 where 2027-01-01T00:00Z is Dec 31, 2026 19:00 local (tickMarkType=0 YEAR)
    // and 2026-12-01T00:00Z is Nov 30, 2026 19:00 local (tickMarkType=1 MONTH):
    expect(hourly(localEpoch(2026, 11, 31, 19, 0), 0)).toBe('Dec 31');
    expect(hourly(localEpoch(2026, 10, 30, 19, 0), 1)).toBe('Nov 30');
    expect(hourly(localEpoch(2027, 0, 1, 19, 0), 2)).toBe('2027');
    expect(hourly(localEpoch(2026, 11, 1, 19, 0), 2)).toBe('Dec');

    const fourHour = createTimeAxisFormatter(14_400);
    expect(fourHour(localEpoch(2026, 11, 6, 15, 0), 3)).toBe('Dec 6');
    expect(fourHour(localEpoch(2026, 11, 31, 19, 0), 0)).toBe('Dec 31');
    expect(fourHour(localEpoch(2026, 10, 30, 19, 0), 1)).toBe('Nov 30');
  });
  it('renders UTC calendar dates (never HH:mm) on daily intervals so 00:00Z bars never shift a day early in UTC-5', () => {
    const daily = createTimeAxisFormatter(86_400);
    expect(daily(utcEpoch(2026, 11, 6, 0, 0), 3)).toBe('Dec 6');
    expect(daily(utcEpoch(2026, 11, 1, 0, 0), 1)).toBe('Dec');
    expect(daily(utcEpoch(2027, 0, 1, 0, 0), 0)).toBe('2027');
  });
  it('leaves a business-day time to the library', () => {
    expect(formatTimeAxisTick('2026-10-14', 2)).toBeNull();
  });
  it('formats crosshair and hover timestamps identically (local for intraday, UTC calendar date for daily)', () => {
    expect(formatCrosshairTime(localEpoch(2026, 11, 6, 0, 18), 60)).toBe('Dec 6, 00:18');
    expect(formatHoverTimestamp(Number(localEpoch(2026, 11, 6, 21, 31)), 60)).toBe('Dec 6, 21:31');
    expect(formatCrosshairTime(utcEpoch(2026, 11, 6, 0, 0), 86_400)).toBe('Dec 6, 2026');
    expect(formatHoverTimestamp(Number(utcEpoch(2026, 11, 6, 0, 0)), 86_400)).toBe('Dec 6, 2026');
  });
  it('formats a clean UTC offset label', () => {
    expect(localTimezoneOffsetLabel()).toMatch(/^UTC(?:[+-]\d+(?::\d{2})?)?$/);
  });
});
