import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { buildContinuousLineSeries, chainCandles, OfficialChart } from './official-chart';
import type { MouseEventParams, Time } from 'lightweight-charts';
import { emitLaunchChanged, emitPoolChanged, emitTradeCreated } from '@/hooks/live-events';

const { getLaunchCandlesMock, getPoolCandlesMock } = vi.hoisted(() => ({
  getLaunchCandlesMock: vi.fn(), getPoolCandlesMock: vi.fn(),
}));

vi.mock('@/api/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/api/client')>(),
  getLaunchCandles: getLaunchCandlesMock,
  getPoolCandles: getPoolCandlesMock,
}));

// `chartStub` doubles as both the chart and the series returned from `addSeries` (the `apply`
// trap always returns the same object) so a test can use it as the exact Map key `seriesData`
// is keyed by, and `subscribeCrosshairMoveMock` lets a test fire a simulated hover.
const { subscribeCrosshairMoveMock, setDataMock, chartStub } = vi.hoisted(() => {
  const subscribeCrosshairMoveMock = vi.fn();
  const setDataMock = vi.fn();
  const chartStub: unknown = new Proxy(() => chartStub, {
    get: (_target, prop) => (prop === 'subscribeCrosshairMove' ? subscribeCrosshairMoveMock : prop === 'setData' ? setDataMock : chartStub),
    apply: () => chartStub,
  });
  return { subscribeCrosshairMoveMock, setDataMock, chartStub };
});

vi.mock('lightweight-charts', () => ({
  LineType: { Simple: 0, WithSteps: 1, Curved: 2 },
  // Any other method call on the chart or series is a no-op; most tests check the markup, not the canvas.
  CandlestickSeries: {}, AreaSeries: {}, createChart: () => chartStub, createSeriesMarkers: () => chartStub,
}));

const props = { candles: [], graduationTime: null, quoteSymbol: 'ETH', coverageStatus: 'caught_up' };

