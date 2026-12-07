import type { Pool } from 'pg';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Address, Hash } from 'viem';
import type { Database, DbOrTx } from '../db/client.js';
import type { Launch, LifecycleStatus, Venue, VenueKind } from '../domain/types.js';
import { launches, venues, trades, lifecycleTransitions, sources, launchCurveReserves, poolCatalog } from '../db/schema.js';
import { claimSyncCursor, advanceSyncCursor, STREAMS, streamsFor, type Stream, type Lane, type CursorPosition, type SyncCursor } from './incrementalCursor.js';
import { readRawPage, readRawRowsByFieldValues, readRawRowsByIds, readRawRowsByTxLogBatch, type RawPage } from './incrementalPage.js';
import { isEnvioGraphqlClient, type EnvioReadSource } from './envioGraphql.js';
import { claimDueUnresolvedEvents, earliestUnresolvedBlock, enqueueUnresolvedEvent, settleUnresolvedEvent } from './unresolvedEvents.js';
import { notifyChanged, type ChangeNotification } from './notifyChanges.js';
import { getPonsFactorySources, type FactorySource } from '../launchpads/pons/sourceRegistry.js';
import { hydrateV1Launch } from '../launchpads/pons/v1/adapter.js';
import { envioRawLaunchToEvent, hydrateV1SwapFromDecoded, type EnvioRawLaunchRow, type EnvioRawSwapRow } from './transformV1Legacy.js';
import { envioRawLaunchV2ToEvent, hydrateV2LaunchFromEnvio, hydrateCurveTradeFromDecoded, hydrateCurveBuybackFromDecoded,
  resolveKnownQuoteAsset, type EnvioRawLaunchV2Row, type EnvioRawCurveTradeRow, type EnvioRawCurveBuybackRow } from './transformV2.js';
import { envioRawLaunchV3ToEvent, hydrateV3LaunchFromEnvio, openV3V4Venue, verifyV3V4PoolFromEnvio,
  type EnvioRawLaunchV3Row } from './transformV3.js';
import { envioRawLifecycleToTransition, type EnvioRawLifecycleRow } from './transformLifecycle.js';
import { verifyV4PoolFromEnvio, openV4Venue, hydrateV4SwapFromDecoded,
  type EnvioRawV4InitializeRow, type EnvioRawV4SwapRow } from './transformV4.js';
import { enqueueFeedResolutionJob } from '../market/quotePricing/priceJobStore.js';
import { invalidateLaunchVolume } from '../market/launchVolume/store.js';
import { launchKeysFromChanges } from '../market/launchVolume/invalidate.js';
import { invalidateForCoverageChange } from '../market/launchVolume/oracleInvalidation.js';
import { COVERAGE_HEAD_TOLERANCE_BLOCKS } from '../coverage/launchCoverageSql.js';
import { historyStartBlockFromEnv, indexedFromBlockFromEnv } from './envioDb.js';

export const DEFAULT_STREAM_TABLES: Record<Stream, string> = {
  'v1-launch': 'envio."RawLaunch"',
  'v1-swap': 'envio."RawSwap"',
  'v2-launch': 'envio."RawLaunchV2"',
  'v2-curve': 'envio."RawCurveTrade"',
  'v2-buyback': 'envio."RawCurveBuyback"',
  'v2-lifecycle': 'envio."RawLifecycleTransition"',
  'v3-launch': 'envio."RawLaunchV3"',
  'v4-initialize': 'envio."RawV4Initialize"',
  'v4-swap': 'envio."RawV4Swap"',
};

// Dependency order within one pass: each downstream stream's apply step reads the app-DB state a
// prior stream in this list just committed (its own transaction), never an in-memory map built from a
// full-table scan — see the spec's "V1 launch -> V1 swap", "V2 launch -> curve/buyback/lifecycle", and
// "V2 lifecycle / V3 launch -> verified V4 venue -> V4 swap" chains. STREAMS is already declared in this order.
export const STREAM_ORDER: readonly Stream[] = STREAMS;

const v1Factories = getPonsFactorySources().filter((factory) => factory.version === 'v1');
const v1FactoryByAddress = new Map(v1Factories.map((factory) => [factory.factory.toLowerCase(), factory]));
function resolveV1Factory(factoryAddress: string): FactorySource {
  const factory = v1FactoryByAddress.get(factoryAddress.toLowerCase());
  if (!factory) throw new Error(`Unknown V1 factory address ${factoryAddress} — not registered in sourceRegistry.ts`);
  return factory;
}
const v2Factory = getPonsFactorySources().find((factory) => factory.version === 'v2')!;
const v3Factory = getPonsFactorySources().find((factory) => factory.version === 'v3')!;
/** The Uniswap V4 PoolManager on Robinhood Chain: every V4 pool's events come from this one contract. */
export const v4PoolManager = '0x8366a39cC670b4001a1121b8f6A443A643E40951';

export type ApplyOutcome = 'applied' | 'unresolved' | 'skipped';
interface QuoteAssetToEnqueue { chainId: number; quoteAssetAddress: string }

function toLaunchFromRow(row: typeof launches.$inferSelect): Launch {
  return {
    chainId: row.chainId, tokenAddress: row.tokenAddress as Address, name: row.name, symbol: row.symbol,
    tokenDecimals: row.tokenDecimals, platform: 'pons', protocolVersion: row.protocolVersion as Launch['protocolVersion'],
    sourceId: row.sourceId, sourceLogId: row.sourceLogId ?? '',
    factoryAddress: row.factoryAddress as Address, deployerAddress: row.deployerAddress as Address,
    launchBlock: row.launchBlock, launchTxHash: row.launchTxHash as Hash,
    quoteAsset: { address: row.quoteAssetAddress as Address, symbol: row.quoteAssetSymbol, decimals: row.quoteAssetDecimals },
    lifecycleStatus: row.lifecycleStatus as LifecycleStatus,
    v4PoolFee: row.v4PoolFee, v4TickSpacing: row.v4TickSpacing, v4Hooks: (row.v4Hooks as Address | null) ?? null,
    logoUri: row.logoUri, description: row.description,
    websiteUrl: row.websiteUrl, twitterUrl: row.twitterUrl, launchTimestamp: row.launchTimestamp,
  };
}
function toVenueFromRow(row: typeof venues.$inferSelect): Venue {
  return {
    id: row.id, chainId: row.chainId, tokenAddress: row.tokenAddress as Address, kind: row.kind as VenueKind,
    ref: row.ref, sourceId: row.sourceId, sourceLogId: row.sourceLogId ?? '',
    effectiveFromBlock: row.effectiveFromBlock, effectiveFromLogIndex: row.effectiveFromLogIndex,
    effectiveToBlock: row.effectiveToBlock, effectiveToLogIndex: row.effectiveToLogIndex, official: row.official,
  };
}
export async function lookupLaunch(db: DbOrTx, chainId: number, tokenAddress: string): Promise<Launch | null> {
  const [row] = await db.select().from(launches).where(and(eq(launches.chainId, chainId), eq(launches.tokenAddress, tokenAddress.toLowerCase())));
  return row ? toLaunchFromRow(row) : null;
}
async function lookupVenue(db: DbOrTx, chainId: number, kind: VenueKind, ref: string): Promise<Venue | null> {
  const [row] = await db.select().from(venues).where(and(eq(venues.chainId, chainId), eq(venues.kind, kind), eq(venues.ref, ref.toLowerCase())));
  return row ? toVenueFromRow(row) : null;
}
// A page of trades looks up the same few curves/pools and launches thousands of times, and every lookup is a network round trip to the
// database (the dominant cost of a catch-up). Trade rows never change venues, launches, or upstream cursors, so inside a transaction that
// opened a scope (applyEnvioPage / applyLiveRows) hits (and trade-stream venue misses, plus upstream confirmed watermarks) are remembered;
// outside a scope nothing is cached.
interface PendingTrade { values: typeof trades.$inferInsert; dropsCheckpoint: boolean }
interface TradeScope {
  venues: Map<string, Venue | null>;
  launches: Map<string, Launch>;
  upstreamConfirmed: Map<string, bigint | null>;
  cacheVenueMisses: boolean;
  pending: PendingTrade[];
}
const tradeScopes = new WeakMap<object, TradeScope>();
function openTradeScope(tx: DbOrTx, cacheVenueMisses = false): void {
  tradeScopes.set(tx, { venues: new Map(), launches: new Map(), upstreamConfirmed: new Map(), cacheVenueMisses, pending: [] });
}
async function lookupTradeVenue(tx: DbOrTx, chainId: number, kind: VenueKind, ref: string): Promise<Venue | null> {
  const scope = tradeScopes.get(tx);
  const key = `${chainId}:${kind}:${ref.toLowerCase()}`;
  if (scope?.venues.has(key)) return scope.venues.get(key) ?? null;
  const venue = await lookupVenue(tx, chainId, kind, ref);
  if (scope && (venue || scope.cacheVenueMisses)) scope.venues.set(key, venue);
  return venue;
}
async function lookupTradeLaunch(tx: DbOrTx, chainId: number, tokenAddress: string): Promise<Launch | null> {
  const scope = tradeScopes.get(tx);
  const key = `${chainId}:${tokenAddress.toLowerCase()}`;
  const hit = scope?.launches.get(key);
  if (hit) return hit;
  const launch = await lookupLaunch(tx, chainId, tokenAddress);
  if (launch && scope) scope.launches.set(key, launch);
  return launch;
}
async function lookupVenueByToken(db: DbOrTx, chainId: number, tokenAddress: string, kind: VenueKind): Promise<Venue | null> {
  const [row] = await db.select().from(venues)
    .where(and(eq(venues.chainId, chainId), eq(venues.tokenAddress, tokenAddress.toLowerCase()), eq(venues.kind, kind)));
  return row ? toVenueFromRow(row) : null;
}
function num(value: unknown): bigint { return BigInt(String(value)); }
function str(value: unknown): string { return String(value); }
function int(value: unknown): number { return Number(value); }

// ---- v1-launch ----
// No RPC prefetch: name/symbol/decimals/graduation are deferred to the core-metadata enrichment job
// (be/src/launchpads/pons/coreMetadata.ts) — see docs/superpowers/specs/
// 2026-10-05-envio-near-realtime-sync-design.md's "Immediate launch records and enrichment". V1's
// quote asset is always WETH (zero RPC calls, enforced inside hydrateV1Launch itself).
async function applyV1Launch(
  tx: DbOrTx, chainId: number, raw: Record<string, unknown>, newQuoteAssets: QuoteAssetToEnqueue[], changes: ChangeNotification[],
): Promise<ApplyOutcome> {
  const row: EnvioRawLaunchRow = {
    chainId, tokenAddress: str(raw.tokenAddress), deployerAddress: str(raw.deployerAddress),
    pairTokenAddress: str(raw.pairTokenAddress), poolAddress: str(raw.poolAddress), factoryAddress: str(raw.factoryAddress),
    blockNumber: num(raw.blockNumber), blockHash: str(raw.blockHash), txHash: str(raw.txHash), logIndex: int(raw.logIndex),
  };
  const event = envioRawLaunchToEvent(row);
  const tokenAddress = event.tokenAddress.toLowerCase();
  const existing = await lookupLaunch(tx, chainId, tokenAddress);
  if (existing) return 'applied';
  const factory = resolveV1Factory(row.factoryAddress);
  let launch: Launch; let venue: Venue;
  try {
    ({ launch, venue } = hydrateV1Launch(event, factory, null, null));
  } catch (error) {
    throw new Error(`Failed to apply V1 launch at tx ${row.txHash} log ${row.logIndex}: ${(error as Error).message}`, { cause: error });
  }
  await tx.insert(launches).values({
    chainId: launch.chainId, tokenAddress: launch.tokenAddress, sourceId: launch.sourceId, sourceLogId: null,
    launchLogIndex: row.logIndex, name: launch.name, symbol: launch.symbol, tokenDecimals: launch.tokenDecimals,
    platform: launch.platform, protocolVersion: launch.protocolVersion, factoryAddress: launch.factoryAddress,
    deployerAddress: launch.deployerAddress, launchBlock: launch.launchBlock, launchBlockHash: row.blockHash,
    launchTxHash: launch.launchTxHash, quoteAssetAddress: launch.quoteAsset.address.toLowerCase(), quoteAssetSymbol: launch.quoteAsset.symbol,
    quoteAssetDecimals: launch.quoteAsset.decimals, lifecycleStatus: launch.lifecycleStatus,
  }).onConflictDoNothing();
  await tx.insert(venues).values({
    id: venue.id, chainId: venue.chainId, tokenAddress: venue.tokenAddress, kind: venue.kind, ref: venue.ref,
    sourceId: `${factory.id}-trades`, sourceLogId: null, effectiveFromBlock: venue.effectiveFromBlock, official: venue.official,
  }).onConflictDoNothing();
  newQuoteAssets.push({ chainId: launch.chainId, quoteAssetAddress: launch.quoteAsset.address.toLowerCase() });
  changes.push({ kind: 'launch.changed', chainId, tokenAddress, refreshStats: true });
  return 'applied';
}

