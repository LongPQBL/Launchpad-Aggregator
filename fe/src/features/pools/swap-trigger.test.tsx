import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { openWalletDialog } from '@/wallet/open-wallet-dialog';
import { SwapTrigger } from './swap-trigger';

vi.mock('@/trading/swap-panel', () => ({ SwapPanel: ({ venue, usdPrices }: { venue?: string; usdPrices?: Record<string, string | null> }) => <div data-usd={JSON.stringify(usdPrices ?? null)}>{`swap panel ${venue}`}</div> }));
vi.mock('@/trading/v4-swap-panel', () => ({ V4SwapPanel: ({ usdPrices }: { usdPrices?: Record<string, string | null> }) => <div data-usd={JSON.stringify(usdPrices ?? null)}>v4 panel</div> }));

const props = {
  protocol: 'uniswap_v4' as const,
  poolId: `0x${'a'.repeat(64)}` as `0x${string}`,
  tokenA: { address: '0x1111111111111111111111111111111111111111' as const, symbol: 'AAA', decimals: 18, logoUri: null },
  tokenB: { address: '0x2222222222222222222222222222222222222222' as const, symbol: 'BBB', decimals: 18, logoUri: null },
  fee: 3000,
  tickSpacing: 60,
  hooks: '0x0000000000000000000000000000000000000000' as const,
  explorerBase: null,
};

describe('SwapTrigger', () => {
  // The wallet dialog sits above the swap dialog, allowing both to remain open together.
  it('keeps the swap dialog open when a panel asks the header to open the wallet dialog', () => {
    render(<SwapTrigger {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Swap' }));
    expect(screen.getByRole('dialog', { name: 'AAA / BBB' })).toBeInTheDocument();
    act(() => openWalletDialog());
    expect(screen.getByRole('dialog', { name: 'AAA / BBB' })).toBeInTheDocument();
  });

  it('ignores the wallet-dialog event while its own dialog is closed and still opens afterwards', () => {
    render(<SwapTrigger {...props} />);
    act(() => openWalletDialog());
    fireEvent.click(screen.getByRole('button', { name: 'Swap' }));
    expect(screen.getByRole('dialog', { name: 'AAA / BBB' })).toBeInTheDocument();
  });

  it('opens the same swap panel for V3 and for V2, telling it which venue it is quoting', () => {
    const { unmount } = render(<SwapTrigger {...props} protocol="uniswap_v3" poolId="0x3333333333333333333333333333333333333333" />);
    fireEvent.click(screen.getByRole('button', { name: 'Swap' }));
    expect(screen.getByText('swap panel v3')).toBeInTheDocument();
    unmount();
    render(<SwapTrigger {...props} protocol="uniswap_v2" poolId="0x3333333333333333333333333333333333333333" usdPrices={{ [props.tokenA.address]: '2.5' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Swap' }));
    const el = screen.getByText('swap panel v2');
    expect(el).toBeInTheDocument();
    expect(el).toHaveAttribute('data-usd', JSON.stringify({ [props.tokenA.address]: '2.5' }));
  });
});
