'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getLaunchPools, getPools, poolHref, type PoolPage, type PoolSummary } from '@/api/client';
import { launchpadOfficialPoolLabel } from '@/api/launchpads';
import { PageHeading } from '@/components/page-heading';
import { PoolLogo, type PoolLogoToken } from './pool-logo';
import { useLiveFirstPage } from '@/hooks/use-live-first-page';
import { POOL_CHANGED_EVENT } from '@/hooks/live-events';
import { mergeRefreshedPage, refreshRowsInPlace } from '@/lib/merge-refreshed-page';
import { cn } from '@/lib/utils';
import { poolColumnWidth, type PoolColumnId } from './pool-columns';
import { formatPoolFee, formatPoolUsd, formatVolumeToTvl, isHighFeePool, poolAge, short, volumeToTvl } from './pool-format';
import { RollingText } from '@/components/percent-change';

function side(address: string): string { return address.toLowerCase(); }

export interface PoolListDisplayedToken { address: string; symbol: string; logoUri: string | null }
export type PrimaryLaunchVenue =
  | { kind: 'curve'; token: PoolListDisplayedToken; quoteSymbol: string; chainId: number; platform?: string;
      /** The launch's official 24 h USD volume and its launch time (unix seconds); null when unavailable. A curve has no TVL. */
      volume24hUsd?: string | null; launchTimestamp?: number | null }
  | { kind: 'pool'; pool: PoolSummary | null; poolId: string; protocol: string; platform?: string };

const HIDE_HIGH_FEE_KEY = 'hideHighFeePools';

type PoolSort = 'volume24hUsd' | 'tvlUsd' | 'volume30dUsd' | 'volumeToTvl' | 'age';
const POOL_SORT_COLUMNS: { label: string; sort: PoolSort; defaultDirection: 'asc' | 'desc'; column: PoolColumnId; title?: string }[] = [
  { label: 'TVL', sort: 'tvlUsd', defaultDirection: 'desc', column: 'tvl' },
  { label: '24H Volume', sort: 'volume24hUsd', defaultDirection: 'desc', column: 'volume24h' },
  {
    label: '30D Volume',
    sort: 'volume30dUsd',
    defaultDirection: 'desc',
    column: 'volume30d',
    title: 'Rolling 30-day USD volume. Shows — for pools created before the indexed swap window until 30 full days of swap history are indexed.',
  },
  { label: '1D Vol/TVL', sort: 'volumeToTvl', defaultDirection: 'desc', column: 'volumeToTvl' },
  { label: 'Age', sort: 'age', defaultDirection: 'asc', column: 'age' },
];