// ---- v1-swap ----
async function applyV1Swap(tx: DbOrTx, chainId: number, raw: Record<string, unknown>, changes: ChangeNotification[]): Promise<ApplyOutcome> {
  const poolAddress = str(raw.poolAddress).toLowerCase();
  const venue = await lookupTradeVenue(tx, chainId, 'v3_pool', poolAddress);
  if (!venue) return 'unresolved';
  if (!venue.official) return 'skipped';
  const launch = await lookupTradeLaunch(tx, chainId, venue.tokenAddress);
  if (!launch) return 'unresolved';
  const row: EnvioRawSwapRow = {
    poolAddress: str(raw.poolAddress), amount0: num(raw.amount0), amount1: num(raw.amount1), sqrtPriceX96: num(raw.sqrtPriceX96),
    blockNumber: num(raw.blockNumber), blockHash: str(raw.blockHash), txHash: str(raw.txHash), logIndex: int(raw.logIndex),
    timestamp: int(raw.timestamp),
  };
  let trade;
  try {
    trade = hydrateV1SwapFromDecoded(row, venue, launch, str(raw.txFrom) as Address);
  } catch (error) {
    throw new Error(`Failed to apply V1 swap at tx ${row.txHash} log ${row.logIndex}: ${(error as Error).message}`, { cause: error });
  }
  if (!trade) return 'applied';
  // Only notify when the insert actually added a new row — the history lane keeps re-reading
  // ranges the tail lane (or an earlier cycle) already applied, so an unconditional push here would
  // fire a duplicate notification on every no-op replay (final review, Minor 11).
  await insertTrade(tx, {
    chainId: trade.chainId, tokenAddress: trade.tokenAddress, venueId: trade.venueId, blockNumber: trade.blockNumber,
    blockHash: trade.blockHash, txHash: trade.txHash, logIndex: trade.logIndex, timestamp: trade.timestamp, side: trade.side,
    tokenAmountRaw: trade.tokenAmountRaw.toString(), quoteAmountRaw: trade.quoteAmountRaw.toString(),
    activityKind: trade.activityKind, quoteAssetAddress: trade.quoteAssetAddress.toLowerCase(), sourceEvent: trade.sourceEvent,
    sourceLogId: null, priceNumeratorRaw: trade.priceNumeratorRaw?.toString() ?? null,
    priceDenominatorRaw: trade.priceDenominatorRaw?.toString() ?? null, traderAddress: trade.traderAddress,
  }, false, changes);
  return 'applied';
}

// ---- v2-launch ----
// No RPC prefetch: name/symbol/decimals are deferred to the core-metadata enrichment job. The quote
// asset's address is always known from the event itself; its symbol/decimals are known for free only
// on the native-ETH fast path (resolveKnownQuoteAsset) — an unknown real ERC20 pair defers those two
// fields to the same enrichment job.
async function applyV2Launch(
  tx: DbOrTx, chainId: number, raw: Record<string, unknown>, newQuoteAssets: QuoteAssetToEnqueue[], changes: ChangeNotification[],
): Promise<ApplyOutcome> {
  const row: EnvioRawLaunchV2Row = {
    chainId, tokenAddress: str(raw.tokenAddress), curveAddress: str(raw.curveAddress), deployerAddress: str(raw.deployerAddress),
    pairTokenAddress: str(raw.pairTokenAddress), blockNumber: num(raw.blockNumber), blockHash: str(raw.blockHash),
    txHash: str(raw.txHash), logIndex: int(raw.logIndex),
  };
  const event = envioRawLaunchV2ToEvent(row);
  const tokenAddress = event.tokenAddress.toLowerCase();
  const existing = await lookupLaunch(tx, chainId, tokenAddress);
  if (existing) return 'applied';
  const knownQuoteAsset = resolveKnownQuoteAsset(event.pairToken);
  const quoteAsset = { address: event.pairToken, symbol: knownQuoteAsset?.symbol ?? null, decimals: knownQuoteAsset?.decimals ?? null };
  let launch: Launch; let venue: Venue;
  try {
    ({ launch, venue } = hydrateV2LaunchFromEnvio(event, v2Factory, null, quoteAsset));
  } catch (error) {
    throw new Error(`Failed to apply V2 launch at tx ${row.txHash} log ${row.logIndex}: ${(error as Error).message}`, { cause: error });
  }
  await tx.insert(launches).values({
    chainId: launch.chainId, tokenAddress: launch.tokenAddress, sourceId: launch.sourceId, sourceLogId: null,
    launchLogIndex: row.logIndex, name: launch.name, symbol: launch.symbol, tokenDecimals: launch.tokenDecimals,
    platform: launch.platform, protocolVersion: launch.protocolVersion, factoryAddress: launch.factoryAddress,
    deployerAddress: launch.deployerAddress, launchBlock: launch.launchBlock, launchBlockHash: row.blockHash,
    launchTxHash: launch.launchTxHash, quoteAssetAddress: launch.quoteAsset.address.toLowerCase(), quoteAssetSymbol: launch.quoteAsset.symbol,
    quoteAssetDecimals: launch.quoteAsset.decimals, lifecycleStatus: launch.lifecycleStatus,
  }).onConflictDoNothing();
  await tx.insert(venues).values({
    id: venue.id, chainId: venue.chainId, tokenAddress: venue.tokenAddress, kind: venue.kind, ref: venue.ref,
    sourceId: 'pons-v2-curve', sourceLogId: null, effectiveFromBlock: venue.effectiveFromBlock, official: venue.official,
  }).onConflictDoNothing();
  newQuoteAssets.push({ chainId: launch.chainId, quoteAssetAddress: launch.quoteAsset.address.toLowerCase() });
  changes.push({ kind: 'launch.changed', chainId, tokenAddress, refreshStats: true });
  return 'applied';
}

