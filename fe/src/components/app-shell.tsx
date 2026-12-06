import type { ReactNode } from 'react';
import Link from 'next/link';
import { WalletControl } from '@/wallet/wallet-control';
import { GlobalSearch } from './global-search';
import { MainNav } from './main-nav';
import { ThemeToggle } from './theme-toggle';
import { StickyAppHeader } from './sticky-app-header';

export function AppShell({ children }: { children: ReactNode }) {
  return (
    <div data-testid="app-shell" className="min-h-dvh bg-background text-foreground">
      <StickyAppHeader className="sticky top-0 z-50 border-b border-border bg-card px-4 py-2.5 sm:px-8 sm:py-3 lg:px-[5.3vw]">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-2 sm:gap-3">
          <Link href="/launches" className="min-w-0 truncate text-[15px] font-semibold tracking-tight text-foreground transition-opacity hover:opacity-80 sm:text-lg">
            Launchpad Aggregator
          </Link>
          <div className="order-3 w-full sm:order-none sm:mr-auto sm:w-auto">
            <MainNav />
          </div>
          <div className="flex shrink-0 items-center gap-1 sm:gap-3">
            <GlobalSearch />
            <ThemeToggle />
            <WalletControl />
          </div>
        </div>
      </StickyAppHeader>
      <main className="px-4 py-6 sm:px-8 lg:px-[5.3vw]">{children}</main>
    </div>
  );
}
