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
        <div className="flex flex-wrap items-center justify-between gap-2 sm:gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 sm:gap-x-5">
            <Link href="/launches" className="whitespace-nowrap text-base font-semibold tracking-tight text-foreground transition-opacity hover:opacity-80 sm:text-lg">
              Launchpad Aggregator
            </Link>
            <MainNav />
          </div>
          <div className="flex items-center gap-2 sm:gap-3">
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