// The curve pricing replay keeps a per-launch checkpoint (reserves after its last priced trade). A trade that lands below it (Envio filling
// a gap the fast lane left, or the history lane) would make those reserves wrong, so the checkpoint goes and the next tick replays in order.
// Acquiring the same per-launch transaction advisory lock as `applyCurvePricingOnce` prevents PostgreSQL READ COMMITTED write-skew where an
// uncommitted trade inside the replay window is invisible to `windowCount` while `DELETE` finds no checkpoint row yet.
async function dropCurveCheckpointPassedBy(tx: DbOrTx, trade: { chainId: number; tokenAddress: string; blockNumber: bigint; logIndex: number }): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${trade.chainId}::int, hashtext('curve_cp:' || ${trade.tokenAddress.toLowerCase()}::text))`);
  await tx.delete(launchCurveReserves).where(and(
    eq(launchCurveReserves.chainId, trade.chainId), eq(launchCurveReserves.tokenAddress, trade.tokenAddress),
    sql`(${launchCurveReserves.lastBlockNumber}, ${launchCurveReserves.lastLogIndex}) > (${trade.blockNumber.toString()}::bigint, ${trade.logIndex})`));
}

/**
 * Writes a trade, or — inside a page/live-batch scope — queues it for `flushPendingTrades`, which inserts the whole page in a few statements
 * instead of one round trip per row. Either way a new row announces `trade.created`, and (curve/buyback) drops a checkpoint it passed.
 */
async function insertTrade(tx: DbOrTx, values: typeof trades.$inferInsert, dropsCheckpoint: boolean, changes: ChangeNotification[]): Promise<void> {
  const scope = tradeScopes.get(tx);
  if (scope) { scope.pending.push({ values, dropsCheckpoint }); return; }
  const inserted = await tx.insert(trades).values(values).onConflictDoNothing().returning({ txHash: trades.txHash });
  if (inserted.length === 0) return;
  if (dropsCheckpoint) await dropCurveCheckpointPassedBy(tx, { chainId: values.chainId, tokenAddress: values.tokenAddress,
    blockNumber: BigInt(String(values.blockNumber)), logIndex: values.logIndex });
  changes.push({ kind: 'trade.created', chainId: values.chainId, tokenAddress: values.tokenAddress, blockTimestamp: values.timestamp });
}

const TRADE_INSERT_CHUNK = 1500; // 17 columns each, far under PostgreSQL's 65,535 bind parameters

async function flushPendingTrades(tx: DbOrTx, changes: ChangeNotification[]): Promise<void> {
  const scope = tradeScopes.get(tx);
  if (!scope || scope.pending.length === 0) return;
  const pending = scope.pending.splice(0);
  const keyOf = (v: { chainId: number; txHash: string; logIndex: number }) => `${v.chainId}:${v.txHash}:${v.logIndex}`;
  const insertedKeys = new Set<string>();
  for (let start = 0; start < pending.length; start += TRADE_INSERT_CHUNK) {
    const chunk = pending.slice(start, start + TRADE_INSERT_CHUNK);
    const rows = await tx.insert(trades).values(chunk.map((entry) => entry.values)).onConflictDoNothing()
      .returning({ chainId: trades.chainId, txHash: trades.txHash, logIndex: trades.logIndex });
    for (const row of rows) insertedKeys.add(keyOf(row));
  }
  // Rows keep the order they were applied in, so announcements and the lowest passed position per token match the one-by-one path.
  const lowest = new Map<string, { chainId: number; tokenAddress: string; blockNumber: bigint; logIndex: number }>();
  for (const { values, dropsCheckpoint } of pending) {
    if (!insertedKeys.has(keyOf(values))) continue;
    changes.push({ kind: 'trade.created', chainId: values.chainId, tokenAddress: values.tokenAddress, blockTimestamp: values.timestamp });
    if (!dropsCheckpoint) continue;
    const position = { chainId: values.chainId, tokenAddress: values.tokenAddress, blockNumber: BigInt(String(values.blockNumber)), logIndex: values.logIndex };
    const key = `${position.chainId}:${position.tokenAddress}`;
    const known = lowest.get(key);
    if (!known || position.blockNumber < known.blockNumber || (position.blockNumber === known.blockNumber && position.logIndex < known.logIndex)) lowest.set(key, position);
  }
  // Acquire per-launch advisory locks in deterministic (chainId, tokenAddress) order to prevent multi-token deadlocks.
  const orderedPositions = [...lowest.values()].sort((a, b) =>
    a.chainId !== b.chainId ? a.chainId - b.chainId : a.tokenAddress.localeCompare(b.tokenAddress));
  for (const position of orderedPositions) await dropCurveCheckpointPassedBy(tx, position);
}

// ---- v2-curve / v2-buyback ----
async function applyV2Curve(tx: DbOrTx, chainId: number, raw: Record<string, unknown>, changes: ChangeNotification[]): Promise<ApplyOutcome> {
  const curveAddress = str(raw.curveAddress).toLowerCase();
  const venue = await lookupTradeVenue(tx, chainId, 'curve', curveAddress);
  if (!venue) return 'unresolved';
  const launch = await lookupTradeLaunch(tx, chainId, venue.tokenAddress);
  if (!launch) return 'unresolved';
  const row: EnvioRawCurveTradeRow = {
    curveAddress: str(raw.curveAddress), side: str(raw.side) as 'buy' | 'sell', tokenAmountRaw: num(raw.tokenAmountRaw),
    quoteAmountRaw: num(raw.quoteAmountRaw), feeRaw: num(raw.feeRaw), taxRaw: num(raw.taxRaw), txFrom: str(raw.txFrom),
    blockNumber: num(raw.blockNumber), blockHash: str(raw.blockHash), txHash: str(raw.txHash), logIndex: int(raw.logIndex),
    timestamp: int(raw.timestamp),
  };
  const trade = hydrateCurveTradeFromDecoded(row, venue, launch);
  await insertTrade(tx, {
    chainId: trade.chainId, tokenAddress: trade.tokenAddress, venueId: trade.venueId, blockNumber: trade.blockNumber,
    blockHash: trade.blockHash, txHash: trade.txHash, logIndex: trade.logIndex, timestamp: trade.timestamp, side: trade.side,
    tokenAmountRaw: trade.tokenAmountRaw.toString(), quoteAmountRaw: trade.quoteAmountRaw.toString(), activityKind: trade.activityKind,
    quoteAssetAddress: trade.quoteAssetAddress.toLowerCase(), sourceEvent: trade.sourceEvent, sourceLogId: null,
    priceNumeratorRaw: trade.priceNumeratorRaw?.toString() ?? null,
    priceDenominatorRaw: trade.priceDenominatorRaw?.toString() ?? null,
    traderAddress: trade.traderAddress,
  }, true, changes);
  return 'applied';
}
async function applyV2Buyback(tx: DbOrTx, chainId: number, raw: Record<string, unknown>, changes: ChangeNotification[]): Promise<ApplyOutcome> {
  const curveAddress = str(raw.curveAddress).toLowerCase();
  const venue = await lookupTradeVenue(tx, chainId, 'curve', curveAddress);
  if (!venue) return 'unresolved';
  const launch = await lookupTradeLaunch(tx, chainId, venue.tokenAddress);
  if (!launch) return 'unresolved';
  const row: EnvioRawCurveBuybackRow = {
    curveAddress: str(raw.curveAddress), quoteSpentRaw: num(raw.quoteSpentRaw), tokensLockedRaw: num(raw.tokensLockedRaw),
    txFrom: str(raw.txFrom), blockNumber: num(raw.blockNumber), blockHash: str(raw.blockHash), txHash: str(raw.txHash),
    logIndex: int(raw.logIndex), timestamp: int(raw.timestamp),
  };
  const trade = hydrateCurveBuybackFromDecoded(row, venue, launch);
  await insertTrade(tx, {
    chainId: trade.chainId, tokenAddress: trade.tokenAddress, venueId: trade.venueId, blockNumber: trade.blockNumber,
    blockHash: trade.blockHash, txHash: trade.txHash, logIndex: trade.logIndex, timestamp: trade.timestamp, side: trade.side,
    tokenAmountRaw: trade.tokenAmountRaw.toString(), quoteAmountRaw: trade.quoteAmountRaw.toString(), activityKind: trade.activityKind,
    quoteAssetAddress: trade.quoteAssetAddress.toLowerCase(), sourceEvent: trade.sourceEvent, sourceLogId: null,
    priceNumeratorRaw: trade.priceNumeratorRaw?.toString() ?? null,
    priceDenominatorRaw: trade.priceDenominatorRaw?.toString() ?? null,
    traderAddress: trade.traderAddress,
  }, true, changes);
  return 'applied';
}

// ---- v2-lifecycle ----
async function applyV2Lifecycle(tx: DbOrTx, chainId: number, raw: Record<string, unknown>, changes: ChangeNotification[]): Promise<ApplyOutcome> {
  const row: EnvioRawLifecycleRow = {
    chainId, tokenAddress: str(raw.tokenAddress), phase: int(raw.phase) as 1 | 2 | 3, kind: str(raw.kind) as EnvioRawLifecycleRow['kind'],
    blockNumber: num(raw.blockNumber), blockHash: str(raw.blockHash), txHash: str(raw.txHash), logIndex: int(raw.logIndex),
  };
  const launch = await lookupLaunch(tx, chainId, row.tokenAddress);
  if (!launch) {
    // A launch that was never indexed (created before the indexed window) will not arrive later.
    const settled = await upstreamConfirmedPast(tx, chainId, 'v2-launch', row.blockNumber);
    return settled ? 'skipped' : 'unresolved';
  }
  const transition = envioRawLifecycleToTransition(row, 'pons-v2-lifecycle');
  const inserted = await tx.insert(lifecycleTransitions).values({
    sourceLogId: null, chainId: transition.chainId, tokenAddress: transition.tokenAddress, sourceId: 'pons-v2-lifecycle',
    phase: transition.phase, kind: transition.kind, blockNumber: transition.blockNumber, blockHash: transition.blockHash,
    txHash: transition.txHash, logIndex: transition.logIndex,
  }).onConflictDoNothing().returning({ txHash: lifecycleTransitions.txHash });
  if (inserted.length === 0) return 'applied';
  // Derived from the latest transition by block/log order, not whichever transition this call just
  // inserted — tail and history lanes apply independently, so an older transition (e.g. 'swept') can
  // be applied after a newer one (e.g. 'graduated') for the same token and must never regress its
  // status (final review, Important 9; mirrors the rebuild query in incrementalRepair.ts and the old
  // full-table runSyncV2.ts).
  await tx.execute(sql`UPDATE launches SET lifecycle_status = COALESCE((
    SELECT CASE t.phase WHEN 1 THEN 'swept' WHEN 2 THEN 'graduated' WHEN 3 THEN 'rescued' END
    FROM lifecycle_transitions AS t WHERE t.chain_id = ${chainId} AND t.token_address = ${transition.tokenAddress}
    ORDER BY t.block_number DESC, t.log_index DESC LIMIT 1
  ), 'trading') WHERE chain_id = ${chainId} AND token_address = ${transition.tokenAddress}`);
  if (transition.phase === 1) {
    await tx.update(venues).set({ effectiveToBlock: transition.blockNumber, effectiveToLogIndex: transition.logIndex })
      .where(and(eq(venues.chainId, chainId), eq(venues.tokenAddress, transition.tokenAddress), eq(venues.kind, 'curve')));
  }
  changes.push({ kind: 'launch.changed', chainId, tokenAddress: transition.tokenAddress });
  return 'applied';
}

// A V4 Initialize or V4 Swap with no matching Pons record is ambiguous on its own: it may be chain
// noise from an unrelated pool (the shared UniswapV4PoolManager singleton emits overwhelmingly
// non-Pons activity), or it may be a genuine Pons event whose upstream dependency (v2-lifecycle for
// Initialize, v4-initialize for Swap) simply hasn't reached this block yet, since each stream pages
// independently. Settling it as permanently irrelevant is only safe once the upstream stream has
// itself confirmed past this row's block in at least one lane — tail and history read disjoint
// ranges of the same chain-global dependency, so either one catching up resolves the ambiguity
// (final review, Important 5; corrects Task 2's Ruling 4, which understated this as a
// same-pass "by a hair" case rather than a gap that can span many cycles during history backfill).
async function upstreamConfirmedPast(tx: DbOrTx, chainId: number, upstream: Stream, blockNumber: bigint): Promise<boolean> {
  const scope = tradeScopes.get(tx);
  const key = `${chainId}:${upstream}`;
  let confirmed: bigint | null;
  if (scope?.upstreamConfirmed.has(key)) {
    confirmed = scope.upstreamConfirmed.get(key) ?? null;
  } else {
    const tail = await confirmedSourceBlock(tx, chainId, [upstream], 'tail');
    const history = await confirmedSourceBlock(tx, chainId, [upstream], 'history');
    confirmed = tail === null ? history : history === null ? tail : (tail > history ? tail : history);
    scope?.upstreamConfirmed.set(key, confirmed);
  }
  return confirmed !== null && confirmed >= blockNumber;
}

// ---- v3-launch ----
async function applyV3Launch(
  tx: DbOrTx, chainId: number, raw: Record<string, unknown>, newQuoteAssets: QuoteAssetToEnqueue[], changes: ChangeNotification[],
): Promise<ApplyOutcome> {
  const row: EnvioRawLaunchV3Row = {
    chainId,
    tokenAddress: str(raw.tokenAddress),
    deployerAddress: str(raw.deployerAddress),
    pairTokenAddress: str(raw.pairTokenAddress),
    factoryAddress: str(raw.factoryAddress ?? v3Factory.factory),
    hookAddress: raw.hookAddress === undefined || raw.hookAddress === null ? null : str(raw.hookAddress),
    launchConfigId: num(raw.launchConfigId ?? 0),
    positionId: num(raw.positionId ?? 0),
    startTick: int(raw.startTick ?? 0),
    blockNumber: num(raw.blockNumber),
    blockHash: str(raw.blockHash),
    txHash: str(raw.txHash),
    logIndex: int(raw.logIndex),
  };
  const event = envioRawLaunchV3ToEvent(row);
  const existing = await lookupLaunch(tx, chainId, event.tokenAddress);
  if (existing) return 'applied';
  const knownQuote = resolveKnownQuoteAsset(event.pairToken);
  const launch = hydrateV3LaunchFromEnvio(event, v3Factory, null, {
    address: event.pairToken, symbol: knownQuote?.symbol ?? null, decimals: knownQuote?.decimals ?? null,
  });
  await tx.insert(launches).values({
    chainId: launch.chainId, tokenAddress: launch.tokenAddress, sourceId: launch.sourceId, sourceLogId: null,
    launchLogIndex: row.logIndex, name: launch.name, symbol: launch.symbol, tokenDecimals: launch.tokenDecimals,
    platform: launch.platform, protocolVersion: launch.protocolVersion, factoryAddress: launch.factoryAddress,
    deployerAddress: launch.deployerAddress, launchBlock: launch.launchBlock, launchBlockHash: row.blockHash,
    launchTxHash: launch.launchTxHash, quoteAssetAddress: launch.quoteAsset.address.toLowerCase(),
    quoteAssetSymbol: launch.quoteAsset.symbol, quoteAssetDecimals: launch.quoteAsset.decimals,
    lifecycleStatus: launch.lifecycleStatus,
    v4Hooks: launch.v4Hooks ?? null,
  }).onConflictDoNothing();
  newQuoteAssets.push({ chainId: launch.chainId, quoteAssetAddress: launch.quoteAsset.address.toLowerCase() });
  changes.push({ kind: 'launch.changed', chainId: launch.chainId, tokenAddress: launch.tokenAddress, refreshStats: true });
  return 'applied';
}

// ---- v4-initialize ----
async function applyV4Initialize(
  tx: DbOrTx, chainId: number, raw: Record<string, unknown>, changes: ChangeNotification[], includeV3 = false,
): Promise<ApplyOutcome> {
  const txHash = str(raw.txHash).toLowerCase();
  const row: EnvioRawV4InitializeRow = {
    poolId: str(raw.poolId), currency0: str(raw.currency0), currency1: str(raw.currency1), fee: int(raw.fee),
    tickSpacing: int(raw.tickSpacing), hooks: str(raw.hooks), blockNumber: num(raw.blockNumber), blockHash: str(raw.blockHash),
    txHash: str(raw.txHash), logIndex: int(raw.logIndex),
  };
  const pairCurrencies = [row.currency0.toLowerCase(), row.currency1.toLowerCase()];

  // 1. Check V2 graduation matching BOTH txHash and one of the Initialize event's currencies
  //    (so a batched multicall graduating Token A + launching/initializing Token B never collides).
  const graduations = await tx.select().from(lifecycleTransitions)
    .where(and(
      eq(lifecycleTransitions.chainId, chainId),
      eq(lifecycleTransitions.kind, 'graduated'),
      eq(lifecycleTransitions.txHash, txHash),
      inArray(lifecycleTransitions.tokenAddress, pairCurrencies),
    ));
  let sawUnresolvedV2 = false;
  for (const graduation of graduations) {
    const launch = await lookupLaunch(tx, chainId, graduation.tokenAddress);
    const curveVenue = await lookupVenueByToken(tx, chainId, graduation.tokenAddress, 'curve');
    if (!launch || !curveVenue) {
      const settled = await upstreamConfirmedPast(tx, chainId, 'v2-launch', row.blockNumber);
      if (!settled) sawUnresolvedV2 = true;
      continue;
    }
    const existingV4 = await lookupVenue(tx, chainId, 'v4_pool', row.poolId);
    if (existingV4) return 'applied';
    const existingTokenV4 = await lookupVenueByToken(tx, chainId, launch.tokenAddress, 'v4_pool');
    if (existingTokenV4) continue; // launch already has its official V4 pool
    const evidence = verifyV4PoolFromEnvio(row, graduation.txHash, graduation.blockHash, launch);
    if (evidence) {
      const venue = openV4Venue(launch, curveVenue, evidence, { blockNumber: graduation.blockNumber, logIndex: graduation.logIndex });
      await tx.insert(sources).values({
        id: venue.sourceId, chainId: venue.chainId, version: 'v4', factoryAddress: v4PoolManager,
        startBlock: venue.effectiveFromBlock, scannedToBlock: venue.effectiveFromBlock, confirmedToBlock: venue.effectiveFromBlock,
        status: 'backfilling',
      }).onConflictDoNothing();
      await tx.insert(venues).values({
        id: venue.id, chainId: venue.chainId, tokenAddress: venue.tokenAddress, kind: venue.kind, ref: venue.ref,
        sourceId: venue.sourceId, sourceLogId: null, effectiveFromBlock: venue.effectiveFromBlock, official: venue.official,
      }).onConflictDoNothing();
      // Persist the verified V4 pool fee, tickSpacing, and hooks onto `launches` so TVL/lens reads have them
      // directly without depending on `pool_catalog` having synced the same Initialize event first.
      await tx.update(launches).set({
        v4PoolFee: row.fee, v4TickSpacing: row.tickSpacing, v4Hooks: row.hooks.toLowerCase(),
      }).where(and(eq(launches.chainId, chainId), eq(launches.tokenAddress, venue.tokenAddress)));
      changes.push({ kind: 'launch.changed', chainId, tokenAddress: venue.tokenAddress, refreshStats: true });
      return 'applied';
    }
  }

  // 2. Pons V3 instant launches emit UniswapV4PoolManager.Initialize inside the same tx as TokenLaunchedInstant
  //    with no bonding curve or graduation transition. Match on both launchTxHash and pairCurrencies.
  const v3Rows = await tx.select().from(launches)
    .where(and(
      eq(launches.chainId, chainId),
      eq(launches.protocolVersion, 'v3'),
      eq(launches.launchTxHash, txHash),
      inArray(launches.tokenAddress, pairCurrencies),
    ));
  for (const v3Row of v3Rows) {
    const existingV4 = await lookupVenue(tx, chainId, 'v4_pool', row.poolId);
    if (existingV4) return 'applied';
    const existingTokenV4 = await lookupVenueByToken(tx, chainId, v3Row.tokenAddress, 'v4_pool');
    if (existingTokenV4) continue; // launch already has its official V4 pool
    const v3Launch = toLaunchFromRow(v3Row);
    const evidence = verifyV3V4PoolFromEnvio(row, v3Launch, v3Row.launchBlockHash);
    if (!evidence) continue;
    const venue = openV3V4Venue(v3Launch, evidence, { blockNumber: row.blockNumber, logIndex: row.logIndex });
    await tx.insert(sources).values({
      id: venue.sourceId, chainId: venue.chainId, version: 'v4', factoryAddress: v4PoolManager,
      startBlock: venue.effectiveFromBlock, scannedToBlock: venue.effectiveFromBlock, confirmedToBlock: venue.effectiveFromBlock,
      status: 'backfilling',
    }).onConflictDoNothing();
    await tx.insert(venues).values({
      id: venue.id, chainId: venue.chainId, tokenAddress: venue.tokenAddress, kind: venue.kind, ref: venue.ref,
      sourceId: venue.sourceId, sourceLogId: null, effectiveFromBlock: venue.effectiveFromBlock,
      effectiveFromLogIndex: venue.effectiveFromLogIndex ?? 0, official: venue.official,
    }).onConflictDoNothing();
    await tx.update(launches).set({
      v4PoolFee: row.fee, v4TickSpacing: row.tickSpacing, v4Hooks: row.hooks.toLowerCase(),
    }).where(and(eq(launches.chainId, chainId), eq(launches.tokenAddress, venue.tokenAddress)));
    changes.push({ kind: 'launch.changed', chainId, tokenAddress: venue.tokenAddress, refreshStats: true });
    return 'applied';
  }

  if (sawUnresolvedV2) return 'unresolved';
  if (graduations.length > 0 || v3Rows.length > 0) return 'skipped'; // same tx as graduation/launch, but not a verified official Pons pool
  const v2Settled = await upstreamConfirmedPast(tx, chainId, 'v2-lifecycle', row.blockNumber);
  const v3Settled = !includeV3 || await upstreamConfirmedPast(tx, chainId, 'v3-launch', row.blockNumber);
  return v2Settled && v3Settled ? 'skipped' : 'unresolved'; // not a Pons pool, or upstream just hasn't caught up yet
}

// ---- v4-swap ----
async function applyV4Swap(tx: DbOrTx, chainId: number, raw: Record<string, unknown>, changes: ChangeNotification[]): Promise<ApplyOutcome> {
  const poolId = str(raw.poolId).toLowerCase();
  const venue = await lookupTradeVenue(tx, chainId, 'v4_pool', poolId);
  if (!venue) {
    const settled = await upstreamConfirmedPast(tx, chainId, 'v4-initialize', num(raw.blockNumber));
    return settled ? 'skipped' : 'unresolved'; // not a Pons-graduated pool, or its v4-initialize just hasn't caught up yet
  }
  if (!venue.official) return 'skipped';
  const launch = await lookupTradeLaunch(tx, chainId, venue.tokenAddress);
  if (!launch) return 'unresolved';
  const row: EnvioRawV4SwapRow = {
    poolId: str(raw.poolId), sender: str(raw.sender), txFrom: str(raw.txFrom), amount0: num(raw.amount0), amount1: num(raw.amount1),
    sqrtPriceX96: num(raw.sqrtPriceX96), blockNumber: num(raw.blockNumber), blockHash: str(raw.blockHash), txHash: str(raw.txHash),
    logIndex: int(raw.logIndex), timestamp: int(raw.timestamp),
  };
  let trade;
  try {
    trade = hydrateV4SwapFromDecoded(row, venue, launch, launch.quoteAsset.decimals, launch.v4Hooks);
  } catch (error) {
    throw new Error(`Failed to apply V4 swap at tx ${row.txHash} log ${row.logIndex}: ${(error as Error).message}`, { cause: error });
  }
  if (!trade) return 'applied';
  await insertTrade(tx, {
    chainId: trade.chainId, tokenAddress: trade.tokenAddress, venueId: trade.venueId, blockNumber: trade.blockNumber,
    blockHash: trade.blockHash, txHash: trade.txHash, logIndex: trade.logIndex, timestamp: trade.timestamp, side: trade.side,
    tokenAmountRaw: trade.tokenAmountRaw.toString(), quoteAmountRaw: trade.quoteAmountRaw.toString(), activityKind: trade.activityKind,
    quoteAssetAddress: trade.quoteAssetAddress.toLowerCase(), sourceEvent: trade.sourceEvent, sourceLogId: null,
    priceNumeratorRaw: trade.priceNumeratorRaw?.toString() ?? null, priceDenominatorRaw: trade.priceDenominatorRaw?.toString() ?? null,
    traderAddress: trade.traderAddress,
  }, false, changes);
  return 'applied';
}

export interface ApplyPageInput {
  chainId: number;
  stream: Stream;
  lane: Lane;
  fence: bigint;
  limit: number;
  tables?: Partial<Record<Stream, string>>;
  prefetchedPage?: RawPage;
  cursor?: SyncCursor;
  includeV3?: boolean;
}
export interface ApplyPageResult { applied: number; unresolved: number; skipped: number; cursor: SyncCursor }

const TAIL_SEED_DEPTH = 500n;
const MAX_INT32 = 2_147_483_647;
const PREFETCH_IN_CHUNK = 500;

function isBeforeHistoryStart(cursor: SyncCursor, lane: Lane, fence: bigint): boolean {
  if (cursor.processedWatermark !== null || lane !== 'history') return false;
  const historyStart = historyStartBlockFromEnv();
  return historyStart !== null && historyStart > 0n && historyStart - 1n > fence;
}

function effectiveStartAfter(cursor: SyncCursor, lane: Lane, fence: bigint): CursorPosition {
  if (cursor.processedWatermark !== null) {
    // When processedWatermark is strictly ahead of the last applied event's block, every block up to
    // processedWatermark was already scanned with 0 new rows — start directly after processedWatermark
    // so Envio avoids scanning millions of empty blocks and tail/history share identical cache keys.
    return cursor.processedWatermark > cursor.position.blockNumber
      ? { blockNumber: cursor.processedWatermark, logIndex: MAX_INT32, rawId: '' }
      : cursor.position;
  }
  if (lane === 'tail') {
    return { blockNumber: fence > TAIL_SEED_DEPTH ? fence - TAIL_SEED_DEPTH : 0n, logIndex: -1, rawId: '' };
  }
  const historyStart = historyStartBlockFromEnv();
  if (historyStart !== null && historyStart > 0n) {
    return { blockNumber: historyStart - 1n, logIndex: MAX_INT32, rawId: '' };
  }
  return cursor.position;
}

interface OnDemandParents {
  v1Launches: Record<string, unknown>[];
  v2Launches: Record<string, unknown>[];
  v3Launches: Record<string, unknown>[];
  v2Lifecycles: Record<string, unknown>[];
  v4Initializes: Record<string, unknown>[];
}

// Bounded TTL in-memory negative caches prevent re-querying Envio Cloud for the same non-Pons V4 pools
// (~95% of RawV4Swap volume) or base currencies (ETH/WETH/USDC) on every single 1,000-row page.
const MAX_NEGATIVE_CACHE = 50_000;
const NEGATIVE_CACHE_TTL_MS = 5 * 60_000;
const knownNonPonsV4Pools = new Map<string, number>();
const knownNonPonsTokens = new Map<string, number>();

export function clearNonPonsCaches(): void {
  knownNonPonsV4Pools.clear();
  knownNonPonsTokens.clear();
}

function rememberNonPonsV4Pool(chainId: number, poolId: string, nowMs: number): void {
  if (knownNonPonsV4Pools.size >= MAX_NEGATIVE_CACHE) knownNonPonsV4Pools.clear();
  knownNonPonsV4Pools.set(`${chainId}:${poolId}`, nowMs + NEGATIVE_CACHE_TTL_MS);
}

function isKnownNonPonsV4Pool(chainId: number, poolId: string, nowMs: number): boolean {
  const key = `${chainId}:${poolId}`;
  const exp = knownNonPonsV4Pools.get(key);
  if (exp === undefined) return false;
  if (exp <= nowMs) {
    knownNonPonsV4Pools.delete(key);
    return false;
  }
  return true;
}

function rememberNonPonsToken(chainId: number, token: string, nowMs: number): void {
  if (knownNonPonsTokens.size >= MAX_NEGATIVE_CACHE) knownNonPonsTokens.clear();
  knownNonPonsTokens.set(`${chainId}:${token}`, nowMs + NEGATIVE_CACHE_TTL_MS);
}

function isKnownNonPonsToken(chainId: number, token: string, nowMs: number): boolean {
  const key = `${chainId}:${token}`;
  const exp = knownNonPonsTokens.get(key);
  if (exp === undefined) return false;
  if (exp <= nowMs) {
    knownNonPonsTokens.delete(key);
    return false;
  }
  return true;
}

async function selectExistingVenueRefs(appDb: Database, chainId: number, kind: VenueKind, refs: readonly string[]): Promise<Set<string>> {
  const known = new Set<string>();
  for (let i = 0; i < refs.length; i += PREFETCH_IN_CHUNK) {
    const found = await appDb.select({ ref: venues.ref }).from(venues)
      .where(and(eq(venues.chainId, chainId), eq(venues.kind, kind), inArray(venues.ref, refs.slice(i, i + PREFETCH_IN_CHUNK))));
    for (const r of found) known.add(r.ref.toLowerCase());
  }
  return known;
}

interface ExistingLaunchTokenSet {
  v2: Set<string>;
  v3: Set<string>;
  v3LaunchTxByToken: Map<string, string>;
}

async function selectExistingLaunchTokens(appDb: Database, chainId: number, tokens: readonly string[]): Promise<ExistingLaunchTokenSet> {
  const v2 = new Set<string>();
  const v3 = new Set<string>();
  const v3LaunchTxByToken = new Map<string, string>();
  for (let i = 0; i < tokens.length; i += PREFETCH_IN_CHUNK) {
    const found = await appDb.select({
      tokenAddress: launches.tokenAddress,
      protocolVersion: launches.protocolVersion,
      launchTxHash: launches.launchTxHash,
    }).from(launches)
      .where(and(
        eq(launches.chainId, chainId),
        inArray(launches.protocolVersion, ['v2', 'v3']),
        inArray(launches.tokenAddress, tokens.slice(i, i + PREFETCH_IN_CHUNK)),
      ));
    for (const r of found) {
      const addr = r.tokenAddress.toLowerCase();
      if (r.protocolVersion === 'v3') {
        v3.add(addr);
        v3LaunchTxByToken.set(addr, r.launchTxHash.toLowerCase());
      } else {
        v2.add(addr);
      }
    }
  }
  return { v2, v3, v3LaunchTxByToken };
}

async function selectGraduatedLaunchTxMap(appDb: Database, chainId: number, tokens: readonly string[]): Promise<Map<string, Set<string>>> {
  const graduated = new Map<string, Set<string>>();
  for (let i = 0; i < tokens.length; i += PREFETCH_IN_CHUNK) {
    const found = await appDb.select({
      tokenAddress: lifecycleTransitions.tokenAddress,
      txHash: lifecycleTransitions.txHash,
    }).from(lifecycleTransitions)
      .where(and(
        eq(lifecycleTransitions.chainId, chainId),
        eq(lifecycleTransitions.kind, 'graduated'),
        inArray(lifecycleTransitions.tokenAddress, tokens.slice(i, i + PREFETCH_IN_CHUNK)),
      ));
    for (const r of found) {
      const token = r.tokenAddress.toLowerCase();
      const txs = graduated.get(token) ?? new Set<string>();
      txs.add(r.txHash.toLowerCase());
      graduated.set(token, txs);
    }
  }
  return graduated;
}

async function selectLocalV4Initializes(appDb: Database, chainId: number, poolIds: readonly string[]): Promise<Map<string, Record<string, unknown>>> {
  const foundMap = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < poolIds.length; i += PREFETCH_IN_CHUNK) {
    const found = await appDb.select({
      poolId: poolCatalog.poolId,
      currency0: poolCatalog.currency0,
      currency1: poolCatalog.currency1,
      fee: poolCatalog.fee,
      tickSpacing: poolCatalog.tickSpacing,
      hooks: poolCatalog.hooks,
      blockNumber: poolCatalog.blockNumber,
      blockHash: poolCatalog.blockHash,
      txHash: poolCatalog.txHash,
      logIndex: poolCatalog.logIndex,
    }).from(poolCatalog).where(and(
      eq(poolCatalog.chainId, chainId),
      eq(poolCatalog.protocol, 'uniswap_v4'),
      inArray(poolCatalog.poolId, poolIds.slice(i, i + PREFETCH_IN_CHUNK)),
    ));
    for (const r of found) {
      foundMap.set(r.poolId.toLowerCase(), {
        poolId: r.poolId,
        currency0: r.currency0,
        currency1: r.currency1,
        fee: r.fee,
        tickSpacing: r.tickSpacing,
        hooks: r.hooks,
        blockNumber: r.blockNumber.toString(),
        blockHash: r.blockHash,
        txHash: r.txHash,
        logIndex: r.logIndex,
      });
    }
  }
  return foundMap;
}

/**
 * When windowed history (`ENVIO_HISTORY_START_BLOCK`) skips scanning dead historical launches from genesis,
 * any swap/lifecycle/initialize touching an active pre-window Pons token fetches ONLY its exact parent
 * rows on-demand from Envio BEFORE opening the app-DB transaction.
 */
async function prefetchMissingParents(
  envioPool: EnvioReadSource,
  appDb: Database,
  chainId: number,
  stream: Stream,
  lane: Lane,
  rows: readonly Record<string, unknown>[],
  tables: Record<Stream, string>,
  fence: bigint,
  includeV3 = false,
): Promise<OnDemandParents | null> {
  const historyStart = historyStartBlockFromEnv();
  if (rows.length === 0 || historyStart === null || indexedFromBlockFromEnv() !== null) return null;
  // On `history` lane, `v4-initialize` and `v4-swap` are strictly fenced by `v3-launch`'s confirmed
  // watermark via HISTORY_STREAM_PARENTS. When historyStart <= v3Factory.startBlock, zero pre-window
  // V3 launches can exist — every V3 launch up to fence is already in `launches` locally.
  const canHavePreWindowV3 = !(lane === 'history' && v3Factory && v3Factory.chainId === chainId && historyStart <= v3Factory.startBlock);
  const parents: OnDemandParents = { v1Launches: [], v2Launches: [], v3Launches: [], v2Lifecycles: [], v4Initializes: [] };
  const nowMs = Date.now();
  const safeCacheBlock = fence > TAIL_SEED_DEPTH ? fence - TAIL_SEED_DEPTH : 0n;
  if (stream === 'v1-swap') {
    const pools = [...new Set(rows.map((r) => String(r.poolAddress).toLowerCase()))];
    const known = await selectExistingVenueRefs(appDb, chainId, 'v3_pool', pools);
    const missing = pools.filter((p) => !known.has(p));
    if (missing.length > 0) {
      parents.v1Launches = await readRawRowsByFieldValues(envioPool, tables['v1-launch'], chainId, 'poolAddress', missing);
    }
    return parents;
  }
  if (stream === 'v2-curve' || stream === 'v2-buyback') {
    const curves = [...new Set(rows.map((r) => String(r.curveAddress).toLowerCase()))];
    const known = await selectExistingVenueRefs(appDb, chainId, 'curve', curves);
    const missing = curves.filter((c) => !known.has(c));
    if (missing.length > 0) {
      parents.v2Launches = await readRawRowsByFieldValues(envioPool, tables['v2-launch'], chainId, 'curveAddress', missing);
      const tokens = [...new Set(parents.v2Launches.map((r) => String(r.tokenAddress).toLowerCase()))];
      if (tokens.length > 0) {
        parents.v2Lifecycles = await readRawRowsByFieldValues(envioPool, tables['v2-lifecycle'], chainId, 'tokenAddress', tokens);
      }
    }
    return parents;
  }
  if (stream === 'v2-lifecycle') {
    const tokens = [...new Set(rows.map((r) => String(r.tokenAddress).toLowerCase()))];
    const known = await selectExistingLaunchTokens(appDb, chainId, tokens);
    const missing = tokens.filter((t) => !known.v2.has(t) && !known.v3.has(t));
    if (missing.length > 0) {
      parents.v2Launches = await readRawRowsByFieldValues(envioPool, tables['v2-launch'], chainId, 'tokenAddress', missing);
    }
    return parents;
  }
  if (stream === 'v4-initialize') {
    const maxBlockByCurrency = new Map<string, bigint>();
    for (const r of rows) {
      const blk = BigInt(String(r.blockNumber));
      for (const c of [String(r.currency0).toLowerCase(), String(r.currency1).toLowerCase()]) {
        const prev = maxBlockByCurrency.get(c);
        if (prev === undefined || blk > prev) maxBlockByCurrency.set(c, blk);
      }
    }
    const currencies = [...maxBlockByCurrency.keys()].filter((c) => !isKnownNonPonsToken(chainId, c, nowMs));
    if (currencies.length === 0) return parents;
    const known = await selectExistingLaunchTokens(appDb, chainId, currencies);
    const missing = currencies.filter((c) => !known.v2.has(c) && !known.v3.has(c));
    const foundV2Tokens = new Set<string>();
    const foundV3Tokens = new Set<string>();
    if (missing.length > 0) {
      parents.v2Launches = await readRawRowsByFieldValues(envioPool, tables['v2-launch'], chainId, 'tokenAddress', missing);
      for (const r of parents.v2Launches) foundV2Tokens.add(String(r.tokenAddress).toLowerCase());
      if (includeV3 && canHavePreWindowV3) {
        const missingAfterV2 = missing.filter((t) => !foundV2Tokens.has(t));
        if (missingAfterV2.length > 0) {
          parents.v3Launches = await readRawRowsByFieldValues(envioPool, tables['v3-launch'], chainId, 'tokenAddress', missingAfterV2);
          for (const r of parents.v3Launches) foundV3Tokens.add(String(r.tokenAddress).toLowerCase());
        }
      }
      for (const token of missing) {
        if (!foundV2Tokens.has(token) && !foundV3Tokens.has(token) && (maxBlockByCurrency.get(token) ?? fence) <= safeCacheBlock) {
          rememberNonPonsToken(chainId, token, nowMs);
        }
      }
    }
    // Check graduation lifecycle ONLY for V2 tokens (V3 instant launches have no v2-lifecycle events).
    const allV2Tokens = [...new Set([...known.v2, ...foundV2Tokens])];
    if (allV2Tokens.length > 0) {
      const graduated = await selectGraduatedLaunchTxMap(appDb, chainId, allV2Tokens);
      const needingLifecycle = allV2Tokens.filter((t) => !graduated.has(t));
      if (needingLifecycle.length > 0) {
        parents.v2Lifecycles = await readRawRowsByFieldValues(envioPool, tables['v2-lifecycle'], chainId, 'tokenAddress', needingLifecycle);
      }
    }
    return parents;
  }
  if (stream === 'v4-swap') {
    const poolIds = [...new Set(rows.map((r) => String(r.poolId).toLowerCase()))]
      .filter((p) => !isKnownNonPonsV4Pool(chainId, p, nowMs));
    if (poolIds.length === 0) return parents;
    const known = await selectExistingVenueRefs(appDb, chainId, 'v4_pool', poolIds);
    const missingPoolIds = poolIds.filter((p) => !known.has(p));
    if (missingPoolIds.length > 0) {
      // Check local pool_catalog first (indexed <1ms PG query) before hitting Envio Cloud RawV4Initialize (multi-second scan).
      const localInits = await selectLocalV4Initializes(appDb, chainId, missingPoolIds);
      const uncachedPoolIds = missingPoolIds.filter((p) => !localInits.has(p));
      const remoteInits = uncachedPoolIds.length > 0
        ? await readRawRowsByFieldValues(envioPool, tables['v4-initialize'], chainId, 'poolId', uncachedPoolIds)
        : [];
      const inits = [...localInits.values(), ...remoteInits];
      // Track latest init block per currency so non-Pons tokens are only negative-cached when safely outside the reorg window.
      const maxBlockByCurrency = new Map<string, bigint>();
      for (const init of inits) {
        const blk = BigInt(String(init.blockNumber));
        for (const c of [String(init.currency0).toLowerCase(), String(init.currency1).toLowerCase()]) {
          const prev = maxBlockByCurrency.get(c);
          if (prev === undefined || blk > prev) maxBlockByCurrency.set(c, blk);
        }
      }
      const currencies = [...maxBlockByCurrency.keys()];
      const knownTokens = currencies.length > 0
        ? await selectExistingLaunchTokens(appDb, chainId, currencies)
        : { v2: new Set<string>(), v3: new Set<string>(), v3LaunchTxByToken: new Map<string, string>() };
      const missingTokens: string[] = [];
      for (const c of currencies) {
        if (knownTokens.v2.has(c) || knownTokens.v3.has(c) || isKnownNonPonsToken(chainId, c, nowMs)) continue;
        missingTokens.push(c);
      }
      const foundV2Tokens = new Set<string>();
      const foundV3Tokens = new Set<string>();
      const v3LaunchTxByToken = new Map<string, string>(knownTokens.v3LaunchTxByToken);
      if (missingTokens.length > 0) {
        parents.v2Launches = await readRawRowsByFieldValues(envioPool, tables['v2-launch'], chainId, 'tokenAddress', missingTokens);
        for (const r of parents.v2Launches) foundV2Tokens.add(String(r.tokenAddress).toLowerCase());
        if (includeV3 && canHavePreWindowV3) {
          const missingAfterV2 = missingTokens.filter((t) => !foundV2Tokens.has(t));
          if (missingAfterV2.length > 0) {
            parents.v3Launches = await readRawRowsByFieldValues(envioPool, tables['v3-launch'], chainId, 'tokenAddress', missingAfterV2);
            for (const r of parents.v3Launches) {
              const addr = String(r.tokenAddress).toLowerCase();
              foundV3Tokens.add(addr);
              v3LaunchTxByToken.set(addr, String(r.txHash).toLowerCase());
            }
          }
        }
        for (const token of missingTokens) {
          if (!foundV2Tokens.has(token) && !foundV3Tokens.has(token) && (maxBlockByCurrency.get(token) ?? fence) <= safeCacheBlock) {
            rememberNonPonsToken(chainId, token, nowMs);
          }
        }
      }
      const allV2Tokens = [...new Set([...knownTokens.v2, ...foundV2Tokens])];
      const graduatedTxByToken = allV2Tokens.length > 0
        ? await selectGraduatedLaunchTxMap(appDb, chainId, allV2Tokens)
        : new Map<string, Set<string>>();
      if (allV2Tokens.length > 0) {
        const needingLifecycle = allV2Tokens.filter((t) => !graduatedTxByToken.has(t));
        if (needingLifecycle.length > 0) {
          parents.v2Lifecycles = await readRawRowsByFieldValues(envioPool, tables['v2-lifecycle'], chainId, 'tokenAddress', needingLifecycle);
          for (const lc of parents.v2Lifecycles) {
            if (String(lc.kind) === 'graduated') {
              const token = String(lc.tokenAddress).toLowerCase();
              const txs = graduatedTxByToken.get(token) ?? new Set<string>();
              txs.add(String(lc.txHash).toLowerCase());
              graduatedTxByToken.set(token, txs);
            }
          }
        }
      }
      // Only pass Pons-relevant V4 initializes into the DB transaction; negative-cache verified non-Pons V4 pools
      // (both unrelated pairs and third-party/secondary pools of already-graduated V2 or launched V3 Pons tokens)
      // when safely past the reorg window.
      for (const init of inits) {
        const c0 = String(init.currency0).toLowerCase();
        const c1 = String(init.currency1).toLowerCase();
        const initBlock = BigInt(String(init.blockNumber));
        const initTx = String(init.txHash).toLowerCase();
        const poolId = String(init.poolId).toLowerCase();
        const c0IsV2 = knownTokens.v2.has(c0) || foundV2Tokens.has(c0);
        const c1IsV2 = knownTokens.v2.has(c1) || foundV2Tokens.has(c1);
        const c0IsV3 = knownTokens.v3.has(c0) || foundV3Tokens.has(c0);
        const c1IsV3 = knownTokens.v3.has(c1) || foundV3Tokens.has(c1);
        const c0IsPons = c0IsV2 || c0IsV3;
        const c1IsPons = c1IsV2 || c1IsV3;
        if (c0IsPons || c1IsPons) {
          const matchesOfficial =
            (c0IsV3 && v3LaunchTxByToken.get(c0) === initTx)
            || (c1IsV3 && v3LaunchTxByToken.get(c1) === initTx)
            || (c0IsV2 && (graduatedTxByToken.get(c0)?.has(initTx) ?? false))
            || (c1IsV2 && (graduatedTxByToken.get(c1)?.has(initTx) ?? false));
          if (matchesOfficial) {
            parents.v4Initializes.push(init);
          } else {
            // Every Pons side already has its single official launch/graduation tx (distinct from `initTx`)
            // and this init is finalized: definitely a secondary non-Pons V4 pool — negative-cache it.
            const c0Resolved = !c0IsPons || c0IsV3 || graduatedTxByToken.has(c0);
            const c1Resolved = !c1IsPons || c1IsV3 || graduatedTxByToken.has(c1);
            if (c0Resolved && c1Resolved && initBlock <= safeCacheBlock) {
              rememberNonPonsV4Pool(chainId, poolId, nowMs);
            } else {
              parents.v4Initializes.push(init);
            }
          }
        } else if (initBlock <= safeCacheBlock) {
          rememberNonPonsV4Pool(chainId, poolId, nowMs);
        }
      }
    }
    return parents;
  }
  return null;
}

/**
 * Reads and applies exactly one bounded page of one Envio raw stream, in one app-DB transaction with
 * its cursor advance. No RPC calls: a new launch's name/symbol/decimals (and V1 graduation, and an
 * unresolved V2 quote asset) are left null for the core-metadata enrichment job — see
 * be/src/launchpads/pons/coreMetadata.ts. A fresh `tail` cursor seeds near `fence - 500` blocks
 * instead of genesis (the `history` lane owns full backfill from the stream's true start). Downstream
 * rows whose launch/venue dependency isn't in the app DB yet are counted `unresolved`, durably queued
 * via unresolvedEvents.ts (retried independently of this stream's moving cursor), and left unapplied.
 */
export async function applyEnvioPage(envioPool: EnvioReadSource, appDb: Database, input: ApplyPageInput): Promise<ApplyPageResult> {
  const tables = { ...DEFAULT_STREAM_TABLES, ...input.tables };
  const key = { chainId: input.chainId, stream: input.stream, lane: input.lane };
  const cursor = input.cursor ?? await claimSyncCursor(appDb, key);
  // Skip without mutating cursor if Envio has not yet reached ENVIO_HISTORY_START_BLOCK.
  if (isBeforeHistoryStart(cursor, input.lane, input.fence)) {
    return { applied: 0, unresolved: 0, skipped: 0, cursor };
  }
  // Skip Envio round-trips when this stream/lane has already confirmed up to or past `fence`.
  if (cursor.processedWatermark !== null && cursor.processedWatermark >= input.fence) {
    return { applied: 0, unresolved: 0, skipped: 0, cursor };
  }
  const effectiveAfter = effectiveStartAfter(cursor, input.lane, input.fence);
  const page = input.prefetchedPage ?? await readRawPage(envioPool, {
    table: tables[input.stream], chainId: input.chainId, after: effectiveAfter, fence: input.fence, limit: input.limit,
  });
  // Empty-page fast path: skip transaction/notification/volume overhead when nothing arrived on this stream.
  if (page.rows.length === 0) {
    const pageFull = page.hasMore === true;
    const confirmedBlock = page.confirmedBlock !== undefined
      ? page.confirmedBlock
      : (pageFull && page.lastPosition
        ? (page.lastPosition.blockNumber > 0n ? page.lastPosition.blockNumber - 1n : 0n)
        : input.fence);
    const nextPosition = page.lastPosition ?? effectiveAfter;
    await advanceSyncCursor(appDb, key, nextPosition, confirmedBlock);
    return {
      applied: 0,
      unresolved: 0,
      skipped: 0,
      cursor: { ...cursor, position: nextPosition, processedWatermark: confirmedBlock, updatedAt: new Date() },
    };
  }
  const onDemandParents = await prefetchMissingParents(envioPool, appDb, input.chainId, input.stream, input.lane, page.rows, tables, input.fence, input.includeV3 === true);

  const newQuoteAssets: QuoteAssetToEnqueue[] = [];
  const changes: ChangeNotification[] = [];
  let applied = 0;
  let unresolved = 0;
  let skipped = 0;
  await appDb.transaction(async (tx) => {
    if (onDemandParents) {
      for (const raw of onDemandParents.v1Launches) await applyV1Launch(tx, input.chainId, raw, newQuoteAssets, changes);
      for (const raw of onDemandParents.v2Launches) await applyV2Launch(tx, input.chainId, raw, newQuoteAssets, changes);
      for (const raw of onDemandParents.v3Launches) await applyV3Launch(tx, input.chainId, raw, newQuoteAssets, changes);
      for (const raw of onDemandParents.v2Lifecycles) await applyV2Lifecycle(tx, input.chainId, raw, changes);
      for (const raw of onDemandParents.v4Initializes) await applyV4Initialize(tx, input.chainId, raw, changes, input.includeV3 === true);
    }
    const isTradeStream = input.stream === 'v1-swap' || input.stream === 'v2-curve' || input.stream === 'v2-buyback' || input.stream === 'v4-swap';
    openTradeScope(tx, isTradeStream);
    for (const raw of page.rows) {
      const outcome = await applyRow(tx, input.chainId, input.stream, raw, newQuoteAssets, changes, input.includeV3 === true);
      if (outcome === 'applied') applied += 1;
      else if (outcome === 'skipped') skipped += 1;
      else if (outcome === 'unresolved') {
        unresolved += 1;
        await enqueueUnresolvedEvent(tx, {
          chainId: input.chainId, stream: input.stream, rawId: String(raw.id), reason: 'dependency_missing',
          blockNumber: BigInt(String(raw.blockNumber)),
        });
      }
    }
    // A page cut short by its own limit has not actually drained everything up to the fence — only
    // up to (but not including) the last row's block, since more rows may share that exact block
    // number beyond what this page read. Claiming the fence here would let coverage lie about
    // history it never actually applied (final review, Critical 3/Important 4).
    const pageFull = page.hasMore ?? (page.rows.length >= input.limit);
    const confirmedBlock = page.confirmedBlock !== undefined
      ? page.confirmedBlock
      : (pageFull && page.lastPosition
        ? (page.lastPosition.blockNumber > 0n ? page.lastPosition.blockNumber - 1n : 0n)
        : input.fence);
    await flushPendingTrades(tx, changes);
    await advanceSyncCursor(tx, key, page.lastPosition ?? effectiveAfter, confirmedBlock);
    const volumeKeys = launchKeysFromChanges(changes).sort((a, b) => a.chainId - b.chainId || a.tokenAddress.localeCompare(b.tokenAddress));
    await invalidateLaunchVolume(tx, volumeKeys, new Date());
    // Inside the same transaction so delivery to a LISTEN-ing session only happens after commit.
    await notifyChanged(tx, changes);
  });
  for (const asset of newQuoteAssets) {
    await enqueueFeedResolutionJob(appDb.$client, asset.chainId, asset.quoteAssetAddress)
      .catch(() => { /* best-effort; a later launch sharing the same quote asset will enqueue again */ });
  }
  const next = await claimSyncCursor(appDb, key);
  return { applied, unresolved, skipped, cursor: next };
}

export function isBeforeIndexedWindow(blockNumber: unknown, indexedFrom: bigint | null = indexedFromBlockFromEnv()): boolean {
  return indexedFrom !== null && BigInt(String(blockNumber)) < indexedFrom;
}

async function applyRow(
  tx: DbOrTx, chainId: number, stream: Stream, raw: Record<string, unknown>,
  newQuoteAssets: QuoteAssetToEnqueue[], changes: ChangeNotification[], includeV3 = false,
): Promise<ApplyOutcome> {
  // Only launches created from the indexed window's first block on belong in this database. Envio's handlers already withhold the rest;
  // this keeps the rule true when the app is pointed at an Envio database that holds older rows.
  if ((stream === 'v1-launch' || stream === 'v2-launch' || stream === 'v3-launch') && isBeforeIndexedWindow(raw.blockNumber)) return 'skipped';
  switch (stream) {
    case 'v1-launch': return applyV1Launch(tx, chainId, raw, newQuoteAssets, changes);
    case 'v1-swap': return applyV1Swap(tx, chainId, raw, changes);
    case 'v2-launch': return applyV2Launch(tx, chainId, raw, newQuoteAssets, changes);
    case 'v2-curve': return applyV2Curve(tx, chainId, raw, changes);
    case 'v2-buyback': return applyV2Buyback(tx, chainId, raw, changes);
    case 'v2-lifecycle': return applyV2Lifecycle(tx, chainId, raw, changes);
    case 'v3-launch': return applyV3Launch(tx, chainId, raw, newQuoteAssets, changes);
    case 'v4-initialize': return applyV4Initialize(tx, chainId, raw, changes, includeV3);
    case 'v4-swap': return applyV4Swap(tx, chainId, raw, changes);
  }
}

export type LiveStream = 'v1-swap' | 'v2-curve' | 'v2-buyback' | 'v4-swap';
export interface LiveEntry { stream: LiveStream; raw: Record<string, unknown> }
export interface ApplyLiveResult { applied: number; unresolved: number; skipped: number; outcomes: readonly ApplyOutcome[] }

/**
 * Applies raw rows that did not come from an Envio page (the WebSocket fast lane builds them in Envio's own raw shape) with exactly
 * the hydration `applyEnvioPage` uses. One transaction: rows in the given order, then the launch volume jobs are invalidated and
 * `trade.created` is announced, so delivery happens after commit. A row whose launch or venue is not in the database yet is only
 * reported `unresolved` — not queued, since Envio delivers every event itself.
 */
export async function applyLiveRows(appDb: Database, chainId: number, entries: readonly LiveEntry[]): Promise<ApplyLiveResult> {
  const changes: ChangeNotification[] = [];
  const newQuoteAssets: QuoteAssetToEnqueue[] = [];
  const outcomes: ApplyOutcome[] = [];
  await appDb.transaction(async (tx) => {
    openTradeScope(tx);
    for (const entry of entries) outcomes.push(await applyRow(tx, chainId, entry.stream, entry.raw, newQuoteAssets, changes));
    await flushPendingTrades(tx, changes);
    await invalidateLaunchVolume(tx, launchKeysFromChanges(changes), new Date());
    await notifyChanged(tx, changes.map((change) => ({ ...change, via: 'fast' as const })));
  });
  const count = (outcome: ApplyOutcome) => outcomes.filter((value) => value === outcome).length;
  return { applied: count('applied'), unresolved: count('unresolved'), skipped: count('skipped'), outcomes };
}

export interface RetryUnresolvedInput {
  chainId: number;
  stream: Stream;
  limit: number;
  tables?: Partial<Record<Stream, string>>;
  now?: Date;
  includeV3?: boolean;
}

/**
 * Re-attempts due unresolved events for one stream, independent of that stream's raw-read cursor
 * (which already moved past them). Each row is re-fetched by its Envio `id` and re-applied in its own
 * transaction, so one row's failure cannot block another's resolution. Returns the number resolved
 * (applied or now irrelevant) — the rest are rescheduled with backoff by settleUnresolvedEvent.
 */
export async function retryUnresolvedEvents(envioPool: EnvioReadSource, appDb: Database, input: RetryUnresolvedInput): Promise<number> {
  const tables = { ...DEFAULT_STREAM_TABLES, ...input.tables };
  const now = input.now ?? new Date();
  const claims = await claimDueUnresolvedEvents(appDb, input.chainId, input.stream, now, input.limit);
  if (claims.length === 0) return 0;
  // Batch-fetch all claimed raw rows in 1-2 queries instead of N serial WAN round-trips (prevents HTTP 429 storms).
  const rawById = await readRawRowsByIds(envioPool, tables[input.stream], claims.map((claim) => claim.rawId));
  let resolved = 0;
  for (const claim of claims) {
    const raw = rawById.get(claim.rawId);
    if (!raw) {
      // The raw row itself is gone (an upstream reorg replaced it) — nothing left to retry.
      await appDb.transaction((tx) => settleUnresolvedEvent(tx, claim, true, now, claim.retryCount));
      resolved += 1;
      continue;
    }
    const newQuoteAssets: QuoteAssetToEnqueue[] = [];
    const changes: ChangeNotification[] = [];
    let outcome: ApplyOutcome = 'unresolved';
    await appDb.transaction(async (tx) => {
      outcome = await applyRow(tx, input.chainId, input.stream, raw, newQuoteAssets, changes, input.includeV3 === true);
      await settleUnresolvedEvent(tx, claim, outcome !== 'unresolved', now, claim.retryCount);
      await invalidateLaunchVolume(tx, launchKeysFromChanges(changes), now);
      await notifyChanged(tx, changes);
    });
    for (const asset of newQuoteAssets) {
      await enqueueFeedResolutionJob(appDb.$client, asset.chainId, asset.quoteAssetAddress).catch(() => { /* best-effort */ });
    }
    if (outcome !== 'unresolved') resolved += 1;
  }
  return resolved;
}

/**
 * The minimum contiguous block actually applied across `streams` for one `lane` — never just the
 * raw-read cursor's position, since a stream's cursor advances past an unresolved row without
 * applying it (Task 3). A stream with an unresolved event at block B can never confirm past B - 1,
 * even if its cursor has since read far beyond it. Returns null if any required stream has never
 * been synced at all — coverage must stay incomplete, not silently report block 0.
 */
export async function confirmedSourceBlock(appDb: DbOrTx, chainId: number, streams: readonly Stream[], lane: Lane): Promise<bigint | null> {
  let min: bigint | null = null;
  for (const stream of streams) {
    const cursor = await claimSyncCursor(appDb, { chainId, stream, lane });
    if (cursor.processedWatermark === null) return null;
    let confirmed = cursor.processedWatermark;
    const earliestGap = await earliestUnresolvedBlock(appDb, chainId, stream);
    if (earliestGap !== null && earliestGap - 1n < confirmed) confirmed = earliestGap - 1n;
    if (confirmed < 0n) confirmed = 0n;
    if (min === null || confirmed < min) min = confirmed;
  }
  return min;
}

/**
 * Same semantics as confirmedSourceBlock, but a pure read against a raw `Pool` with no claim/insert
 * side effect — for the coverage API's GET path, which must never create a cursor row as a side
 * effect of being polled. A stream with no cursor row yet is "never synced", same as a null watermark.
 */
export async function readConfirmedSourceBlock(pool: Pool, chainId: number, streams: readonly Stream[], lane: Lane): Promise<bigint | null> {
  if (streams.length === 0) return null;
  const [cursorResult, gapResult] = await Promise.all([
    pool.query(
      `SELECT stream, block_number, processed_watermark FROM envio_sync_cursors WHERE chain_id = $1 AND lane = $2 AND stream = ANY($3::text[])`,
      [chainId, lane, streams],
    ),
    pool.query(
      `SELECT stream, min(block_number) AS earliest FROM unresolved_events WHERE chain_id = $1 AND stream = ANY($2::text[]) GROUP BY stream`,
      [chainId, streams],
    ),
  ]);
  const cursorByStream = new Map((cursorResult.rows as { stream: string; block_number: string; processed_watermark: string | null }[])
    .map((row) => [row.stream, row]));
  const gapByStream = new Map((gapResult.rows as { stream: string; earliest: string }[]).map((row) => [row.stream, BigInt(row.earliest)]));
  let min: bigint | null = null;
  for (const stream of streams) {
    const cursor = cursorByStream.get(stream);
    if (!cursor || cursor.processed_watermark === null) return null;
    let confirmed = BigInt(cursor.processed_watermark);
    const earliestGap = gapByStream.get(stream);
    if (earliestGap !== undefined && earliestGap - 1n < confirmed) confirmed = earliestGap - 1n;
    if (confirmed < 0n) confirmed = 0n;
    if (min === null || confirmed < min) min = confirmed;
  }
  return min;
}

// Advances `sources.confirmed_to_block` from the history lane's own confirmed watermark (the only
// lane that proves genesis-to-head completeness — the tail lane only ever covers a recent window).
// Without this, the API's existing per-launch coverage/backfilling status (launchCoverageSql in
// store.ts) and officialVolume24h stay frozen forever once the incremental path is live, since
// nothing else ever touches these rows for it (final review, Critical 3 — the V4-pool source row
// applyV4Initialize inserts is written once at open time and never advanced again). GREATEST
// guards against ever moving a source backward across cycles.
// Only a source whose completeness flips (confirmed crosses the head in either direction) changes any
// launch's cached volume; routine progress without a flip does not enqueue recomputation.
async function applySourceCoverageUpdate(
  tx: DbOrTx,
  idOrPrefix: { id: string } | { prefix: string },
  confirmed: bigint,
  headBlock: bigint,
  chainId?: number,
): Promise<string[]> {
  const idMatch = 'id' in idOrPrefix ? sql`id = ${idOrPrefix.id}` : sql`id LIKE ${idOrPrefix.prefix}`;
  const target = chainId !== undefined ? sql`chain_id = ${chainId} AND ${idMatch}` : idMatch;
  const toleratedHead = (headBlock > COVERAGE_HEAD_TOLERANCE_BLOCKS
    ? headBlock - COVERAGE_HEAD_TOLERANCE_BLOCKS : 0n).toString();
  const confirmedText = confirmed.toString();
  const result = await tx.execute(sql`
    WITH before AS (
      SELECT id, status, confirmed_to_block, scanned_to_block
      FROM sources
      WHERE ${target}
        AND (
          confirmed_to_block < ${confirmedText}::bigint
          OR scanned_to_block < ${confirmedText}::bigint
          OR status <> CASE WHEN GREATEST(confirmed_to_block, ${confirmedText}::bigint) >= ${toleratedHead}::bigint
            THEN 'caught_up' ELSE 'backfilling' END
        )
    ),
    updated AS (
      UPDATE sources s SET
        confirmed_to_block = GREATEST(s.confirmed_to_block, ${confirmedText}::bigint),
        scanned_to_block = GREATEST(s.scanned_to_block, ${confirmedText}::bigint),
        status = CASE WHEN GREATEST(s.confirmed_to_block, ${confirmedText}::bigint) >= ${toleratedHead}::bigint
          THEN 'caught_up' ELSE 'backfilling' END
      FROM before WHERE s.id = before.id
      RETURNING s.id, s.status
    )
    SELECT updated.id FROM updated JOIN before ON before.id = updated.id
    WHERE before.status <> updated.status`);
  return (result as unknown as { rows: { id: string }[] }).rows.map((row) => row.id);
}

export async function advanceSourceCoverage(
  db: DbOrTx,
  idOrPrefix: { id: string } | { prefix: string },
  confirmed: bigint,
  headBlock: bigint,
  chainId?: number,
): Promise<void> {
  await db.transaction(async (tx) => {
    const flipped = await applySourceCoverageUpdate(tx, idOrPrefix, confirmed, headBlock, chainId);
    if (flipped.length > 0) await invalidateForCoverageChange(tx, flipped);
  });
}

export async function syncSourceCoverage(appDb: Database, chainId: number, headBlock: bigint, includeV3 = false): Promise<void> {
  const activeStreams = streamsFor(includeV3);
  // Batch-read all history-lane cursors and earliest unresolved gaps once (2 queries instead of ~24 per 250ms tick).
  const [cursorResult, gapResult] = await Promise.all([
    appDb.$client.query(
      `SELECT stream, processed_watermark FROM envio_sync_cursors WHERE chain_id = $1 AND lane = 'history' AND stream = ANY($2::text[])`,
      [chainId, activeStreams],
    ),
    appDb.$client.query(
      `SELECT stream, min(block_number) AS earliest FROM unresolved_events WHERE chain_id = $1 AND stream = ANY($2::text[]) GROUP BY stream`,
      [chainId, activeStreams],
    ),
  ]);
  const watermarkByStream = new Map<string, bigint>();
  for (const row of cursorResult.rows as { stream: string; processed_watermark: string | null }[]) {
    if (row.processed_watermark !== null) watermarkByStream.set(row.stream, BigInt(row.processed_watermark));
  }
  const gapByStream = new Map<string, bigint>();
  for (const row of gapResult.rows as { stream: string; earliest: string }[]) {
    gapByStream.set(row.stream, BigInt(row.earliest));
  }
  const confirmedFor = (streams: readonly Stream[]): bigint | null => {
    let min: bigint | null = null;
    for (const stream of streams) {
      const wm = watermarkByStream.get(stream);
      if (wm === undefined) return null;
      const gap = gapByStream.get(stream);
      let confirmed = gap !== undefined && gap - 1n < wm ? gap - 1n : wm;
      if (confirmed < 0n) confirmed = 0n;
      if (min === null || confirmed < min) min = confirmed;
    }
    return min;
  };
  const updates: { target: { id: string } | { prefix: string }; confirmed: bigint }[] = [];
  const v1Confirmed = confirmedFor(['v1-launch', 'v1-swap']);
  if (v1Confirmed !== null) {
    for (const factory of v1Factories) {
      if (factory.chainId !== chainId) continue;
      for (const id of [factory.id, `${factory.id}-trades`]) {
        updates.push({ target: { id }, confirmed: v1Confirmed });
      }
    }
  }
  if (v2Factory.chainId === chainId) {
    const v2LaunchConfirmed = confirmedFor(['v2-launch']);
    if (v2LaunchConfirmed !== null) updates.push({ target: { id: v2Factory.id }, confirmed: v2LaunchConfirmed });
    const v2TradeConfirmed = confirmedFor(['v2-launch', 'v2-curve', 'v2-buyback']);
    if (v2TradeConfirmed !== null) updates.push({ target: { id: 'pons-v2-curve' }, confirmed: v2TradeConfirmed });
    const v2LifecycleConfirmed = confirmedFor(['v2-launch', 'v2-lifecycle']);
    if (v2LifecycleConfirmed !== null) updates.push({ target: { id: 'pons-v2-lifecycle' }, confirmed: v2LifecycleConfirmed });
    const v4Confirmed = confirmedFor(['v2-launch', 'v2-lifecycle', 'v4-initialize', 'v4-swap']);
    if (v4Confirmed !== null) updates.push({ target: { prefix: 'pons-v2-v4:%' }, confirmed: v4Confirmed });
  }
  if (includeV3 && v3Factory.chainId === chainId) {
    const v3LaunchConfirmed = confirmedFor(['v3-launch']);
    if (v3LaunchConfirmed !== null) updates.push({ target: { id: v3Factory.id }, confirmed: v3LaunchConfirmed });
    const v3V4Confirmed = confirmedFor(['v3-launch', 'v4-initialize', 'v4-swap']);
    if (v3V4Confirmed !== null) updates.push({ target: { prefix: 'pons-v3-v4:%' }, confirmed: v3V4Confirmed });
  }
  if (updates.length === 0) return;
  // Run all source coverage updates in ONE single transaction and deduplicate flipped source IDs so a
  // coverage transition invalidates affected launches ONCE instead of 10x sequentially.
  await appDb.transaction(async (tx) => {
    const flipped = new Set<string>();
    for (const entry of updates) {
      for (const id of await applySourceCoverageUpdate(tx, entry.target, entry.confirmed, headBlock, chainId)) {
        flipped.add(id);
      }
    }
    if (flipped.size > 0) await invalidateForCoverageChange(tx, [...flipped]);
  });
}

// V1/V4 swap prices (sourceEvent 'Swap') are left null only because the launch's decimals were
// unknown at insert time (minimal-launch-first design) — the underlying on-chain price was always
// real, just withheld. Curve/buyback trades are null by design regardless of decimals (unrelated;
// excluded by the sourceEvent filter) and must never be touched here. `trades` doesn't keep Envio's
// raw sqrtPriceX96, so this goes back to Envio's own raw row (by chainId/txHash/logIndex) to recompute
// the exact same pool-price formula hydrateV1SwapFromDecoded/hydrateV4SwapFromDecoded use — never an
// approximation from tokenAmountRaw/quoteAmountRaw, which is the trade's execution ratio, not the
// pool's price (final review, Critical 2).
export async function repriceNullPricedTradesBatch(
  envioPool: EnvioReadSource, db: DbOrTx, launchList: readonly Launch[], tablesOverride: Partial<Record<Stream, string>> = {},
): Promise<number> {
  const valid = launchList.filter((launch) =>
    launch.tokenDecimals !== null && launch.quoteAsset.decimals !== null
    && Number.isInteger(launch.tokenDecimals) && launch.tokenDecimals >= 0 && launch.tokenDecimals <= 36
    && Number.isInteger(launch.quoteAsset.decimals) && launch.quoteAsset.decimals >= 0 && launch.quoteAsset.decimals <= 36);
  if (valid.length === 0) return 0;
  const tableByStream = { ...DEFAULT_STREAM_TABLES, ...tablesOverride };
  const byChain = new Map<number, Map<string, Launch>>();
  for (const launch of valid) {
    let map = byChain.get(launch.chainId);
    if (!map) { map = new Map(); byChain.set(launch.chainId, map); }
    map.set(launch.tokenAddress.toLowerCase(), launch);
  }
  const q192 = 2n ** 192n;
  const REPRICE_CHUNK = 2_000;
  let totalUpdated = 0;

  for (const [chainId, launchByToken] of byChain) {
    const tokenAddresses = [...launchByToken.keys()];
    const rows: { trade: typeof trades.$inferSelect; venueKind: string }[] = [];
    for (let i = 0; i < tokenAddresses.length; i += 500) {
      const batch = await db.select({ trade: trades, venueKind: venues.kind }).from(trades)
        .innerJoin(venues, eq(trades.venueId, venues.id))
        .where(and(eq(trades.chainId, chainId), inArray(trades.tokenAddress, tokenAddresses.slice(i, i + 500)),
          inArray(trades.sourceEvent, ['Swap', 'CurveBuy', 'CurveSell']),
          or(isNull(trades.priceNumeratorRaw), isNull(trades.priceDenominatorRaw))));
      rows.push(...batch);
    }
    if (rows.length === 0) continue;

    // Batch-read Envio raw swaps per table across the ENTIRE batch (1 PK lookup per 500 trades instead of N per launch).
    const swapRows = rows.filter(({ trade }) => trade.sourceEvent === 'Swap');
    const byTable = new Map<string, { txHash: string; logIndex: number; blockHash?: string }[]>();
    for (const { trade, venueKind } of swapRows) {
      const table = venueKind === 'v3_pool' ? tableByStream['v1-swap'] : tableByStream['v4-swap'];
      const list = byTable.get(table) ?? [];
      list.push({ txHash: trade.txHash, logIndex: trade.logIndex, blockHash: trade.blockHash });
      byTable.set(table, list);
    }
    const rawByKey = new Map<string, Record<string, unknown>>();
    await Promise.all([...byTable.entries()].map(async ([table, keys]) => {
      for (let i = 0; i < keys.length; i += REPRICE_CHUNK) {
        const batch = await readRawRowsByTxLogBatch(envioPool, table, chainId, keys.slice(i, i + REPRICE_CHUNK));
        for (const [k, v] of batch) rawByKey.set(k, v);
      }
    }));

    const updates: { txHash: string; logIndex: number; num: string; den: string }[] = [];
    for (const { trade } of rows) {
      const launch = launchByToken.get(trade.tokenAddress.toLowerCase());
      if (!launch || launch.tokenDecimals === null || launch.quoteAsset.decimals === null) continue;
      const decimalScale = 10n ** BigInt(launch.tokenDecimals);
      const quoteScale = 10n ** BigInt(launch.quoteAsset.decimals);
      if (trade.sourceEvent === 'CurveBuy' || trade.sourceEvent === 'CurveSell') {
        const quoteRaw = BigInt(trade.quoteAmountRaw);
        const tokenRaw = BigInt(trade.tokenAmountRaw);
        if (quoteRaw <= 0n || tokenRaw <= 0n) continue;
        updates.push({
          txHash: trade.txHash,
          logIndex: trade.logIndex,
          num: (quoteRaw * decimalScale).toString(),
          den: (tokenRaw * quoteScale).toString(),
        });
        continue;
      }
      const raw = rawByKey.get(`${trade.txHash.toLowerCase()}:${trade.logIndex}`);
      if (!raw) continue; // a reorg replaced/removed the raw row since this trade was recorded
      const sqrtPriceX96 = BigInt(String(raw.sqrtPriceX96));
      if (sqrtPriceX96 <= 0n) continue;
      const tokenIsBase = launch.tokenAddress.toLowerCase() < launch.quoteAsset.address.toLowerCase();
      const sqrtSquared = sqrtPriceX96 * sqrtPriceX96;
      const priceNumeratorRaw = tokenIsBase ? sqrtSquared * decimalScale : q192 * decimalScale;
      const priceDenominatorRaw = tokenIsBase ? q192 * quoteScale : sqrtSquared * quoteScale;
      updates.push({ txHash: trade.txHash, logIndex: trade.logIndex, num: priceNumeratorRaw.toString(), den: priceDenominatorRaw.toString() });
    }
    if (updates.length === 0) continue;
    // Chunked unnest UPDATE (<= 8,001 bind params per 2,000-row chunk, well under PostgreSQL's 65,535 param ceiling).
    for (let i = 0; i < updates.length; i += REPRICE_CHUNK) {
      const chunk = updates.slice(i, i + REPRICE_CHUNK);
      const updated = await db.execute(sql`UPDATE trades t
        SET price_numerator_raw = u.num, price_denominator_raw = u.den
        FROM unnest(
          ${sql`ARRAY[${sql.join(chunk.map((u) => sql`${u.txHash}`), sql`, `)}]::text[]`},
          ${sql`ARRAY[${sql.join(chunk.map((u) => sql`${u.logIndex}`), sql`, `)}]::int[]`},
          ${sql`ARRAY[${sql.join(chunk.map((u) => sql`${u.num}`), sql`, `)}]::text[]`},
          ${sql`ARRAY[${sql.join(chunk.map((u) => sql`${u.den}`), sql`, `)}]::text[]`}
        ) AS u(tx_hash, log_index, num, den)
        WHERE t.chain_id = ${chainId} AND t.tx_hash = u.tx_hash AND t.log_index = u.log_index`);
      totalUpdated += Number((updated as { rowCount?: number }).rowCount ?? chunk.length);
    }
  }
  return totalUpdated;
}

export async function repriceNullPricedTrades(
  envioPool: EnvioReadSource, db: DbOrTx, launch: Launch, tablesOverride: Partial<Record<Stream, string>> = {},
): Promise<number> {
  return repriceNullPricedTradesBatch(envioPool, db, [launch], tablesOverride);
}

export interface SyncReport {
  lane: Lane;
  fence: bigint;
  results: Partial<Record<Stream, { applied: number; unresolved: number; skipped?: number; watermark?: bigint | null }>>;
}
export interface RunPassInput {
  chainId: number;
  envioPool: EnvioReadSource;
  appDb: Database;
  fence: bigint;
  limit: number;
  tables?: Partial<Record<Stream, string>>;
  includeV3?: boolean;
}

const HISTORY_STREAM_PARENTS: Partial<Record<Stream, readonly Stream[]>> = {
  'v1-swap': ['v1-launch'],
  'v2-curve': ['v2-launch'],
  'v2-buyback': ['v2-launch'],
  'v2-lifecycle': ['v2-launch'],
  'v4-initialize': ['v2-launch', 'v2-lifecycle'],
  'v4-swap': ['v4-initialize'],
};

function historyFenceFor(stream: Stream, baseFence: bigint, watermarks: ReadonlyMap<Stream, bigint | null>, includeV3 = false): bigint | null {
  const baseParents = HISTORY_STREAM_PARENTS[stream];
  const parents = stream === 'v4-initialize' && includeV3
    ? [...(baseParents ?? []), 'v3-launch' as const]
    : baseParents;
  if (!parents) return baseFence;
  let fence = baseFence;
  for (const parent of parents) {
    const wm = watermarks.get(parent);
    if (wm === null || wm === undefined) return null;
    if (wm < fence) fence = wm;
  }
  return fence;
}

async function runPass(lane: Lane, input: RunPassInput): Promise<SyncReport> {
  const includeV3 = input.includeV3 === true;
  const activeStreams = streamsFor(includeV3);
  const results: SyncReport['results'] = {};
  const tables = { ...DEFAULT_STREAM_TABLES, ...input.tables };
  const cursors = new Map<Stream, SyncCursor>();
  const watermarks = new Map<Stream, bigint | null>();
  await Promise.all(activeStreams.map(async (stream) => {
    const cursor = await claimSyncCursor(input.appDb, { chainId: input.chainId, stream, lane });
    cursors.set(stream, cursor);
    watermarks.set(stream, cursor.processedWatermark);
  }));

  // Compute each stream's prefetch fence: during deep backfill, child streams stay fenced to parent
  // watermarks so lightweight launch/lifecycle/initialize streams drain first. Once parents are
  // caught up (within TAIL_SEED_DEPTH of `input.fence`), prefetch child streams straight to
  // `input.fence` so all streams advance to `input.fence` in ONE single pass (zero multi-tick
  // cascading lag that would otherwise leave V4 sources stuck in `backfilling` at head).
  const fences = new Map<Stream, bigint | null>();
  for (const stream of activeStreams) {
    if (lane !== 'history') {
      fences.set(stream, input.fence);
    } else {
      const parentFence = historyFenceFor(stream, input.fence, watermarks, includeV3);
      const nearHead = parentFence !== null && (input.fence <= parentFence || input.fence - parentFence <= TAIL_SEED_DEPTH);
      fences.set(stream, nearHead ? input.fence : parentFence);
    }
  }

  let prefetchedPages: Map<string, RawPage> | null = null;
  // When reading from Envio Cloud GraphQL, fetch all streams needing work in ONE HTTP round-trip!
  if (isEnvioGraphqlClient(input.envioPool)) {
    const requests = activeStreams.flatMap((stream) => {
      const cursor = cursors.get(stream)!;
      const effectiveFence = fences.get(stream);
      if (effectiveFence === null || effectiveFence === undefined) return [];
      if (isBeforeHistoryStart(cursor, lane, effectiveFence)) return [];
      if (cursor.processedWatermark !== null && cursor.processedWatermark >= effectiveFence) return [];
      const after = effectiveStartAfter(cursor, lane, effectiveFence);
      return [{ key: stream, table: tables[stream], chainId: input.chainId, after, fence: effectiveFence, limit: input.limit }];
    });
    prefetchedPages = requests.length > 0 ? await input.envioPool.readRawPagesBatch(requests) : new Map();
  }

  for (const stream of activeStreams) {
    const effectiveFence = lane === 'history' ? historyFenceFor(stream, input.fence, watermarks, includeV3) : input.fence;
    if (effectiveFence === null) {
      results[stream] = { applied: 0, unresolved: 0, skipped: 0 };
      continue;
    }
    // Reuse a prefetched page only when its fence matches or stays within the parent-confirmed `effectiveFence`;
    // when parents caught up to `input.fence` in this pass, `prefetchedFence === effectiveFence === input.fence`.
    const prefetchedFence = fences.get(stream);
    const hasPrefetched = prefetchedPages?.has(stream) === true && prefetchedFence !== null && prefetchedFence !== undefined && prefetchedFence === effectiveFence;
    const applyFence = hasPrefetched ? prefetchedFence : effectiveFence;
    const prefetchedPage = hasPrefetched ? prefetchedPages!.get(stream) : undefined;
    const result = await applyEnvioPage(input.envioPool, input.appDb, {
      chainId: input.chainId, stream, lane, fence: applyFence, limit: input.limit, tables: input.tables,
      prefetchedPage, cursor: cursors.get(stream), includeV3,
    });
    watermarks.set(stream, result.cursor.processedWatermark);
    results[stream] = {
      applied: result.applied,
      unresolved: result.unresolved,
      skipped: result.skipped,
      watermark: result.cursor.processedWatermark,
    };
  }
  return { lane, fence: input.fence, results };
}

/** One bounded page per stream, starting near the current head (with reorg-window overlap on first run). */
export async function runTailPass(input: RunPassInput): Promise<SyncReport> {
  return runPass('tail', input);
}
/** One bounded page per stream, resuming from each stream's earliest unsynced block. */
export async function runHistoryPass(input: RunPassInput): Promise<SyncReport> {
  return runPass('history', input);
}