describe('OfficialChart candle-size tabs', () => {
  it('draws one candle per bucket even when the data has two with the same time', () => {
    setDataMock.mockClear();
    const candle = { bucketStart: 1_700_000_000, open: '1', high: '2', low: '1', close: '2' };
    render(<OfficialChart {...props} candles={[candle, { ...candle, close: '3' }]} range="1h" />);
    const times = (setDataMock.mock.calls.at(-1)![0] as Array<{ time: number }>).map((point) => point.time);
    expect(new Set(times).size).toBe(times.length);
  });

  it('leaves out a candle whose price is beyond what the chart can draw (a pool pushed to the edge of its range) instead of failing the page', () => {
    setDataMock.mockClear();
    const good = { bucketStart: 1_700_000_000, open: '0.5', high: '0.6', low: '0.4', close: '0.5' };
    const edge = { bucketStart: 1_700_003_600, open: '0.5', high: '340256786540325220000000000000000000000', low: '0.5', close: '0.5' };
    render(<OfficialChart {...props} candles={[good, edge]} range="1h" />);
    const times = (setDataMock.mock.calls.at(-1)![0] as Array<{ time: number; high?: number }>).filter((point) => point.high !== undefined).map((point) => point.time);
    expect(times).toEqual([1_700_000_000]);
  });

  it('loads a new range client-side and updates only the chart data', async () => {
    getLaunchCandlesMock.mockResolvedValueOnce({ items: [{
      intervalSeconds: 3600, bucketStart: 1_700_000_300, open: '0.0005', high: '0.0006', low: '0.0004', close: '0.0005', quoteVolume: '1',
    }], complete: true });
    render(<OfficialChart {...props} candles={[{
      bucketStart: 1_700_000_000, open: '0.00012', high: '0.00014', low: '0.00011', close: '0.00013',
    }]} source={{ launch: { chainId: 4663, tokenAddress: '0xc9e9ab90654f82893d7fd18b62f694992e8cef29' } }} range="5m" tokenSymbol="E2E" />);

    fireEvent.click(within(screen.getByRole('navigation', { name: 'Candle size' })).getByRole('link', { name: '4H' }));

    // The price itself never reaches the DOM — lightweight-charts is mocked to a no-op above, so
    // the refetch firing with the right params is the only observable, non-canvas effect here.
    await waitFor(() => expect(getLaunchCandlesMock).toHaveBeenCalledWith(4663, '0xc9e9ab90654f82893d7fd18b62f694992e8cef29', {
      currency: 'quote', range: '4h',
    }));
  });

  it('reports a picked range to onSelectRange, and loads candles when a sibling chart moves the shared range', async () => {
    getLaunchCandlesMock.mockResolvedValue({ items: [], complete: true });
    const onSelectRange = vi.fn();
    const source = { launch: { chainId: 4663, tokenAddress: '0xabc' } };
    const { rerender } = render(<OfficialChart {...props} source={source} range="5m" onSelectRange={onSelectRange} />);
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Candle size' })).getByRole('link', { name: '1D' }));
    expect(onSelectRange).toHaveBeenCalledWith('1d');
    await waitFor(() => expect(getLaunchCandlesMock).toHaveBeenLastCalledWith(4663, '0xabc', { currency: 'quote', range: '1d' }));

    getLaunchCandlesMock.mockClear();
    rerender(<OfficialChart {...props} source={source} range="1h" onSelectRange={onSelectRange} />);
    await waitFor(() => expect(getLaunchCandlesMock).toHaveBeenCalledWith(4663, '0xabc', { currency: 'quote', range: '1h' }));
    expect(within(screen.getByRole('navigation', { name: 'Candle size' })).getByRole('link', { name: '1H' })).toHaveAttribute('aria-current', 'page');
  });

  it('places range tabs below the chart and hides plotting disclaimer and token price', () => {
    render(<OfficialChart {...props} candles={[{
      bucketStart: 1_700_000_000, open: '0.00012', high: '0.00014', low: '0.00011', close: '0.00013',
    }]} range="4h" currency="usd" tokenSymbol="E2E" />);
    const chart = screen.getByTestId('official-chart-container');
    const intervals = screen.getByRole('navigation', { name: 'Candle size' });

    expect(chart.compareDocumentPosition(intervals) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(/approximate for plotting/i)).not.toBeInTheDocument();
    expect(screen.queryByTestId('chart-token-price')).not.toBeInTheDocument();
    expect(within(intervals).getByRole('link', { name: '4H' })).toHaveAttribute('aria-current', 'page');
  });

  it('offers 1m, 5m, 1H, 4H and 1D (the size of one candle), and marks the active one', () => {
    render(<OfficialChart {...props} range="1h" currency="usd" />);
    const nav = screen.getByRole('navigation', { name: 'Candle size' });
    expect(within(nav).getAllByRole('link').map((link) => link.textContent)).toEqual(['1m', '5m', '1H', '4H', '1D']);
    expect(nav).toHaveClass('inline-flex', 'flex-wrap');
    expect(within(nav).getByText('1H')).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByText('1D')).toHaveAttribute('href', '?currency=usd&range=1d');
  });

  it('offers 1H, 1D, 1W, 1M and 1Y (a span of time) for the line chart, and marks the active one', () => {
    render(<OfficialChart {...props} chartStyle="line" range="w1d" currency="usd" />);
    const nav = screen.getByRole('navigation', { name: 'Time range' });
    expect(within(nav).getAllByRole('link').map((link) => link.textContent)).toEqual(['1H', '1D', '1W', '1M', '1Y']);
    expect(within(nav).getByText('1D')).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByText('1W')).toHaveAttribute('href', '?currency=usd&range=w1w');
  });

  it('does not show a separate latest token price above the chart', () => {
    render(<OfficialChart {...props} candles={[{
      bucketStart: 1_700_000_000, open: '0.00012', high: '0.00014', low: '0.00011', close: '0.00013',
    }]} currency="quote" />);
    expect(screen.queryByTestId('chart-token-price')).not.toBeInTheDocument();
  });

  it('keeps the selected range when switching currency', () => {
    render(<OfficialChart {...props} range="4h" currency="quote" />);
    expect(screen.getByRole('link', { name: 'USD' })).toHaveAttribute('href', '?currency=usd&range=4h');
  });

  it('refetches from getPoolCandles (not getLaunchCandles) when given a pool source', async () => {
    getPoolCandlesMock.mockResolvedValueOnce({ items: [{
      bucketStart: 1_700_000_300, open: '0.0005', high: '0.0006', low: '0.0004', close: '0.0005',
    }], complete: true });
    render(<OfficialChart {...props} candles={[{
      bucketStart: 1_700_000_000, open: '0.00012', high: '0.00014', low: '0.00011', close: '0.00013',
    }]} source={{ pool: { chainId: 4663, protocol: 'uniswap_v4', poolId: '0xpool', displayedToken: '0xtoken' } }}
      range="5m" tokenSymbol="MOCK1" />);

    fireEvent.click(within(screen.getByRole('navigation', { name: 'Candle size' })).getByRole('link', { name: '4H' }));

    await waitFor(() => expect(getPoolCandlesMock).toHaveBeenCalledWith(
      { chainId: 4663, protocol: 'uniswap_v4', poolId: '0xpool', displayedToken: '0xtoken' }, '4h',
    ));
    expect(getLaunchCandlesMock).not.toHaveBeenCalled();
  });

  it('hides the quote/USD currency toggle when showCurrencyToggle is false', () => {
    render(<OfficialChart {...props} showCurrencyToggle={false} />);
    expect(screen.queryByRole('navigation', { name: 'Chart currency' })).not.toBeInTheDocument();
  });

  it('reports the hovered point to onHoverPoint, then null on mouse leave', () => {
    const onHoverPoint = vi.fn();
    render(<OfficialChart {...props} candles={[{
      bucketStart: 1_700_000_000, open: '0.00012', high: '0.00014', low: '0.00011', close: '0.00013',
    }]} currency="quote" onHoverPoint={onHoverPoint} />);
    const handler = subscribeCrosshairMoveMock.mock.calls.at(-1)![0] as (param: MouseEventParams<Time>) => void;

    act(() => {
      handler({
        time: 1_699_990_000 as Time,
        seriesData: new Map([[chartStub, { time: 1_699_990_000 as Time, open: 0.0005, high: 0.0006, low: 0.0004, close: 0.00055 }]]),
      } as unknown as MouseEventParams<Time>);
    });
    expect(onHoverPoint).toHaveBeenLastCalledWith({ time: 1_699_990_000, close: 0.00055, currency: 'quote', range: '1h' });

    act(() => { handler({ seriesData: new Map() } as unknown as MouseEventParams<Time>); });
    expect(onHoverPoint).toHaveBeenLastCalledWith(null);
  });

  it('shows open, high, low and close of the hovered candle in a tooltip, and removes it on leave', () => {
    render(<OfficialChart {...props} candles={[{
      bucketStart: 1_700_000_000, open: '0.00012', high: '0.00014', low: '0.00011', close: '0.00013',
    }]} currency="quote" />);
    const handler = subscribeCrosshairMoveMock.mock.calls.at(-1)![0] as (param: MouseEventParams<Time>) => void;
    act(() => {
      handler({
        time: 1_699_990_000 as Time, point: { x: 80, y: 90 },
        seriesData: new Map([[chartStub, { time: 1_699_990_000 as Time, open: 0.0005, high: 0.0006, low: 0.0004, close: 0.00055 }]]),
      } as unknown as MouseEventParams<Time>);
    });
    const box = screen.getByTestId('chart-ohlc-tooltip');
    expect(box).toHaveTextContent('Open');
    expect(box).toHaveTextContent('Close');
    act(() => { handler({ seriesData: new Map() } as unknown as MouseEventParams<Time>); });
    expect(screen.queryByTestId('chart-ohlc-tooltip')).toBeNull();
  });

  it('reports which currency the hovered point is in', () => {
    const onHoverPoint = vi.fn();
    render(<OfficialChart {...props} candles={[{
      bucketStart: 1_700_000_000, open: '0.00012', high: '0.00014', low: '0.00011', close: '0.00013',
    }]} currency="usd" onHoverPoint={onHoverPoint} />);
    const handler = subscribeCrosshairMoveMock.mock.calls.at(-1)![0] as (param: MouseEventParams<Time>) => void;

    act(() => {
      handler({
        time: 1_699_990_000 as Time,
        seriesData: new Map([[chartStub, { time: 1_699_990_000 as Time, open: 0.5, high: 0.6, low: 0.4, close: 0.55 }]]),
      } as unknown as MouseEventParams<Time>);
    });
    expect(onHoverPoint).toHaveBeenLastCalledWith({ time: 1_699_990_000, close: 0.55, currency: 'usd', range: '1h' });
  });

  it('suppresses stale-currency hover callbacks while a USD-to-ETH candle fetch is in flight', async () => {
    getLaunchCandlesMock.mockReset();
    let resolveEth!: (page: { items: []; complete: boolean }) => void;
    getLaunchCandlesMock.mockReturnValueOnce(new Promise((resolve) => { resolveEth = resolve as never; }));
    const onHoverPoint = vi.fn();
    render(
      <OfficialChart
        {...props}
        candles={[{ bucketStart: 1_700_000_000, open: '0.0777', high: '0.0777', low: '0.0777', close: '0.0777' }]}
        currency="usd"
        range="1h"
        source={{ launch: { chainId: 4663, tokenAddress: '0xabc' } }}
        onHoverPoint={onHoverPoint}
      />,
    );
    const handler = subscribeCrosshairMoveMock.mock.calls.at(-1)![0] as (param: MouseEventParams<Time>) => void;
    // Switch from USD to ETH; ETH fetch is still pending so chart data is stale USD.
    fireEvent.click(screen.getByRole('link', { name: 'ETH' }));
    onHoverPoint.mockClear();
    act(() => {
      handler({ time: 1_700_000_000 as Time, seriesData: new Map([[chartStub, { time: 1_700_000_000, close: 0.0777 }]]) } as unknown as MouseEventParams<Time>);
    });
    expect(onHoverPoint).toHaveBeenLastCalledWith(null);
    resolveEth({ items: [], complete: true });
    await act(async () => { await Promise.resolve(); });
  });
});

