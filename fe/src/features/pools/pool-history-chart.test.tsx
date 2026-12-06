import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MouseEventParams, Time } from 'lightweight-charts';
import type { PoolDayHistory } from '@/api/client';
import { PoolHistoryChart, formatBucketTime, latestTvl, windowLabel, windowTotal } from './pool-history-chart';

const { setData, addSeries, subscribeCrosshairMove, fitContent, setVisibleLogicalRange } = vi.hoisted(() => {
  const setData = vi.fn();
  const fitContent = vi.fn();
  const setVisibleLogicalRange = vi.fn();
  return { setData, fitContent, setVisibleLogicalRange, subscribeCrosshairMove: vi.fn(), addSeries: vi.fn((_type?: unknown, _options?: unknown) => ({ setData })) };
});
vi.mock('lightweight-charts', () => ({
  LineType: { Simple: 0, WithSteps: 1, Curved: 2 },
  HistogramSeries: { kind: 'histogram' }, AreaSeries: { kind: 'area' },
  createChart: () => ({ addSeries, subscribeCrosshairMove, unsubscribeCrosshairMove: vi.fn(), remove: vi.fn(), timeScale: () => ({ fitContent, setVisibleLogicalRange, timeToCoordinate: (time: number) => time / 1000, width: () => 600 }) }),
}));

const DAY = 86_400;
const items: PoolDayHistory[] = [
  { day: 10 * DAY, tradeCount: 3, volumeUsd: '1500', tvlUsd: '40000' },
  { day: 11 * DAY, tradeCount: 0, volumeUsd: '0', tvlUsd: null },
  { day: 12 * DAY, tradeCount: 2, volumeUsd: '500', tvlUsd: '50000' },
];

beforeEach(() => { setData.mockClear(); addSeries.mockClear(); subscribeCrosshairMove.mockClear(); setVisibleLogicalRange.mockClear(); fitContent.mockClear(); });

describe('history helpers', () => {
  it('sums the available buckets and counts the unavailable ones; nothing to sum is null', () => {
    expect(windowTotal(items)).toEqual({ total: '2000', missing: 0 });
    expect(windowTotal([...items, { day: 13 * DAY, tradeCount: 1, volumeUsd: null, tvlUsd: null }])).toEqual({ total: '2000', missing: 1 });
    expect(windowTotal([{ day: 13 * DAY, tradeCount: 1, volumeUsd: null, tvlUsd: null }])).toBeNull();
    expect(windowTotal([])).toBeNull();
  });
  it('finds the latest TVL and formats UTC bucket times and window labels', () => {
    expect(latestTvl(items)?.day).toBe(12 * DAY);
    expect(latestTvl(items.map((item) => ({ ...item, tvlUsd: null })))).toBeNull();
    expect(formatBucketTime(10 * DAY, DAY)).toBe('Jan 11, 1970');
    expect(formatBucketTime(10 * DAY + 3600 * 14 + 1800, 60)).toBe('Jan 11, 14:30');
    expect([windowLabel(3600), windowLabel(86_400), windowLabel(7 * 86_400)]).toEqual(['1 hour', '1 day', '7 days']);
  });
});

