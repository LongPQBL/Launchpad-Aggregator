import { describe, expect, it } from 'vitest';
import { formatCrosshairTime, formatTimeAxisTick } from './time-axis';

const localEpoch = (y: number, m: number, d: number, hh = 0, mm = 0) => Math.floor(new Date(y, m, d, hh, mm, 0).getTime() / 1000) as never;

describe('formatTimeAxisTick', () => {
  it('writes a time of day as HH:mm in the local timezone', () => {
    expect(formatTimeAxisTick(localEpoch(2026, 9, 14, 6, 5), 3)).toBe('06:05');
  });
  it('writes a day boundary as month and day in the local timezone, not a bare number', () => {
    expect(formatTimeAxisTick(localEpoch(2026, 9, 14, 0, 0), 2)).toBe('Oct 14');
  });
  it('writes month and year boundaries in the local timezone', () => {
    expect(formatTimeAxisTick(localEpoch(2026, 10, 1, 0, 0), 1)).toBe('Nov');
    expect(formatTimeAxisTick(localEpoch(2027, 0, 1, 0, 0), 0)).toBe('2027');
  });
  it('leaves a business-day time to the library', () => {
    expect(formatTimeAxisTick('2026-10-14', 2)).toBeNull();
  });
  it('formats crosshair hover timestamps in the local timezone', () => {
    expect(formatCrosshairTime(localEpoch(2026, 11, 6, 0, 18))).toBe('Dec 6, 00:18');
  });
});