describe('OfficialChart live candles', () => {
  it('reloads the latest launch candle directly after a trade is committed', async () => {
    getLaunchCandlesMock.mockReset();
    getLaunchCandlesMock.mockResolvedValue({ items: [], complete: true });
    render(<OfficialChart {...props} source={{ launch: { chainId: 4663, tokenAddress: '0xAbC' } }} range="4h" />);
    await act(async () => { emitTradeCreated({ chainId: 4663, tokenAddress: '0xabc' }); });
    expect(getLaunchCandlesMock).toHaveBeenCalledWith(4663, '0xAbC', { currency: 'quote', range: '4h', venue: undefined });
  });
  it("reloads the candles for the range on screen when its launch's figures change, and ignores another launch", async () => {
    getLaunchCandlesMock.mockReset();
    getLaunchCandlesMock.mockResolvedValue({ items: [], complete: true });
    render(<OfficialChart {...props} source={{ launch: { chainId: 4663, tokenAddress: '0xAbC' } }} range="4h" />);
    await act(async () => { emitLaunchChanged({ chainId: 4663, tokenAddress: '0xother' }); });
    expect(getLaunchCandlesMock).not.toHaveBeenCalled();
    await act(async () => { emitLaunchChanged({ chainId: 4663, tokenAddress: '0xabc' }); });
    expect(getLaunchCandlesMock).toHaveBeenCalledWith(4663, '0xAbC', { currency: 'quote', range: '4h', venue: undefined });
  });

  it('reloads a pool chart when a swap lands in that pool only', async () => {
    getPoolCandlesMock.mockReset();
    getPoolCandlesMock.mockResolvedValue({ items: [], complete: true });
    const poolId = `0x${'ab'.repeat(32)}`;
    render(<OfficialChart {...props} source={{ pool: { chainId: 4663, protocol: 'uniswap_v4', poolId, displayedToken: '0x1' } }} range="5m" />);
    await act(async () => { emitPoolChanged({ chainId: 4663, poolId: `0x${'cd'.repeat(32)}` }); });
    expect(getPoolCandlesMock).not.toHaveBeenCalled();
    await act(async () => { emitPoolChanged({ chainId: 4663, poolId }); });
    expect(getPoolCandlesMock).toHaveBeenCalledTimes(1);
  });

  it('never overwrites fresh server candles with a stale cached tab after switching currencies', async () => {
    getLaunchCandlesMock.mockReset();
    getLaunchCandlesMock.mockResolvedValueOnce({
      items: [{ intervalSeconds: 3600, bucketStart: 1_700_000_000, open: '2', high: '2', low: '2', close: '2', quoteVolume: '1' }],
      complete: true,
    });
    const oldCandles = [{ bucketStart: 1_700_000_000, open: '1', high: '1', low: '1', close: '1' }];
    const freshCandles = [{ bucketStart: 1_700_000_000, open: '5', high: '5', low: '5', close: '5' }];
    const source = { launch: { chainId: 4663, tokenAddress: '0xabc' } };
    const { rerender } = render(<OfficialChart {...props} candles={oldCandles} currency="usd" range="1h" source={source} />);
    fireEvent.click(screen.getByRole('link', { name: 'ETH' }));
    await waitFor(() => expect(getLaunchCandlesMock).toHaveBeenCalledTimes(1));

    rerender(<OfficialChart {...props} candles={freshCandles} currency="usd" range="1h" source={{ launch: { chainId: 4663, tokenAddress: '0xabc' } }} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('official-chart-container')).toHaveAttribute('data-latest-candle-close', '5');
  });
});

