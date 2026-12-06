'use client';

import Link from 'next/link';
import { launchColumnWidth } from './launch-columns';
import { ChainFilter, ChevronIcon, SelectedCheck, SelectionIcons, toggleValue } from '@/components/chain-filter';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { chainIcon, chainName, ROADMAP_CHAIN_IDS } from '@/api/chains';
import { formatUsdCompact, tvlTooltip } from '@/api/format';
import { getLaunches, launchHref, type LaunchPage, type LaunchQuery, type LaunchSummary, type Source } from '@/api/client';
import { PercentChange, RollingText } from '@/components/percent-change';
import { LAUNCH_CHANGED_EVENT } from '@/hooks/live-events';
import { useLiveFirstPage } from '@/hooks/use-live-first-page';
import { refreshRowsInPlace } from '@/lib/merge-refreshed-page';
import { cn } from '@/lib/utils';
import { launchpadName, launchpadIconSrc, ROADMAP_PLATFORMS } from '@/api/launchpads';
import { LaunchpadIcon } from './launchpad-icon';
import { TokenCell } from './token-cell';

export interface LaunchListProps {
  page: LaunchPage | null;
  sources: readonly Source[];
  error: boolean;
  rankingUnavailable?: boolean;
  chainId?: number | readonly number[];
  search?: string;
  status?: string;
  platform?: string | readonly string[];
  tab?: string;
  sort?: LaunchQuery['sort'];
  direction?: LaunchQuery['direction'];
  /** The route's loading state: the real toolbar and header with placeholder rows instead of data. */
  loading?: boolean;
}

const TABS = [
  { value: 'all', label: 'All' },
  { value: 'recent', label: 'Recently launched' },
] as const;

interface CurrentFilters {
  chainId?: number | readonly number[];
  search?: string;
  status?: string;
  platform?: string | readonly string[];
  tab?: string;
  sort?: LaunchQuery['sort'];
  direction?: LaunchQuery['direction'];
}

const SORT_COLUMNS = [
  { label: 'FDV', sort: 'fdvUsd' },
  { label: '24H Volume', sort: 'volume24hUsd' },
  { label: 'Liquidity', sort: 'tvlUsd' },
  { label: '1H', sort: 'change1h' },
  { label: '1D', sort: 'change1d' },
  { label: 'Age', sort: 'recent' },
] as const;

function defaultSort(tab: string | undefined): NonNullable<LaunchQuery['sort']> {
  return tab === 'recent' ? 'recent' : 'volume24hUsd';
}

function defaultDirection(sort: LaunchQuery['sort']): NonNullable<LaunchQuery['direction']> {
  return sort === 'recent' ? 'asc' : 'desc';
}

function queryDirection(sort: LaunchQuery['sort'], direction: LaunchQuery['direction']): LaunchQuery['direction'] {
  return direction === defaultDirection(sort) && (sort === 'recent' || sort === 'volume24hUsd') ? undefined : direction;
}

function filterHref(current: CurrentFilters, overrides: CurrentFilters): string {
  const merged = { ...current, ...overrides };
  const params = new URLSearchParams();
  if (merged.chainId !== undefined && (!Array.isArray(merged.chainId) || merged.chainId.length)) params.set('chainId', String(merged.chainId));
  if (merged.search) params.set('search', merged.search);
  if (merged.status) params.set('status', merged.status);
  if (merged.platform && (!Array.isArray(merged.platform) || merged.platform.length)) params.set('platform', String(merged.platform));
  if (merged.tab && merged.tab !== 'all') params.set('tab', merged.tab);
  const sort = merged.sort ?? defaultSort(merged.tab);
  if (sort !== defaultSort(merged.tab)) params.set('sort', sort);
  if (merged.direction && merged.direction !== defaultDirection(sort)) params.set('direction', merged.direction);
  return `/launches?${params.toString()}`;
}

function selectedValues<T>(value: T | readonly T[] | undefined): readonly T[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value as T];
}