function poolSortValue(pool: PoolSummary, sort: PoolSort): number | null {
  if (sort === 'age') return pool.createdTimestamp === null ? null : -pool.createdTimestamp;
  if (sort === 'volumeToTvl') return volumeToTvl(pool);
  const value = pool[sort];
  if (value === null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

// currencyXSymbol/currencyXLogoUri come from the backend's token-metadata resolver (RPC name/
// symbol + Robinhood asset-directory logo for non-Pons tokens); when one side is the launch token
// whose page this list is embedded in, prefer the caller's own already-known metadata over a fresh
// resolver round trip for the exact same address.
function poolLogoToken(pool: PoolSummary, address: string, apiSymbol: string | null, apiLogoUri: string | null,
  displayedToken?: PoolListDisplayedToken): PoolLogoToken {
  if (displayedToken && side(address) === side(displayedToken.address)) {
    return { symbol: displayedToken.symbol, logoUri: displayedToken.logoUri };
  }
  return { symbol: apiSymbol ?? short(address), logoUri: apiLogoUri };
}
function pairLabel(pool: PoolSummary, displayedToken?: PoolListDisplayedToken): string {
  const label = (address: string, symbol: string | null) =>
    displayedToken && side(address) === side(displayedToken.address) ? displayedToken.symbol : (symbol ?? short(address));
  return `${label(pool.currency0, pool.currency0Symbol)} / ${label(pool.currency1, pool.currency1Symbol)}`;
}
// Mirrors LaunchRowsSkeleton in launches/launch-list.tsx: pulsing placeholder rows matching mobile card and desktop table chrome.
const POOL_SKELETON_NUMERIC_CELLS = 5;

function PoolRowsSkeleton({ count }: { count: number }) {
  return Array.from({ length: count }, (_, index) => (
    <div key={index} role="row" aria-hidden="true" data-testid="pool-skeleton-row" className="grid grid-cols-3 gap-x-3 gap-y-2.5 rounded-xl border border-border bg-card p-3.5 md:table-row md:h-[60px] md:rounded-none md:border-0 md:bg-transparent md:p-0">
      <div role="cell" className="hidden md:table-cell md:px-4 md:py-0 md:align-middle"><span className="block h-4 w-4 animate-pulse rounded bg-muted" /></div>
      <div role="cell" className="col-span-3 md:col-span-1 md:table-cell md:px-4 md:py-0 md:align-middle">
        <span className="flex items-center gap-3">
          <span className="h-9 w-9 shrink-0 animate-pulse rounded-full bg-muted" />
          <span className="flex flex-col gap-1.5">
            <span className="block h-4 w-36 max-w-full animate-pulse rounded bg-muted" />
            <span className="block h-3 w-20 max-w-full animate-pulse rounded bg-muted" />
          </span>
        </span>
      </div>
      {Array.from({ length: POOL_SKELETON_NUMERIC_CELLS }, (_, cell) => (
        <div key={cell} role="cell" className="md:table-cell md:px-4 md:py-0 md:text-right md:align-middle">
          <span className={`block h-4 max-w-full animate-pulse rounded bg-muted md:ml-auto ${['w-14', 'w-14', 'w-14', 'w-10', 'w-8'][cell]}`} />
        </div>
      ))}
    </div>
  ));
}

function poolKey(pool: PoolSummary): string {
  return `${pool.chainId}:${pool.protocol}:${pool.poolId}`;
}

function SortArrowIcon({ direction }: { direction: 'asc' | 'desc' }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 12 12" width="12" height="12" fill="none" className="shrink-0">
      {direction === 'asc'
        ? <path d="M6 2.5v7M3 5.5L6 2.5l3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        : <path d="M6 9.5v-7M3 6.5L6 9.5l3-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  );
}

const POOL_TABS = [
  { value: 'all', label: 'All' },
  { value: 'recent', label: 'Recently created' },
] as const;

const MAX_NEW_BADGE_IDS = 99;

export function PoolList({ page, error = false, tokenAddress, chainId, displayedToken, primaryVenue, tab }: {
  page: PoolPage | null; error?: boolean; tokenAddress?: string; chainId?: number;
  displayedToken?: PoolListDisplayedToken;
  primaryVenue?: PrimaryLaunchVenue | null;
  tab?: 'all' | 'recent';
}) {
  const [items, setItems] = useState<readonly PoolSummary[]>(page?.items ?? []);
  const [listVersion, setListVersion] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(page?.nextCursor ?? null);
  const [activeTab, setActiveTab] = useState<'all' | 'recent'>(tab === 'recent' ? 'recent' : 'all');
  const activeTabRef = useRef<'all' | 'recent'>(activeTab);
  useEffect(() => { activeTabRef.current = activeTab; }, [activeTab]);
  const [filtering, setFiltering] = useState(false);
  const [newPoolIds, setNewPoolIds] = useState<readonly string[]>([]);
  const [sortBy, setSortBy] = useState<PoolSort | null>(tab === 'recent' ? 'age' : null);
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>(tab === 'recent' ? 'asc' : 'desc');
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState(false);
  // Show every pool by default; the reader can hide the high-fee ones (kept in this browser).
  const [hideHighFee, setHideHighFee] = useState(false);
  const hideHighFeeRef = useRef(false);
  useEffect(() => { hideHighFeeRef.current = hideHighFee; }, [hideHighFee]);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const loadingRef = useRef(false);
  const tabRevisionRef = useRef(0);
  // The order is decided when the user sorts, a page is added, a tab/filter resets `listVersion`, or the
  // list changes size - never by a live refresh, which only updates the numbers of the rows already placed.
  const itemsRef = useRef(items);
  useEffect(() => { itemsRef.current = items; });
  const order = useMemo(() => {
    const keys = items.map(poolKey);
    if (sortBy === null) return keys;
    const byKey = new Map(items.map((pool) => [poolKey(pool), pool]));
    return [...items].sort((a, b) => {
      const left = poolSortValue(a, sortBy);
      const right = poolSortValue(b, sortBy);
      if (left === null && right === null) return 0;
      if (left === null) return 1;
      if (right === null) return -1;
      const comparison = left - right;
      return sortDirection === 'asc' ? comparison : -comparison;
    }).map((pool) => poolKey(byKey.get(poolKey(pool))!));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.length, listVersion, sortBy, sortDirection]);
  const sortedItems = useMemo(() => {
    const byKey = new Map(items.map((pool) => [poolKey(pool), pool]));
    const placed = order.flatMap((key) => byKey.get(key) ?? []);
    const placedKeys = new Set(order);
    return [...placed, ...items.filter((pool) => !placedKeys.has(poolKey(pool)))];
  }, [items, order]);
  // The launch's official Pons pool is pinned to the top of the list (not shown as a separate card).
  const rowKey = poolKey;
  const officialKey = primaryVenue?.kind === 'pool' && primaryVenue.pool ? rowKey(primaryVenue.pool) : null;
  const isOfficial = (pool: PoolSummary) => pool.ponsDesignated || rowKey(pool) === officialKey;
  const displayedRows = useMemo(() => {
    const official = sortedItems.filter(isOfficial);
    const rest = sortedItems.filter((pool) => !isOfficial(pool));
    const pinned = primaryVenue?.kind === 'pool' && primaryVenue.pool && !official.some((pool) => rowKey(pool) === officialKey)
      ? [primaryVenue.pool] : [];
    return [...pinned, ...official, ...rest];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sortedItems, primaryVenue]);
  const curveRow = primaryVenue?.kind === 'curve' ? primaryVenue : null;
  // The official Pons pool is never hidden, whatever its fee tier says.
  const shownRows = hideHighFee ? displayedRows.filter((pool) => isOfficial(pool) || !isHighFeePool(pool.fee)) : displayedRows;
  const highFeeCount = displayedRows.filter((pool) => !isOfficial(pool) && isHighFeePool(pool.fee)).length;

  // Merge the server-provided first page when it changes, keeping pages the user already loaded
  // (React's "adjust state during render" pattern).
  const [syncedPage, setSyncedPage] = useState(page);
  if (syncedPage !== page) {
    setSyncedPage(page);
    const merged = mergeRefreshedPage(page?.items ?? [], page?.nextCursor ?? null, items, nextCursor,
      (pool) => `${pool.chainId}:${pool.protocol}:${pool.poolId}`);
    setItems(merged.items);
    setNextCursor(merged.nextCursor);
    setLoadError(false);
  }

  const switchTab = useCallback(async (nextTab: 'all' | 'recent', updateUrl = true) => {
    if (tokenAddress) return;
    const revision = ++tabRevisionRef.current;
    setActiveTab(nextTab);
    activeTabRef.current = nextTab;
    setNewPoolIds([]);
    setSortBy(nextTab === 'recent' ? 'age' : null);
    setSortDirection(nextTab === 'recent' ? 'asc' : 'desc');
    setFiltering(true);
    setLoadError(false);
    if (updateUrl && typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (nextTab === 'recent') url.searchParams.set('tab', 'recent');
      else url.searchParams.delete('tab');
      url.searchParams.delete('cursor');
      window.history.pushState(null, '', `${url.pathname}${url.search}`);
    }
    try {
      const first = await getPools({ chainId, sort: nextTab === 'recent' ? 'recent' : undefined, hideHighFee: hideHighFeeRef.current || undefined });
      if (revision !== tabRevisionRef.current) return;
      setItems(first.items);
      setListVersion((v) => v + 1);
      setNextCursor(first.nextCursor);
    } catch {
      if (revision === tabRevisionRef.current) setLoadError(true);
    } finally {
      if (revision === tabRevisionRef.current) setFiltering(false);
    }
  }, [chainId, tokenAddress]);

  useEffect(() => {
    if (tokenAddress) return;
    const onPopState = () => {
      const nextTab = new URLSearchParams(window.location.search).get('tab') === 'recent' ? 'recent' : 'all';
      if (nextTab !== activeTabRef.current) void switchTab(nextTab, false);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [switchTab, tokenAddress]);

  // Track brand-new pools announced on this chain while viewing the All tab so the user can jump to them in one click.
  useEffect(() => {
    if (tokenAddress) return;
    const onPoolEvent = (event: Event) => {
      if (activeTabRef.current !== 'all') return;
      const payload = (event as CustomEvent<{ chainId: number; poolId?: string }>).detail;
      if (!payload?.poolId || (chainId !== undefined && payload.chainId !== chainId)) return;
      const pid = payload.poolId.toLowerCase();
      if (itemsRef.current.some((pool) => pool.chainId === payload.chainId && pool.poolId.toLowerCase() === pid)) return;
      setNewPoolIds((prev) => (prev.length >= MAX_NEW_BADGE_IDS || prev.includes(pid) ? prev : [...prev, pid]));
    };
    window.addEventListener(POOL_CHANGED_EVENT, onPoolEvent);
    return () => window.removeEventListener(POOL_CHANGED_EVENT, onPoolEvent);
  }, [chainId, tokenAddress]);

  // A swap or newly created pool refreshes the rows live: on Recently created, any pool event on the chain
  // prepends newly created pools immediately at the top; on All, listed pools refresh in place without reshuffling.
  useLiveFirstPage(
    (payload) => payload.poolId !== undefined && (
      (!tokenAddress && activeTabRef.current === 'recent' && (chainId === undefined || payload.chainId === chainId))
      || itemsRef.current.some((pool) => pool.chainId === payload.chainId && pool.poolId.toLowerCase() === payload.poolId)
      || (tokenAddress !== undefined && chainId === payload.chainId && payload.poolTokens?.includes(tokenAddress.toLowerCase()) === true)),
    async (isStale) => {
      if (tokenAddress && chainId === undefined) return;
      const revision = tabRevisionRef.current;
      const isRecent = !tokenAddress && activeTabRef.current === 'recent';
      const fresh = tokenAddress
        ? await getLaunchPools(chainId!, tokenAddress, { excludeOfficial: true, hideHighFee: hideHighFeeRef.current || undefined })
        : await getPools({ chainId, sort: isRecent ? 'recent' : undefined, hideHighFee: hideHighFeeRef.current || undefined });
      if (isStale() || revision !== tabRevisionRef.current) return;
      setItems((shown) => refreshRowsInPlace(fresh.items, shown, rowKey, isRecent, tokenAddress !== undefined));
    },
    [chainId, tokenAddress, activeTab],
    POOL_CHANGED_EVENT,
  );

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingRef.current || (tokenAddress && chainId === undefined)) return;
    const revision = tabRevisionRef.current;
    loadingRef.current = true;
    setLoadingMore(true);
    setLoadError(false);
    try {
      const nextPage = tokenAddress
        ? await getLaunchPools(chainId!, tokenAddress, { cursor: nextCursor, excludeOfficial: true, hideHighFee: hideHighFee || undefined })
        : await getPools({ cursor: nextCursor, chainId, sort: activeTab === 'recent' ? 'recent' : undefined, hideHighFee: hideHighFee || undefined });
      if (revision !== tabRevisionRef.current) return;
      setItems((current) => {
        const seen = new Set(current.map(poolKey));
        const appended = nextPage.items.filter((pool) => !seen.has(poolKey(pool)));
        return appended.length === 0 ? current : [...current, ...appended];
      });
      setNextCursor(nextPage.nextCursor);
    } catch {
      if (revision === tabRevisionRef.current) setLoadError(true);
    } finally {
      loadingRef.current = false;
      if (revision === tabRevisionRef.current) setLoadingMore(false);
    }
  }, [activeTab, chainId, hideHighFee, nextCursor, tokenAddress]);

  // The switch: remember it, and read the first page again with or without the high-fee pools so the pages that follow are not mostly hidden rows.
  const applyHideHighFee = useCallback(async (hide: boolean) => {
    const revision = ++tabRevisionRef.current;
    setHideHighFee(hide);
    hideHighFeeRef.current = hide;
    try { window.localStorage.setItem(HIDE_HIGH_FEE_KEY, hide ? 'true' : 'false'); } catch { /* not persisted */ }
    if (tokenAddress && chainId === undefined) return;
    try {
      const first = tokenAddress
        ? await getLaunchPools(chainId!, tokenAddress, { excludeOfficial: true, hideHighFee: hide })
        : await getPools({ chainId, sort: activeTabRef.current === 'recent' ? 'recent' : undefined, hideHighFee: hide });
      if (revision !== tabRevisionRef.current || hideHighFeeRef.current !== hide) return;
      setItems(first.items);
      setListVersion((v) => v + 1);
      setNextCursor(first.nextCursor);
      setLoadError(false);
    } catch {
      if (revision === tabRevisionRef.current) setLoadError(true);
    }
  }, [chainId, tokenAddress]);
  useEffect(() => {
    // After the first render, never inside the effect body: the remembered choice is applied as an ordinary update.
    try { if (window.localStorage.getItem(HIDE_HIGH_FEE_KEY) === 'true') void Promise.resolve().then(() => applyHideHighFee(true)); } catch { /* not readable */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read once on mount
  }, []);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !nextCursor || loadError || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void loadMore();
    }, { rootMargin: '400px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [loadError, loadMore, nextCursor]);

  const hideHighFeeControl = page && (highFeeCount > 0 || hideHighFee) ? (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <button type="button" role="switch" aria-checked={hideHighFee} aria-label="Hide high-fee pools" onClick={() => void applyHideHighFee(!hideHighFee)}
        className={cn('relative h-5 w-9 cursor-pointer rounded-full border border-border transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring', hideHighFee ? 'bg-brand' : 'bg-muted')}>
        <span aria-hidden="true" className={cn('absolute top-0.5 h-3.5 w-3.5 rounded-full bg-foreground transition-all', hideHighFee ? 'left-[1.15rem]' : 'left-0.5')} />
      </button>
      <span>Hide high-fee pools</span>
    </div>
  ) : null;

  return <section aria-label={tokenAddress ? 'Other pools for this token' : 'Pools'} className="space-y-4">
    {(error || !page) && <p role="alert">Could not load pools.</p>}
    {!tokenAddress && page && <PageHeading title="Pools">{hideHighFeeControl}</PageHeading>}
    {!tokenAddress && page && (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <nav aria-label="Filter pools by tab" className="flex flex-wrap gap-2">
          {POOL_TABS.map(({ value, label }) => (
            <a
              key={value}
              href={value === 'recent' ? '/pools?tab=recent' : '/pools'}
              onClick={(event) => { event.preventDefault(); void switchTab(value); }}
              aria-current={activeTab === value ? 'page' : undefined}
              className={cn(
                'whitespace-nowrap rounded-md px-3 py-1 text-sm transition-[color,background-color,transform] duration-150 motion-safe:active:scale-[0.985]',
                activeTab === value
                  ? 'bg-foreground/10 text-foreground hover:bg-foreground/15 dark:bg-white/10 dark:text-white dark:hover:bg-white/15'
                  : 'text-muted-foreground hover:bg-foreground/5 hover:text-foreground',
              )}
            >
              {label}
            </a>
          ))}
        </nav>
        {activeTab === 'all' && newPoolIds.length > 0 && (
          <button
            type="button"
            onClick={() => void switchTab('recent')}
            className="inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-foreground tabular-nums transition-colors hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
          >
            {newPoolIds.length >= MAX_NEW_BADGE_IDS ? `${MAX_NEW_BADGE_IDS}+` : newPoolIds.length} new {newPoolIds.length === 1 ? 'pool' : 'pools'} · View latest
          </button>
        )}
      </div>
    )}
    {tokenAddress && hideHighFeeControl && <div className="flex justify-end">{hideHighFeeControl}</div>}
    {items.length === 0 && !primaryVenue && page && !filtering && <p>No other verified indexed pools found.</p>}
    {page ? <div role="table" aria-label={tokenAddress ? 'Pools for this token' : 'Pools'} aria-busy={filtering || loadingMore} className="w-full overflow-hidden rounded-lg md:table md:table-fixed md:border-separate md:border-spacing-0">
      <div role="rowgroup" className="hidden md:table-header-group">
        <div role="row" className="md:table-row md:h-10 md:[&>div]:bg-muted [&>div:first-child]:rounded-l-lg [&>div:last-child]:rounded-r-lg">
          <div role="columnheader" style={{ width: poolColumnWidth('index') }} className={cn('text-muted-foreground md:table-cell md:h-10 md:px-4 md:align-middle md:text-sm')}>#</div>
          <div role="columnheader" style={{ width: poolColumnWidth('pool') }} className="text-muted-foreground md:table-cell md:h-10 md:px-4 md:align-middle md:text-sm  ">Pool</div>
          {POOL_SORT_COLUMNS.map(({ label, sort, defaultDirection, column, title }) => {
            const active = sortBy === sort;
            return <div key={sort} role="columnheader" style={{ width: poolColumnWidth(column) }} aria-sort={active ? sortDirection === 'asc' ? 'ascending' : 'descending' : undefined}
              className={cn('text-muted-foreground md:table-cell md:h-10 md:px-4 md:align-middle md:text-sm  md:text-right', active && 'text-foreground dark:text-white')}>
              <button type="button" title={title} className={cn('flex items-center gap-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring', active ? 'text-inherit' : 'text-inherit hover:text-foreground', 'md:ml-auto')}
                onClick={() => {
                  const direction = active ? sortDirection === 'asc' ? 'desc' : 'asc' : defaultDirection;
                  setSortBy(sort);
                  setSortDirection(direction);
                }}>
                {active && <SortArrowIcon direction={sortDirection} />} {label}
              </button>
            </div>;
          })}
        </div>
      </div>
      <div role="rowgroup" className="flex flex-col gap-2.5 md:table-row-group md:gap-0">
        {curveRow && <div role="row" className="group relative grid cursor-pointer grid-cols-3 gap-x-3 gap-y-2 rounded-xl border border-border bg-card p-3.5 transition-colors duration-100 md:table-row md:h-[60px] md:rounded-none md:border-0 md:bg-transparent md:p-0 md:hover:bg-muted/60">
          <div role="cell" className="pointer-events-none absolute inset-0 text-foreground md:static md:table-cell md:px-4 md:py-0 md:align-middle">
            <Link href={`/launches/${curveRow.chainId}/${curveRow.token.address}/curve`} prefetch={false} aria-label={`View bonding curve ${curveRow.token.symbol} / ${curveRow.quoteSymbol}`} className="pointer-events-auto absolute inset-0 z-0 rounded-xl focus-visible:z-30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset md:rounded-sm" />
            <span className="hidden tabular-nums md:inline">1</span>
          </div>
          <div role="cell" className="pointer-events-none relative z-10 col-span-3 min-w-0 md:table-cell md:px-4 md:py-0 md:align-middle">
            <span className="flex items-center gap-3">
              <PoolLogo size="small" token0={{ symbol: curveRow.token.symbol, logoUri: curveRow.token.logoUri }} token1={{ symbol: curveRow.quoteSymbol, logoUri: null }} chainId={curveRow.chainId} />
              <span className="min-w-0"><span className="block truncate text-base">{curveRow.token.symbol} / {curveRow.quoteSymbol}</span><span className="block truncate text-xs text-muted-foreground md:text-sm">Bonding curve · {launchpadOfficialPoolLabel(curveRow.platform)}</span></span>
            </span>
          </div>
          {([['TVL', '—'], ['24H Volume', formatPoolUsd(curveRow.volume24hUsd ?? null)], ['30D Volume', '—'], ['1D Vol/TVL', '—'], ['Age', poolAge(curveRow.launchTimestamp ?? null)]] as const).map(([label, value]) => <div key={label} role="cell" className="pointer-events-none relative z-10 flex flex-col gap-0.5 md:table-cell md:px-4 md:py-0 md:text-right md:align-middle"><span className="text-[11px] leading-tight text-muted-foreground md:hidden">{label}</span><span className="text-sm tabular-nums md:text-base">{value}</span></div>)}
        </div>}
        {filtering ? <PoolRowsSkeleton count={8} /> : shownRows.map((pool, index) => <div key={`${pool.chainId}:${pool.protocol}:${pool.poolId}`} role="row" className={cn('group relative grid cursor-pointer grid-cols-3 gap-x-3 gap-y-2 rounded-xl border border-border bg-card p-3.5 transition-colors duration-100 md:table-row md:h-[60px] md:rounded-none md:border-0 md:bg-transparent md:p-0 md:hover:bg-muted/60', index >= 12 && 'deferred-card-row')}>
          <div role="cell" className={cn('pointer-events-none absolute inset-0 text-foreground md:static md:table-cell md:px-4 md:py-0 md:align-middle')}>
            <Link href={poolHref(pool, tokenAddress ?? pool.displayedToken)} prefetch={false} aria-label={`View pool ${pairLabel(pool, displayedToken)}`} className="pointer-events-auto absolute inset-0 z-0 rounded-xl focus-visible:z-30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset md:rounded-sm" />
            <span className="hidden tabular-nums md:inline">{index + 1 + (curveRow ? 1 : 0)}</span>
          </div>
          <div role="cell" className="pointer-events-none relative z-10 col-span-3 min-w-0 md:table-cell md:px-4 md:py-0 md:align-middle">
            <span className="flex items-center gap-3">
              <PoolLogo size="small" token0={poolLogoToken(pool, pool.currency0, pool.currency0Symbol, pool.currency0LogoUri, displayedToken)} token1={poolLogoToken(pool, pool.currency1, pool.currency1Symbol, pool.currency1LogoUri, displayedToken)} chainId={pool.chainId} />
              <span className="min-w-0"><span className="block truncate text-base">{pairLabel(pool, displayedToken)}</span><span className="block truncate text-xs text-muted-foreground md:text-sm">{pool.protocol.replace('uniswap_', '')} · {formatPoolFee(pool.fee, pool.hooks)}{isHighFeePool(pool.fee) && <span className="text-destructive"> · High fee</span>}{isOfficial(pool) && ` · ${launchpadOfficialPoolLabel(primaryVenue?.platform)}`}</span></span>
            </span>
          </div>
          {([
            ['TVL', formatPoolUsd(pool.tvlUsd), pool.tvlUsd], ['24H Volume', formatPoolUsd(pool.volume24hUsd), pool.volume24hUsd],
            ['30D Volume', formatPoolUsd(pool.volume30dUsd), pool.volume30dUsd], ['1D Vol/TVL', formatVolumeToTvl(volumeToTvl(pool)), volumeToTvl(pool)], ['Age', poolAge(pool.createdTimestamp), null],
          ] as const).map(([label, value, raw]) => <div key={label} role="cell" className="pointer-events-none relative z-10 flex flex-col gap-0.5 md:table-cell md:px-4 md:py-0 md:text-right md:align-middle">
            <span className="text-[11px] leading-tight text-muted-foreground md:hidden">{label}</span><span className="text-sm tabular-nums md:text-base"><RollingText text={value} value={raw} flash={label !== 'Age'} /></span>
          </div>)}
        </div>)}
        {loadingMore && <PoolRowsSkeleton count={6} />}
      </div>
    </div> : null}
    {nextCursor && <div ref={sentinelRef} aria-hidden="true" className="h-px" />}
    {loadingMore && <p role="status" className="sr-only">Loading more pools…</p>}
    {loadError && <div className="text-center text-sm"><span role="alert">Could not load more pools. </span><button type="button" onClick={() => void loadMore()}>Retry</button></div>}
  </section>;
}
