import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LAUNCH_CHANGED_EVENT, POOL_CHANGED_EVENT, TRADE_CREATED_EVENT } from '@/hooks/live-events';
import { launchResourceKey } from '@/hooks/resource-keys';
import { LiveRefreshIndicator } from './live-refresh-indicator';

const refreshMock = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: refreshMock }) }));

type Listener = (event: { data: string }) => void;
class MockEventSource {
  static instances: MockEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();
  private listeners = new Map<string, Set<Listener>>();
  constructor() { MockEventSource.instances.push(this); }
  addEventListener(type: string, listener: Listener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }
  removeEventListener(): void {}
  dispatch(type: string, data: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ data: JSON.stringify(data) });
  }
}

beforeEach(() => { MockEventSource.instances = []; refreshMock.mockClear(); vi.stubGlobal('EventSource', MockEventSource); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('LiveRefreshIndicator', () => {
  const token = '0x1111111111111111111111111111111111111111';

  it('announces a matching trade.created on window so list components can update without a full refresh', () => {
    const seen = vi.fn();
    window.addEventListener(TRADE_CREATED_EVENT, (event) => seen((event as CustomEvent).detail));
    render(<LiveRefreshIndicator resourceKeys={[launchResourceKey(4663, token)]} />);
    act(() => { MockEventSource.instances[0]!.dispatch('trade.created', { chainId: 4663, tokenAddress: token }); });
    expect(seen).toHaveBeenCalledWith({ chainId: 4663, tokenAddress: token });
  });

  it('does not announce launch.changed or a trade for a token it does not watch', () => {
    const seen = vi.fn();
    window.addEventListener(TRADE_CREATED_EVENT, seen);
    render(<LiveRefreshIndicator resourceKeys={[launchResourceKey(4663, token)]} />);
    act(() => {
      MockEventSource.instances[0]!.dispatch('launch.changed', { chainId: 4663, tokenAddress: token });
      MockEventSource.instances[0]!.dispatch('trade.created', { chainId: 4663, tokenAddress: '0x2222222222222222222222222222222222222222' });
    });
    expect(seen).not.toHaveBeenCalled();
  });

  it('announces launch.changed and pool.changed on window as their own events', () => {
    const launch = vi.fn();
    const poolChanged = vi.fn();
    const trade = vi.fn();
    window.addEventListener(LAUNCH_CHANGED_EVENT, (event) => launch((event as CustomEvent).detail));
    window.addEventListener(POOL_CHANGED_EVENT, (event) => poolChanged((event as CustomEvent).detail));
    window.addEventListener(TRADE_CREATED_EVENT, trade);
    render(<LiveRefreshIndicator resourceKeys={['chain:4663']} />);
    const poolId = `0x${'ab'.repeat(32)}`;
    act(() => {
      MockEventSource.instances[0]!.dispatch('launch.changed', { chainId: 4663, tokenAddress: token });
      MockEventSource.instances[0]!.dispatch('pool.changed', { chainId: 4663, poolId, poolTokens: [token] });
    });
    expect(launch).toHaveBeenCalledWith({ chainId: 4663, tokenAddress: token });
    expect(poolChanged).toHaveBeenCalledWith({ chainId: 4663, poolId, poolTokens: [token] });
    expect(trade).not.toHaveBeenCalled();
  });

  it('skips router.refresh on per-item SSE events when skipRouterRefresh is set, while still dispatching window events and coverage refreshes', () => {
    vi.useFakeTimers();
    try {
      const launch = vi.fn();
      window.addEventListener(LAUNCH_CHANGED_EVENT, (event) => launch((event as CustomEvent).detail));
      render(<LiveRefreshIndicator resourceKeys={['chain:4663']} skipRouterRefresh />);
      act(() => {
        MockEventSource.instances[0]!.dispatch('launch.changed', { chainId: 4663, tokenAddress: token });
        vi.advanceTimersByTime(500);
      });
      expect(launch).toHaveBeenCalledWith({ chainId: 4663, tokenAddress: token });
      expect(refreshMock).not.toHaveBeenCalled();
      act(() => {
        MockEventSource.instances[0]!.dispatch('coverage.changed', { chainId: 4663 });
        vi.advanceTimersByTime(500);
      });
      expect(refreshMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