function filtersFromUrl(): CurrentFilters {
  const params = new URLSearchParams(window.location.search);
  const values = (key: string) => params.getAll(key).flatMap((value) => value.split(',')).map((value) => value.trim()).filter(Boolean);
  const chainIds = [...new Set(values('chainId').map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  return {
    chainId: chainIds,
    platform: [...new Set(values('platform'))],
    search: params.get('search')?.trim() || undefined,
    status: params.get('status') || undefined,
    tab: params.get('tab') === 'recent' ? 'recent' : 'all',
    sort: SORT_COLUMNS.find((column) => column.sort === params.get('sort'))?.sort,
    direction: params.get('direction') === 'asc' || params.get('direction') === 'desc' ? params.get('direction') as 'asc' | 'desc' : undefined,
  };
}

// No date library dependency for a single relative-age cell — see plan Task 7 Step 7.
function formatAge(launchTimestamp: string | null): string {
  if (launchTimestamp === null) return '—';
  const diffSeconds = Math.floor(Date.now() / 1000) - Number(launchTimestamp);
  if (diffSeconds < 60) return `${Math.max(diffSeconds, 0)}s`;
  const minutes = Math.floor(diffSeconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(diffSeconds / 3600);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(diffSeconds / 86_400);
  return `${days}d`;
}




function SortArrowIcon({ direction }: { direction: 'asc' | 'desc' }) {
  return (
    <svg aria-hidden="true" data-testid="sort-arrow" data-direction={direction} viewBox="0 0 12 12" width="12" height="12" fill="none" className="shrink-0">
      {direction === 'asc'
        ? <path d="M6 2.5v7M3 5.5L6 2.5l3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        : <path d="M6 9.5v-7M3 6.5L6 9.5l3-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  );
}

const MAX_NEW_LAUNCH_BADGE = 99;

function GridIcon() {
  return (
    <svg aria-hidden viewBox="0 0 16 16" width="14" height="14" fill="currentColor" className="shrink-0">
      <rect x="1" y="1" width="6" height="6" rx="1" /><rect x="9" y="1" width="6" height="6" rx="1" />
      <rect x="1" y="9" width="6" height="6" rx="1" /><rect x="9" y="9" width="6" height="6" rx="1" />
    </svg>
  );
}


function LaunchpadFilterIcon({ platform }: { platform: string }) {
  return launchpadIconSrc(platform) ? <LaunchpadIcon platform={platform} decorative /> : (
    <span aria-hidden="true" className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] uppercase">{launchpadName(platform).slice(0, 2)}</span>
  );
}


function LaunchpadFilter({ platforms, selected, onChange, open, onToggle }: { platforms: readonly string[]; selected: readonly string[]; onChange: (values: string[]) => void; open: boolean; onToggle: () => void }) {
  return (
    <nav aria-label="Filter by launchpad">
      <details name="launch-filters" open={open} className="group relative">
        <summary onClick={(event) => { event.preventDefault(); onToggle(); }} aria-label={selected.length ? `Selected launchpads: ${selected.map(launchpadName).join(', ')}` : 'All launchpads'} className="flex cursor-pointer list-none items-center gap-2 rounded-full border border-input bg-transparent px-4 py-2 text-sm capitalize [&::-webkit-details-marker]:hidden">
          {selected.length > 0 && <SelectionIcons values={selected} icon={(value) => <LaunchpadFilterIcon platform={String(value)} />} />}
          {selected.length === 0 ? 'All launchpads' : selected.length === 1 ? launchpadName(selected[0]) : null}
          <ChevronIcon />
        </summary>
        <div data-filter-menu className="absolute right-0 z-10 mt-2 max-h-[60vh] w-56 overflow-y-auto rounded-lg border border-border bg-card p-1 shadow-md">
          <button type="button" onClick={() => onChange([])} aria-pressed={!selected.length} className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-muted">
            <span className="flex items-center gap-2"><span className="flex h-5 w-5 shrink-0 items-center justify-center"><GridIcon /></span> All launchpads</span>
            {!selected.length && <SelectedCheck />}
          </button>
          {platforms.map((value) => (
            <button key={value} type="button" onClick={() => onChange(toggleValue(selected, value))} aria-pressed={selected.includes(value)} className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-2 text-left text-sm capitalize hover:bg-muted">
              <span className="flex items-center gap-2"><LaunchpadFilterIcon platform={value} /> {launchpadName(value)}</span>
              {selected.includes(value) && <SelectedCheck />}
            </button>
          ))}
        </div>
      </details>
    </nav>
  );
}


function LaunchRowsSkeleton({ count }: { count: number }) {
  // Bars are sized like the real values (name over symbol, short right-aligned numbers).
  return Array.from({ length: count }, (_, index) => (
    <div key={index} role="row" aria-hidden="true" data-testid="launch-skeleton-row"
      className="min-h-[266px] rounded-lg border border-border bg-card p-3 md:table-row md:h-[76px] md:min-h-0 md:rounded-none md:border-0 md:border-b md:bg-transparent md:p-0">
      <div role="cell" className="md:table-cell md:p-4"><span className="block h-4 w-4 animate-pulse rounded bg-muted" /></div>
      <div role="cell" className="md:table-cell md:p-4">
        <span className="flex items-center gap-2">
          <span className="h-8 w-8 shrink-0 animate-pulse rounded-full bg-muted" />
          <span className="flex flex-col gap-1.5">
            <span className="block h-4 w-28 max-w-full animate-pulse rounded bg-muted" />
            <span className="block h-3 w-16 max-w-full animate-pulse rounded bg-muted" />
          </span>
        </span>
      </div>
      <div role="cell" className="md:table-cell md:p-4">
        <span className="flex items-center gap-2">
          <span className="h-5 w-5 shrink-0 animate-pulse rounded-full bg-muted" />
          <span className="block h-4 w-14 max-w-full animate-pulse rounded bg-muted" />
        </span>
      </div>
      {['w-14', 'w-14', 'w-14', 'w-10', 'w-10', 'w-8'].map((width, cell) => (
        <div key={cell} role="cell" className="md:table-cell md:p-4 md:text-right">
          <span className={`ml-auto block h-4 max-w-full animate-pulse rounded bg-muted ${width}`} />
        </div>
      ))}
    </div>
  ));
}

// "3 min", "2 h": a coarse age is enough for a notice that the ranking is behind.
function formatRankingAge(seconds: number): string {
  if (seconds < 3_600) return `${Math.max(1, Math.round(seconds / 60))} min`;
  return `${Math.round(seconds / 3_600)} h`;
}

function launchKey(launch: LaunchSummary): string {
  return `${launch.chainId}-${launch.tokenAddress}`;
}

// A transiently unpriced refresh must not replace a previously shown USD volume with its quote-unit fallback.
function retainKnownUsdVolume(fresh: readonly LaunchSummary[], previous: readonly LaunchSummary[]): readonly LaunchSummary[] {
  const previousByKey = new Map(previous.map((item) => [launchKey(item), item]));
  return fresh.map((item) => {
    const known = previousByKey.get(launchKey(item));
    if (item.officialVolume24hUsd !== null || known?.officialVolume24hUsd == null) return item;
    return {
      ...item,
      officialVolume24hUsd: known.officialVolume24hUsd,
      officialVolume24hUsdApprox: known.officialVolume24hUsdApprox,
      officialVolume24hUsdAsOf: known.officialVolume24hUsdAsOf,
    };
  });
}

export function LaunchList({ page, sources, error, rankingUnavailable = false, chainId, search, status, platform, tab, sort: initialSort, direction: initialDirection, loading = false }: LaunchListProps) {
  const [items, setItems] = useState<readonly LaunchSummary[]>(page?.items ?? []);
  const [nextCursor, setNextCursor] = useState<string | null>(page?.nextCursor ?? null);
  // Seconds the volume ranking is behind, while the server is serving scores older than its worker's heartbeat allows.
  const [rankingAge, setRankingAge] = useState<number | undefined>(page?.rankingAgeSeconds);
  const [selectedChains, setSelectedChains] = useState<readonly number[]>(selectedValues(chainId));
  const [selectedPlatforms, setSelectedPlatforms] = useState<readonly string[]>(selectedValues(platform));
  const [activeTab, setActiveTab] = useState(tab === 'recent' ? 'recent' : 'all');
  const [sortBy, setSortBy] = useState<NonNullable<LaunchQuery['sort']>>(initialSort ?? defaultSort(tab));
  const [sortDirection, setSortDirection] = useState<NonNullable<LaunchQuery['direction']>>(initialDirection ?? defaultDirection(initialSort ?? defaultSort(tab)));
  const [appliedSearch, setAppliedSearch] = useState(search);
  const [selectedStatus, setSelectedStatus] = useState(status);
  const [filtering, setFiltering] = useState(false);
  const [filterError, setFilterError] = useState(false);
  const [openFilter, setOpenFilter] = useState<'launchpad' | 'chain' | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [newLaunchKeys, setNewLaunchKeys] = useState<readonly string[]>([]);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const loadingRef = useRef(false);
  const filterRevisionRef = useRef(0);
  const current: CurrentFilters = { chainId: selectedChains, search: appliedSearch, status: selectedStatus, platform: selectedPlatforms, tab: activeTab, sort: sortBy, direction: sortDirection };

  const refreshFilters = useCallback(async (next: CurrentFilters, updateUrl = true) => {
    const chains = selectedValues(next.chainId);
    const platforms = selectedValues(next.platform);
    const nextTab = next.tab === 'recent' ? 'recent' : 'all';
    const nextSort = next.sort ?? defaultSort(nextTab);
    const nextDirection = next.direction ?? defaultDirection(nextSort);
    if (updateUrl && chains.join(',') === selectedChains.join(',') && platforms.join(',') === selectedPlatforms.join(',')
      && next.search === appliedSearch && next.status === selectedStatus && nextTab === activeTab && nextSort === sortBy && nextDirection === sortDirection) return;
    const revision = ++filterRevisionRef.current;
    setSelectedChains(chains);
    setSelectedPlatforms(platforms);
    setActiveTab(nextTab);
    setSortBy(nextSort);
    setSortDirection(nextDirection);
    setAppliedSearch(next.search);
    setSelectedStatus(next.status);
    setNextCursor(null);
    setLoadError(false);
    setFilterError(false);
    setFiltering(true);
    if (updateUrl) window.history.pushState(null, '', filterHref({ chainId: chains, platform: platforms, search: next.search, status: next.status, tab: nextTab, sort: nextSort, direction: nextDirection }, {}));
    try {
      const filteredPage = await getLaunches({ chainId: chains.length ? chains : undefined, platform: platforms.length ? platforms : undefined,
        search: next.search, status: next.status, sort: nextSort, ...(queryDirection(nextSort, nextDirection) ? { direction: nextDirection } : {}) });
      if (revision !== filterRevisionRef.current) return;
      setItems(filteredPage.items);
      setNextCursor(filteredPage.nextCursor);
      setRankingAge(filteredPage.rankingAgeSeconds);
    } catch {
      if (revision !== filterRevisionRef.current) return;
      setItems([]);
      setFilterError(true);
    } finally {
      if (revision === filterRevisionRef.current) setFiltering(false);
    }
  }, [selectedChains, selectedPlatforms, appliedSearch, selectedStatus, activeTab, sortBy, sortDirection]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingRef.current) return;
    const revision = filterRevisionRef.current;
    loadingRef.current = true;
    setLoadingMore(true);
    setLoadError(false);
    try {
      const nextPage = await getLaunches({ cursor: nextCursor, chainId: selectedChains.length ? selectedChains : undefined,
        search: appliedSearch, status: selectedStatus, platform: selectedPlatforms.length ? selectedPlatforms : undefined, sort: sortBy,
        ...(queryDirection(sortBy, sortDirection) ? { direction: sortDirection } : {}) });
      if (revision !== filterRevisionRef.current) return;
      setItems((currentItems) => {
        const seen = new Set(currentItems.map(launchKey));
        const appended = nextPage.items.filter((item) => !seen.has(launchKey(item)));
        return appended.length === 0 ? currentItems : [...currentItems, ...appended];
      });
      setNextCursor(nextPage.nextCursor);
    } catch {
      if (revision === filterRevisionRef.current) setLoadError(true);
    } finally {
      loadingRef.current = false;
      if (revision === filterRevisionRef.current) setLoadingMore(false);
    }
  }, [nextCursor, appliedSearch, selectedChains, selectedPlatforms, selectedStatus, sortBy, sortDirection]);

  // A server refresh with the same filters only updates the rows on screen in place (no reshuffling);
  // new filters, or a first render, replace the list.
  const filterSignature = JSON.stringify([chainId, platform, search, status, tab, initialSort, initialDirection]);
  const appliedSignatureRef = useRef<string | null>(null);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRankingAge(page?.rankingAgeSeconds);
    const sameFilters = appliedSignatureRef.current === filterSignature;
    appliedSignatureRef.current = filterSignature;
    if (sameFilters && page) {
      setItems((shown) => refreshRowsInPlace(retainKnownUsdVolume(page.items, shown), shown, launchKey, (initialSort ?? defaultSort(tab)) === 'recent'));
      return;
    }
    setItems(page?.items ?? []);
    setNextCursor(page?.nextCursor ?? null);
    setLoadError(false);
    setSelectedChains(selectedValues(chainId));
    setSelectedPlatforms(selectedValues(platform));
    setActiveTab(tab === 'recent' ? 'recent' : 'all');
    setSortBy(initialSort ?? defaultSort(tab));
    setSortDirection(initialDirection ?? defaultDirection(initialSort ?? defaultSort(tab)));
    setAppliedSearch(search);
    setSelectedStatus(status);
    setFilterError(false);
    setFiltering(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, filterSignature]);

  // A trade announced on a listed chain refreshes the numbers right away, with the filters currently applied.
  const liveRef = useRef({ filtering, sortBy, items, activeTab });
  useEffect(() => { liveRef.current = { filtering, sortBy, items, activeTab }; });
  const filterKey = JSON.stringify([selectedChains, selectedPlatforms, appliedSearch, selectedStatus, sortBy, sortDirection]);
  // Track brand-new launches announced while on the All tab (volume-sorted) so the user can jump to Recently launched in one click without reshuffling rows under their cursor.
  useEffect(() => {
    const onLaunchEvent = (event: Event) => {
      if (liveRef.current.sortBy === 'recent') return;
      const payload = (event as CustomEvent<{ chainId: number; tokenAddress?: string; refreshStats?: boolean }>).detail;
      if (!payload?.tokenAddress) return;
      if (selectedChains.length > 0 && !selectedChains.includes(payload.chainId)) return;
      const addr = payload.tokenAddress.toLowerCase();
      if (liveRef.current.items.some((item) => item.chainId === payload.chainId && item.tokenAddress.toLowerCase() === addr)) return;
      const key = `${payload.chainId}:${addr}`;
      setNewLaunchKeys((prev) => (prev.length >= MAX_NEW_LAUNCH_BADGE || prev.includes(key) ? prev : [...prev, key]));
    };
    window.addEventListener(LAUNCH_CHANGED_EVENT, onLaunchEvent);
    return () => window.removeEventListener(LAUNCH_CHANGED_EVENT, onLaunchEvent);
  }, [selectedChains]);

  const filtersRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (openFilter === null) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!filtersRef.current?.contains(event.target as Node)) setOpenFilter(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenFilter(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [openFilter]);
  useLiveFirstPage(
    // The API announces launch.changed once a launch's stored figures are recomputed after its trade. Only a launch on
    // screen matters, or any launch in the newest-first list (a new one belongs on top).
    (payload) => (selectedChains.length === 0 || selectedChains.includes(payload.chainId))
      && (liveRef.current.sortBy === 'recent' || liveRef.current.items.some((item) => item.chainId === payload.chainId && item.tokenAddress.toLowerCase() === payload.tokenAddress)),
    async (isStale) => {
      if (liveRef.current.filtering) return;
      const fresh = await getLaunches({ chainId: selectedChains.length ? selectedChains : undefined, platform: selectedPlatforms.length ? selectedPlatforms : undefined,
        search: appliedSearch, status: selectedStatus, sort: sortBy, ...(queryDirection(sortBy, sortDirection) ? { direction: sortDirection } : {}) });
      if (isStale() || liveRef.current.filtering) return;
      setItems((shown) => refreshRowsInPlace(retainKnownUsdVolume(fresh.items, shown), shown, launchKey, sortBy === 'recent'));
      setRankingAge(fresh.rankingAgeSeconds);
    },
    [filterKey],
    LAUNCH_CHANGED_EVENT,
  );

  useEffect(() => {
    const onPopState = () => {
      const next = filtersFromUrl();
      void refreshFilters(next, false);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [refreshFilters]);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !nextCursor || loadError || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void loadMore();
    }, { rootMargin: '400px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [loadError, loadMore, nextCursor]);

  if (error || !page) {
    if (rankingUnavailable) {
      return (
        <div role="status">
          <p>Official volume ranking is updating and will be back shortly. Recently listed launches are still available.</p>
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- see the error branch below */}
          <a href="/launches?tab=recent">Browse recent launches</a>{' '}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- the error fallback needs a fresh server request */}
          <a href="/launches">Retry</a>
        </div>
      );
    }
    return (
      <div role="alert">
        <p>Could not load the launch list from the server. Please try again.</p>
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- plain <a> keeps this
            component router-context-free for unit tests (see Task 2 ruling in the plan ledger);
            clicking it still does a real navigation/refetch since fetches use cache: 'no-store'. */}
        <a href="/launches">Retry</a>
      </div>
    );
  }

  const chainIds = [...new Set([...ROADMAP_CHAIN_IDS, ...sources.map((source) => source.chainId), ...selectedChains])];
  const platforms = [...new Set([...ROADMAP_PLATFORMS, ...sources.map((source) => source.platform), ...selectedPlatforms])];
  const freshestAsOf = items.map((item) => item.officialVolume24hUsdAsOf).filter((value): value is string => value !== null).sort().at(-1) ?? null;

  return (
    <div className="flex flex-col gap-4">
      {rankingAge !== undefined && (
        <p role="status" className="text-xs text-muted-foreground">The volume ranking is catching up: last updated {formatRankingAge(rankingAge)} ago.</p>
      )}
      {activeTab === 'all' && freshestAsOf !== null && (
        <p className="text-xs text-muted-foreground">Official 24h volume as of <RollingText text={freshestAsOf.replace('T', ' ').slice(0, 16)} /> UTC</p>
      )}
      <div className="relative z-20 flex min-h-10 flex-wrap items-center justify-between gap-2">
        <nav aria-label="Filter by tab" className="flex flex-wrap items-center gap-2">
          {TABS.map(({ value, label }) => (
            <a
              key={value}
              href={filterHref(current, { tab: value, sort: defaultSort(value), direction: defaultDirection(defaultSort(value)) })}
              onClick={(event) => {
                event.preventDefault();
                setNewLaunchKeys([]);
                void refreshFilters({ ...current, tab: value, sort: defaultSort(value), direction: defaultDirection(defaultSort(value)) });
              }}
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
          {sortBy !== 'recent' && newLaunchKeys.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setNewLaunchKeys([]);
                void refreshFilters({ ...current, tab: 'recent', sort: 'recent', direction: 'asc' });
              }}
              className="inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-foreground tabular-nums transition-colors hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
            >
              {newLaunchKeys.length >= MAX_NEW_LAUNCH_BADGE ? `${MAX_NEW_LAUNCH_BADGE}+` : newLaunchKeys.length} new {newLaunchKeys.length === 1 ? 'update' : 'updates'} · View latest
            </button>
          )}
        </nav>
        <div ref={filtersRef} className="ml-auto flex items-center gap-2">
          <LaunchpadFilter platforms={platforms} selected={selectedPlatforms} onChange={(values) => { void refreshFilters({ ...current, platform: values }); }} open={openFilter === 'launchpad'} onToggle={() => setOpenFilter((currentFilter) => currentFilter === 'launchpad' ? null : 'launchpad')} />
          <ChainFilter chainIds={chainIds} selected={selectedChains} onChange={(values) => { void refreshFilters({ ...current, chainId: values }); }} open={openFilter === 'chain'} onToggle={() => setOpenFilter((currentFilter) => currentFilter === 'chain' ? null : 'chain')} />
        </div>
      </div>

      {filtering && <p role="status" className="sr-only">Updating launches…</p>}
      {filterError && <div role="alert" className="text-sm">Could not update launches. <button type="button" className="underline" onClick={() => { void refreshFilters(current, false); }}>Retry</button></div>}

      <div role="table" aria-label="Launch list" aria-busy={filtering || loadingMore} className="relative z-0 w-full md:table md:table-fixed md:border-separate md:border-spacing-0">
        <div role="rowgroup" className="hidden bg-muted md:table-header-group">
          <div role="row" className="md:table-row md:[&>div:first-child]:rounded-l-lg md:[&>div:last-child]:rounded-r-lg">
            <div role="columnheader" style={{ width: launchColumnWidth(0) }} className="text-muted-foreground md:table-cell md:h-10 md:px-2 md:align-middle md:text-sm md: lg:px-4">#</div>
            <div role="columnheader" style={{ width: launchColumnWidth(1) }} className="text-muted-foreground md:table-cell md:h-10 md:px-2 md:align-middle md:text-sm md: lg:px-4">Token</div>
            <div role="columnheader" style={{ width: launchColumnWidth(2) }} className="text-muted-foreground md:table-cell md:h-10 md:px-2 md:align-middle md:text-sm md: lg:px-4">Launchpad</div>
            {SORT_COLUMNS.map(({ label, sort }, index) => {
              const active = sortBy === sort;
              return (
                <div key={sort} role="columnheader" style={{ width: launchColumnWidth(index + 3) }} aria-sort={active ? sortDirection === 'asc' ? 'ascending' : 'descending' : undefined}
                  className={cn('text-muted-foreground md:table-cell md:h-10 md:px-2 md:text-right md:align-middle md:text-sm md: lg:px-4',
                    active && 'text-foreground dark:text-white')}>
                  <button type="button" className={cn('ml-auto flex items-center gap-1 text-inherit focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring', active ? 'hover:text-foreground dark:hover:text-white' : 'hover:text-foreground')}
                    onClick={() => {
                      const direction = active ? sortDirection === 'asc' ? 'desc' : 'asc' : defaultDirection(sort);
                      void refreshFilters({ ...current, tab: sort === 'recent' ? 'recent' : 'all', sort, direction });
                    }}>
                    {active && <SortArrowIcon direction={sortDirection} />} {label}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
        <div role="rowgroup" className="flex flex-col gap-2.5 md:table-row-group md:gap-0">
          {loading || filtering ? <LaunchRowsSkeleton count={8} /> : items.map((launch, index) => {
            return (
              <div
                key={`${launch.chainId}-${launch.tokenAddress}`}
                role="row"
                className={cn(
                  'group relative grid cursor-pointer grid-cols-3 gap-x-3 gap-y-2 rounded-xl border border-border bg-card p-3.5 transition-colors duration-100',
                  'md:table-row md:rounded-none md:border-0 md:border-b md:border-border md:bg-transparent md:p-0 md:hover:bg-muted/60',
                  index >= 12 && 'deferred-card-row',
                )}
              >
                <div role="cell" className="pointer-events-none absolute inset-0 text-foreground md:static md:table-cell md:p-2 md:align-middle lg:p-4">
                  <Link
                    href={launchHref(launch.chainId, launch.tokenAddress)}
                    prefetch={false}
                    aria-label={`View ${launch.name ?? launch.tokenAddress} details`}
                    className="pointer-events-auto absolute inset-0 z-0 rounded-xl focus-visible:z-30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset md:rounded-sm"
                  />
                  <span className="hidden md:inline">{index + 1}</span>
                </div>
                <div role="cell" className="pointer-events-none relative z-10 col-span-2 min-w-0 md:table-cell md:p-2 md:align-middle lg:p-4">
                  <TokenCell chainId={launch.chainId} tokenAddress={launch.tokenAddress} name={launch.name}
                    symbol={launch.symbol} logoUri={launch.logoUri} />
                </div>
                <div role="cell" className="pointer-events-none relative z-10 col-span-1 flex items-center justify-end md:table-cell md:p-2 md:align-middle lg:p-4">
                  <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground md:gap-2 md:text-sm md:text-foreground" title={`${launchpadName(launch.platform)} ${launch.protocolVersion}`}>
                    <LaunchpadIcon platform={launch.platform} />
                    <span>{launchpadName(launch.platform)}</span>
                  </span>
                </div>
                <div role="cell" className="pointer-events-none relative z-10 flex flex-col gap-0.5 md:table-cell md:p-2 md:text-right md:align-middle lg:p-4">
                  <span className="text-[11px] leading-tight text-muted-foreground md:hidden">FDV</span>
                  <span className="text-sm tabular-nums md:text-base"><RollingText text={formatUsdCompact(launch.fdvUsd, 1)} value={launch.fdvUsd} flash /></span>
                </div>
                <div role="cell" className="pointer-events-none relative z-10 flex flex-col gap-0.5 md:table-cell md:p-2 md:text-right md:align-middle lg:p-4">
                  <span className="text-[11px] leading-tight text-muted-foreground md:hidden">24H Volume</span>
                  <span className="text-sm tabular-nums md:text-base"><RollingText text={formatUsdCompact(launch.officialVolume24hUsd, 1)} value={launch.officialVolume24hUsd} flash /></span>
                </div>
                <div role="cell" className="pointer-events-none relative z-10 flex flex-col gap-0.5 md:table-cell md:p-2 md:text-right md:align-middle lg:p-4">
                  <span className="text-[11px] leading-tight text-muted-foreground md:hidden">Liquidity</span>
                  <span className="text-sm tabular-nums md:text-base" title={tvlTooltip(launch)}><RollingText text={formatUsdCompact(launch.tvlUsd, 1)} value={launch.tvlUsd} flash /></span>
                </div>
                <div role="cell" className="pointer-events-none relative z-10 flex flex-col gap-0.5 md:table-cell md:p-2 md:text-right md:align-middle lg:p-4">
                  <span className="text-[11px] leading-tight text-muted-foreground md:hidden">1H</span>
                  <span className="text-sm tabular-nums md:text-base"><PercentChange value={launch.change1h} /></span>
                </div>
                <div role="cell" className="pointer-events-none relative z-10 flex flex-col gap-0.5 md:table-cell md:p-2 md:text-right md:align-middle lg:p-4">
                  <span className="text-[11px] leading-tight text-muted-foreground md:hidden">1D</span>
                  <span className="text-sm tabular-nums md:text-base"><PercentChange value={launch.change1d} /></span>
                </div>
                <div role="cell" className="pointer-events-none relative z-10 flex flex-col gap-0.5 md:table-cell md:p-2 md:text-right md:align-middle lg:p-4">
                  <span className="text-[11px] leading-tight text-muted-foreground md:hidden">Age</span>
                  <span className="text-sm tabular-nums text-muted-foreground md:text-base"><RollingText text={formatAge(launch.launchTimestamp)} /></span>
                </div>
              </div>
            );
          })}
          {loadingMore && !filtering && <LaunchRowsSkeleton count={6} />}
        </div>
      </div>

      {!loading && !filtering && !filterError && items.length === 0 && <p role="status" className="text-center text-sm text-muted-foreground">No launches match these filters yet.</p>}

      {nextCursor && <div ref={sentinelRef} aria-hidden="true" className="h-px" />}
      {loadingMore && <p role="status" className="sr-only">Loading more launches…</p>}
      {loadError && <div className="text-center text-sm"><span role="alert">Could not load more launches. </span><button type="button" onClick={() => void loadMore()}>Retry</button></div>}
    </div>
  );
}