describe('PoolHistoryChart', () => {
  it('draws Volume as a histogram and sends a gap, not a zero, for an unavailable bucket', () => {
    render(<PoolHistoryChart items={[...items, { day: 13 * DAY, tradeCount: 1, volumeUsd: null, tvlUsd: null }]} complete metric="volume" />);
    expect(addSeries.mock.calls[0]![0]).toMatchObject({ kind: 'histogram' });
    const points = setData.mock.calls.at(-1)![0] as Array<{ time: number; value?: number }>;
    expect(points).toEqual([
      { time: 10 * DAY, value: 1500 }, { time: 11 * DAY, value: 0 }, { time: 12 * DAY, value: 500 }, { time: 13 * DAY },
    ]);
  });

  it('shows the stretch with data at readable bar width, not all 168 bars of the tab squeezed together', () => {
    // A week of hourly bars with trades in only the last 12: the view starts 24 bars from the end (the minimum), so each bar is wide.
    const week: PoolDayHistory[] = Array.from({ length: 168 }, (_, index) => (index >= 156
      ? { day: index * 3600, tradeCount: 1, volumeUsd: '100', tvlUsd: null }
      : { day: index * 3600, tradeCount: 0, volumeUsd: null, tvlUsd: null }));
    render(<PoolHistoryChart items={week} complete metric="volume" intervalSeconds={3600} />);
    expect(fitContent).not.toHaveBeenCalled();
    expect(setVisibleLogicalRange).toHaveBeenLastCalledWith({ from: 168 - 24, to: 167.5 });
  });

  it('caps the view at 60 bars when the data spans more, and shows everything when there are fewer bars than that', () => {
    const many: PoolDayHistory[] = Array.from({ length: 168 }, (_, index) => ({ day: index * 3600, tradeCount: 1, volumeUsd: '10', tvlUsd: null }));
    render(<PoolHistoryChart items={many} complete metric="volume" intervalSeconds={3600} />);
    expect(setVisibleLogicalRange).toHaveBeenLastCalledWith({ from: 168 - 60, to: 167.5 });
    setVisibleLogicalRange.mockClear();
    render(<PoolHistoryChart items={items} complete metric="volume" intervalSeconds={DAY} />);
    expect(setVisibleLogicalRange).toHaveBeenLastCalledWith({ from: 0, to: 2.5 });
  });

  it('draws TVL as an area and leaves buckets without a snapshot as gaps', () => {
    render(<PoolHistoryChart items={items} complete metric="tvl" />);
    expect(addSeries.mock.calls[0]![0]).toMatchObject({ kind: 'area' });
    expect(setData.mock.calls.at(-1)![0]).toEqual([{ time: 10 * DAY, value: 40000 }, { time: 11 * DAY }, { time: 12 * DAY, value: 50000 }]);
  });

  it('shows the window total by default and the hovered bucket on hover, with "Unavailable" for a gap', () => {
    render(<PoolHistoryChart items={[...items, { day: 13 * DAY, tradeCount: 1, volumeUsd: null, tvlUsd: null }]} complete metric="volume" intervalSeconds={DAY} />);
    const readout = screen.getByTestId('pool-history-readout');
    // One bucket is null: the total is a minimum and says so, instead of claiming the whole window.
    expect(readout).toHaveTextContent('$2.0K+');
    expect(readout).toHaveTextContent('1 of 4 buckets unavailable');
    const onMove = subscribeCrosshairMove.mock.calls.at(-1)![0] as (param: MouseEventParams<Time>) => void;
    act(() => { onMove({ time: (10 * DAY) as Time } as MouseEventParams<Time>); });
    expect(readout).toHaveTextContent('$1.5K');
    expect(readout).toHaveTextContent('Volume · Jan 11, 1970');
    act(() => { onMove({ time: (13 * DAY) as Time } as MouseEventParams<Time>); });
    expect(readout).toHaveTextContent('Unavailable');
    act(() => { onMove({} as MouseEventParams<Time>); });
    expect(readout).toHaveTextContent('Total, last 4 days');
  });

  it('highlights the volume bar under the pointer and clears it when the pointer leaves', () => {
    render(<PoolHistoryChart items={items} complete metric="volume" intervalSeconds={DAY} />);
    const onMove = subscribeCrosshairMove.mock.calls.at(-1)![0] as (param: MouseEventParams<Time>) => void;
    act(() => { onMove({ time: (10 * DAY) as Time, point: { x: 50, y: 20 } } as MouseEventParams<Time>); });
    expect(screen.getByTestId('chart-bar-highlight')).toBeInTheDocument();
    act(() => { onMove({} as MouseEventParams<Time>); });
    expect(screen.queryByTestId('chart-bar-highlight')).toBeNull();
  });

  it('says Unavailable when no bucket has a value', () => {
    render(<PoolHistoryChart items={[{ day: 13 * DAY, tradeCount: 1, volumeUsd: null, tvlUsd: null }]} complete metric="volume" intervalSeconds={DAY} />);
    expect(screen.getByTestId('pool-history-readout')).toHaveTextContent('Unavailable');
  });

  it('shows the total when every bucket is available, and the latest value for TVL', () => {
    const { unmount } = render(<PoolHistoryChart items={items} complete metric="volume" intervalSeconds={DAY} />);
    expect(screen.getByTestId('pool-history-readout')).toHaveTextContent('$2.0K');
    unmount();
    render(<PoolHistoryChart items={items} complete metric="tvl" intervalSeconds={DAY} />);
    expect(screen.getByTestId('pool-history-readout')).toHaveTextContent('$50.0K');
    expect(screen.getByTestId('pool-history-readout')).toHaveTextContent('Latest, Jan 13, 1970');
  });

  it('says so when no TVL was recorded, and hides the chart', () => {
    render(<PoolHistoryChart items={items.map((day) => ({ ...day, tvlUsd: null }))} complete metric="tvl" />);
    expect(screen.getByRole('status')).toHaveTextContent('No TVL history recorded');
    expect(screen.getByTestId('history-chart-container').parentElement).toHaveClass('hidden');
  });

  it('shows loading and error states instead of the chart', () => {
    const { rerender } = render(<PoolHistoryChart items={items} complete metric="volume" loading />);
    expect(screen.getByRole('status', { name: 'Loading history' })).toBeInTheDocument();
    rerender(<PoolHistoryChart items={items} complete metric="volume" error />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load this history.');
  });

  it('warns when the pool is still being indexed', () => {
    render(<PoolHistoryChart items={items} complete={false} metric="volume" />);
    expect(screen.getByText(/still being indexed/)).toBeInTheDocument();
  });
});

import { formatUsdAxis, withZeroBaseline } from './pool-history-chart';

describe('withZeroBaseline', () => {
  it('always starts the TVL axis at 0, also for a flat series so axis ticks are not all identical', () => {
    expect(withZeroBaseline({ priceRange: { minValue: 3495, maxValue: 3495 } })?.priceRange).toEqual({ minValue: 0, maxValue: 3495 });
  });
  it('anchors a series with real variation at 0 too, and leaves a non-positive range alone', () => {
    expect(withZeroBaseline({ priceRange: { minValue: 100, maxValue: 150 } })?.priceRange).toEqual({ minValue: 0, maxValue: 150 });
    const empty = { priceRange: { minValue: -5, maxValue: 0 } };
    expect(withZeroBaseline(empty)).toBe(empty);
  });
  it('passes through a missing range', () => {
    expect(withZeroBaseline(null)).toBeNull();
  });
});

describe('formatUsdAxis', () => {
  it('never shows a negative amount for a crosshair below the baseline', () => {
    expect(formatUsdAxis(-0.004)).toBe('$0.00');
    expect(formatUsdAxis(1.4e-16)).toBe('$0.00');
    expect(formatUsdAxis(1500)).toBe('$1.5K');
  });
});


describe('volume with unpriced trades', () => {
  it('says the volume is unavailable instead of drawing a flat $0 line', () => {
    const items = [
      { day: 1_800_000_000, volumeUsd: null, tvlUsd: null, tradeCount: 12 },
      { day: 1_800_003_600, volumeUsd: '0', tvlUsd: null, tradeCount: 0 },
    ] as never;
    render(<PoolHistoryChart items={items} complete metric="volume" intervalSeconds={3_600} />);
    expect(screen.getByRole('status')).toHaveTextContent('Volume is unavailable: these trades have no USD price.');
    expect(screen.queryByTestId('history-chart-container')?.parentElement).toHaveClass('hidden');
  });
});

describe('volume bars have no floating last-value label', () => {
  it('turns off the label and price line of the volume histogram, which would follow the last visible bar and change on zoom', () => {
    addSeries.mockClear();
    render(<PoolHistoryChart items={[{ day: 1_800_000_000, volumeUsd: '5.69', tvlUsd: null, tradeCount: 1 }] as never} complete metric="volume" intervalSeconds={3_600} />);
    expect(addSeries).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ lastValueVisible: false, priceLineVisible: false }));
  });
});