describe('chainCandles & buildContinuousLineSeries', () => {
  it('chains sparse candles from prior close so wicks and red bodies match Pons/DEXScreener', () => {
    const chained = chainCandles([
      { bucketStart: 1_796_566_800, open: '0.00000257', high: '0.00000257', low: '0.00000257', close: '0.00000257' },
      { bucketStart: 1_796_566_980, open: '0.00000265', high: '0.00000265', low: '0.00000244', close: '0.00000244' },
      { bucketStart: 1_796_567_460, open: '0.00000237', high: '0.00000237', low: '0.00000237', close: '0.00000237' },
    ]);
    // Candle 2 opens at prior close (257), wicks up to 265, closes at 244 (red body + top wick).
    expect(chained[1]).toMatchObject({ open: 0.00000257, high: 0.00000265, low: 0.00000244, close: 0.00000244 });
    // Candle 3 opens at prior close (244) and closes at 237 (solid red body, not a floating flat dash).
    expect(chained[2]).toMatchObject({ open: 0.00000244, high: 0.00000244, low: 0.00000237, close: 0.00000237 });
  });

  it('builds a continuous carried-forward line series even from newest-first unsorted input with zero internal gaps', () => {
    const now = 1_796_567_700;
    const points = buildContinuousLineSeries([
      { bucketStart: 1_796_567_100, open: '2', high: '2', low: '2', close: '2' },
      { bucketStart: 1_796_566_800, open: '1', high: '1', low: '1', close: '1' },
    ], '1m', now);
    const firstValIdx = points.findIndex((p) => p.value !== undefined);
    expect(firstValIdx).toBeGreaterThan(0); // leading pre-launch whitespace preserved
    // Strictly increasing timestamps (no duplicate overlap from unsorted input) and zero internal gaps.
    expect(points.every((p, i) => i === 0 || Number(p.time) > Number(points[i - 1]!.time))).toBe(true);
    expect(points.slice(firstValIdx).every((p) => typeof p.value === 'number')).toBe(true);
    expect(points.at(-1)?.value).toBe(2);
    expect(Number(points.at(-1)?.time)).toBeGreaterThanOrEqual(1_796_567_700);
  });

  it('expands a single active bucket into [open, close] so AreaSeries never renders a centered bar with the live dot in the middle', () => {
    const bucketStart = 1_796_580_000; // 01:00
    const now = bucketStart + 2_268;   // 01:37
    const points = buildContinuousLineSeries([
      { bucketStart, open: '0.00000318', high: '0.0000147', low: '0.00000297', close: '0.0000118' },
    ], 'w1w', now);
    const valued = points.filter((p) => p.value !== undefined);
    expect(valued).toEqual([
      { time: bucketStart, value: 0.00000318 },
      { time: now, value: 0.0000118 },
    ]);
    // Clock-skew / zero-elapsed fallback stays strictly increasing without jumping into the next hour.
    const sameSec = buildContinuousLineSeries([
      { bucketStart, open: '0.0000118', high: '0.0000118', low: '0.0000118', close: '0.0000118' },
    ], 'w1w', bucketStart);
    expect(sameSec.filter((p) => p.value !== undefined)).toEqual([
      { time: bucketStart, value: 0.0000118 },
      { time: bucketStart + 1, value: 0.0000118 },
    ]);
  });
});

