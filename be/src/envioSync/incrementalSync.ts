import type { Pool } from 'pg';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Address, Hash } from 'viem';
import type { Database, DbOrTx } from '../db/client.js';
import type { Launch, LifecycleStatus, Venue, VenueKind } from '../domain/types.js';
import { launches, venues, trades, lifecycleTransitions, sources, launchCurveReserves } from '../db/schema.js';
import { claimSyncCursor, advanceSyncCursor, STREAMS, type Stream, type Lane, type CursorPosition, type SyncCursor } from './incrementalCursor.js';
import { readRawPage, readRawRowById, readRawRowsByTxLogBatch } from './incrementalPage.js';
import { claimDueUnresolvedEvents, earliestUnresolvedBlock, enqueueUnresolvedEvent, settleUnresolvedEvent } from './unresolvedEvents.js';
import { notifyChanged, type ChangeNotification } from './notifyChanges.js';
import { getPonsFactorySources, type FactorySource } from '../launchpads/pons/sourceRegistry.js';
import { hydrateV1Launch } from '../launchpads/pons/v1/adapter.js';
import { envioRawLaunchToEvent, hydrateV1SwapFromDecoded, type EnvioRawLaunchRow, type EnvioRawSwapRow } from './transformV1Legacy.js';
import { envioRawLaunchV2ToEvent, hydrateV2LaunchFromEnvio, hydrateCurveTradeFromDecoded, hydrateCurveBuybackFromDecoded,
  resolveKnownQuoteAsset, type EnvioRawLaunchV2Row, type EnvioRawCurveTradeRow, type EnvioRawCurveBuybackRow } from './transformV2.js';
import { envioRawLifecycleToTransition, type EnvioRawLifecycleRow } from './transformLifecycle.js';
import { verifyV4PoolFromEnvio, openV4Venue, hydrateV4SwapFromDecoded,
  type EnvioRawV4InitializeRow, type EnvioRawV4SwapRow } from './transformV4.js';
import { enqueueFeedResolutionJob } from '../market/quotePricing/priceJobStore.js';
import { invalidateLaunchVolume } from '../market/launchVolume/store.js';
import { launchKeysFromChanges } from '../market/launchVolume/invalidate.js';
import { invalidateForCoverageChange } from '../market/launchVolume/oracleInvalidation.js';
import { COVERAGE_HEAD_TOLERANCE_BLOCKS } from '../coverage/launchCoverageSql.js';
import { indexedFromBlockFromEnv } from './envioDb.js';

export const DEFAULT_STREAM_TABLES: Record<Stream, string> = {
  'v1-launch': 'envio."RawLaunch"',
  'v1-swap': 'envio."RawSwap"',
  'v2-launch': 'envio."RawLaunchV2"',
  'v2-curve': 'envio."RawCurveTrade"',
  'v2-buyback': 'envio."RawCurveBuyback"',
  'v2-lifecycle': 'envio."RawLifecycleTransition"',
  'v4-initialize': 'envio."RawV4Initialize"',
  'v4-swap': 'envio."RawV4Swap"',
};

// Dependency order within one pass: each downstream stream's apply step reads the app-DB state a
// prior stream in this list just committed (its own transaction), never an in-memory map built from a
// full-table scan — see the spec's "V1 launch -> V1 swap", "V2 launch -> curve/buyback/lifecycle", and
// "V2 lifecycle -> verified V4 venue -> V4 swap" chains. STREAMS is already declared in this order.
export const STREAM_ORDER: readonly Stream[] = STREAMS;

const v1Factories = getPonsFactorySources().filter((factory) => factory.version === 'v1');
const v1FactoryByAddress = new Map(v1Factories.map((factory) => [factory.factory.toLowerCase(), factory]));
function resolveV1Factory(factoryAddress: string): FactorySource {
  const factory = v1FactoryByAddress.get(factoryAddress.toLowerCase());
  if (!factory) throw new Error(`Unknown V1 factory address ${factoryAddress} — not registered in sourceRegistry.ts`);
  return factory;
}
const v2Factory = getPonsFactorySources()[2]!;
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
    v4PoolFee: row.v4PoolFee, v4TickSpacing: row.v4TickSpacing, logoUri: row.logoUri, description: row.description,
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
// database (the dominant cost of a catch-up). Trade rows never change venues or launches, so inside a transaction that opened a scope
// (applyEnvioPage / applyLiveRows) a hit is remembered; a miss is asked again, and outside a scope nothing is cached.
interface PendingTrade { values: typeof trades.$inferInsert; dropsCheckpoint: boolean }
interface TradeScope { venues: Map<string, Venue>; launches: Map<string, Launch>; pending: PendingTrade[] }
const tradeScopes = new WeakMap<object, TradeScope>();
function openTradeScope(tx: DbOrTx): void {
  tradeScopes.set(tx, { venues: new Map(), launches: new Map(), pending: [] });
}
async function lookupTradeVenue(tx: DbOrTx, chainId: number, kind: VenueKind, ref: string): Promise<Venue | null> {
  const scope = tradeScopes.get(tx);
  const key = `${chainId}:${kind}:${ref.toLowerCase()}`;
  const hit = scope?.venues.get(key);
  if (hit) return hit;
  const venue = await lookupVenue(tx, chainId, kind, ref);
  if (venue && scope) scope.venues.set(key, venue);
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
    launchTxHash: launch.launchTxHash, quoteAssetAddress: launch.quoteAsset.address, quoteAssetSymbol: launch.quoteAsset.symbol,
    quoteAssetDecimals: launch.quoteAsset.decimals, lifecycleStatus: launch.lifecycleStatus,
  }).onConflictDoNothing();
  await tx.insert(venues).values({
    id: venue.id, chainId: venue.chainId, tokenAddress: venue.tokenAddress, kind: venue.kind, ref: venue.ref,
    sourceId: `${factory.id}-trades`, sourceLogId: null, effectiveFromBlock: venue.effectiveFromBlock, official: venue.official,
  }).onConflictDoNothing();
  newQuoteAssets.push({ chainId: launch.chainId, quoteAssetAddress: launch.quoteAsset.address });
  changes.push({ kind: 'launch.changed', chainId, tokenAddress });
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
    activityKind: trade.activityKind, quoteAssetAddress: trade.quoteAssetAddress, sourceEvent: trade.sourceEvent,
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
    launchTxHash: launch.launchTxHash, quoteAssetAddress: launch.quoteAsset.address, quoteAssetSymbol: launch.quoteAsset.symbol,
    quoteAssetDecimals: launch.quoteAsset.decimals, lifecycleStatus: launch.lifecycleStatus,
  }).onConflictDoNothing();
  await tx.insert(venues).values({
    id: venue.id, chainId: venue.chainId, tokenAddress: venue.tokenAddress, kind: venue.kind, ref: venue.ref,
    sourceId: 'pons-v2-curve', sourceLogId: null, effectiveFromBlock: venue.effectiveFromBlock, official: venue.official,
  }).onConflictDoNothing();
  newQuoteAssets.push({ chainId: launch.chainId, quoteAssetAddress: launch.quoteAsset.address });
  changes.push({ kind: 'launch.changed', chainId, tokenAddress });
  return 'applied';
}

// The curve pricing replay keeps a per-launch checkpoint (reserves after its last priced trade). A trade that lands below it (Envio filling
// a gap the fast lane left, or the history lane) would make those reserves wrong, so the checkpoint goes and the next tick replays in order.
async function dropCurveCheckpointPassedBy(tx: DbOrTx, trade: { chainId: number; tokenAddress: string; blockNumber: bigint; logIndex: number }): Promise<void> {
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
  for (const position of lowest.values()) await dropCurveCheckpointPassedBy(tx, position);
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
    quoteAssetAddress: trade.quoteAssetAddress, sourceEvent: trade.sourceEvent, sourceLogId: null,
    priceNumeratorRaw: null, priceDenominatorRaw: null, traderAddress: trade.traderAddress,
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
    quoteAssetAddress: trade.quoteAssetAddress, sourceEvent: trade.sourceEvent, sourceLogId: null,
    priceNumeratorRaw: null, priceDenominatorRaw: null, traderAddress: trade.traderAddress,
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
  const tail = await confirmedSourceBlock(tx, chainId, [upstream], 'tail');
  const history = await confirmedSourceBlock(tx, chainId, [upstream], 'history');
  const confirmed = tail === null ? history : history === null ? tail : (tail > history ? tail : history);
  return confirmed !== null && confirmed >= blockNumber;
}

// ---- v4-initialize ----
async function applyV4Initialize(tx: DbOrTx, chainId: number, raw: Record<string, unknown>, changes: ChangeNotification[]): Promise<ApplyOutcome> {
  const txHash = str(raw.txHash).toLowerCase();
  const [graduation] = await tx.select().from(lifecycleTransitions)
    .where(and(eq(lifecycleTransitions.chainId, chainId), eq(lifecycleTransitions.kind, 'graduated'), eq(lifecycleTransitions.txHash, txHash)));
  if (!graduation) {
    const settled = await upstreamConfirmedPast(tx, chainId, 'v2-lifecycle', num(raw.blockNumber));
    return settled ? 'skipped' : 'unresolved'; // not a Pons graduation pool, or v2-lifecycle just hasn't caught up yet
  }
  const launch = await lookupLaunch(tx, chainId, graduation.tokenAddress);
  const curveVenue = await lookupVenueByToken(tx, chainId, graduation.tokenAddress, 'curve');
  if (!launch || !curveVenue) {
    // A graduated launch that was never indexed (e.g. created before the indexed window) will not
    // arrive later; once v2-launch has confirmed past this block it is settled, not pending.
    const settled = await upstreamConfirmedPast(tx, chainId, 'v2-launch', num(raw.blockNumber));
    return settled ? 'skipped' : 'unresolved';
  }
  const existingV4 = await lookupVenue(tx, chainId, 'v4_pool', str(raw.poolId));
  if (existingV4) return 'applied';
  const row: EnvioRawV4InitializeRow = {
    poolId: str(raw.poolId), currency0: str(raw.currency0), currency1: str(raw.currency1), fee: int(raw.fee),
    tickSpacing: int(raw.tickSpacing), hooks: str(raw.hooks), blockNumber: num(raw.blockNumber), blockHash: str(raw.blockHash),
    txHash: str(raw.txHash), logIndex: int(raw.logIndex),
  };
  const evidence = verifyV4PoolFromEnvio(row, graduation.txHash, graduation.blockHash, launch);
  if (!evidence) return 'skipped'; // same tx, but not the verified Pons pool (e.g. an unrelated Initialize bundled in the same multicall)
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
  // Persist the verified V4 pool fee and tickSpacing onto `launches` so TVL/lens reads have them directly
  // without depending on `pool_catalog` having synced the same Initialize event first.
  await tx.update(launches).set({ v4PoolFee: row.fee, v4TickSpacing: row.tickSpacing })
    .where(and(eq(launches.chainId, chainId), eq(launches.tokenAddress, venue.tokenAddress)));
  changes.push({ kind: 'launch.changed', chainId, tokenAddress: venue.tokenAddress });
  return 'applied';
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
    trade = hydrateV4SwapFromDecoded(row, venue, launch, launch.quoteAsset.decimals);
  } catch (error) {
    throw new Error(`Failed to apply V4 swap at tx ${row.txHash} log ${row.logIndex}: ${(error as Error).message}`, { cause: error });
  }
  if (!trade) return 'applied';
  await insertTrade(tx, {
    chainId: trade.chainId, tokenAddress: trade.tokenAddress, venueId: trade.venueId, blockNumber: trade.blockNumber,
    blockHash: trade.blockHash, txHash: trade.txHash, logIndex: trade.logIndex, timestamp: trade.timestamp, side: trade.side,
    tokenAmountRaw: trade.tokenAmountRaw.toString(), quoteAmountRaw: trade.quoteAmountRaw.toString(), activityKind: trade.activityKind,
    quoteAssetAddress: trade.quoteAssetAddress, sourceEvent: trade.sourceEvent, sourceLogId: null,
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
}
export interface ApplyPageResult { applied: number; unresolved: number; skipped: number; cursor: SyncCursor }

const TAIL_SEED_DEPTH = 500n;

/**
 * Reads and applies exactly one bounded page of one Envio raw stream, in one app-DB transaction with
 * its cursor advance. No RPC calls: a new launch's name/symbol/decimals (and V1 graduation, and an
 * unresolved V2 quote asset) are left null for the core-metadata enrichment job — see
 * be/src/launchpads/pons/coreMetadata.ts. A fresh `tail` cursor seeds near `fence - 500` blocks
 * instead of genesis (the `history` lane owns full backfill from the stream's true start). Downstream
 * rows whose launch/venue dependency isn't in the app DB yet are counted `unresolved`, durably queued
 * via unresolvedEvents.ts (retried independently of this stream's moving cursor), and left unapplied.
 */
export async function applyEnvioPage(envioPool: Pool, appDb: Database, input: ApplyPageInput): Promise<ApplyPageResult> {
  const tables = { ...DEFAULT_STREAM_TABLES, ...input.tables };
  const key = { chainId: input.chainId, stream: input.stream, lane: input.lane };
  const cursor = await claimSyncCursor(appDb, key);
  const fresh = cursor.processedWatermark === null;
  const effectiveAfter: CursorPosition = fresh && input.lane === 'tail'
    ? { blockNumber: input.fence > TAIL_SEED_DEPTH ? input.fence - TAIL_SEED_DEPTH : 0n, logIndex: -1, rawId: '' }
    : cursor.position;
  const page = await readRawPage(envioPool, {
    table: tables[input.stream], chainId: input.chainId, after: effectiveAfter, fence: input.fence, limit: input.limit,
  });

  const newQuoteAssets: QuoteAssetToEnqueue[] = [];
  const changes: ChangeNotification[] = [];
  let applied = 0;
  let unresolved = 0;
  let skipped = 0;
  await appDb.transaction(async (tx) => {
    openTradeScope(tx);
    for (const raw of page.rows) {
      const outcome = await applyRow(tx, input.chainId, input.stream, raw, newQuoteAssets, changes);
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
    const pageFull = page.rows.length >= input.limit;
    const confirmedBlock = pageFull && page.lastPosition
      ? (page.lastPosition.blockNumber > 0n ? page.lastPosition.blockNumber - 1n : 0n)
      : input.fence;
    await flushPendingTrades(tx, changes);
    await advanceSyncCursor(tx, key, page.lastPosition ?? effectiveAfter, confirmedBlock);
    await invalidateLaunchVolume(tx, launchKeysFromChanges(changes), new Date());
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
  newQuoteAssets: QuoteAssetToEnqueue[], changes: ChangeNotification[],
): Promise<ApplyOutcome> {
  // Only launches created from the indexed window's first block on belong in this database. Envio's handlers already withhold the rest;
  // this keeps the rule true when the app is pointed at an Envio database that holds older rows.
  if ((stream === 'v1-launch' || stream === 'v2-launch') && isBeforeIndexedWindow(raw.blockNumber)) return 'skipped';
  switch (stream) {
    case 'v1-launch': return applyV1Launch(tx, chainId, raw, newQuoteAssets, changes);
    case 'v1-swap': return applyV1Swap(tx, chainId, raw, changes);
    case 'v2-launch': return applyV2Launch(tx, chainId, raw, newQuoteAssets, changes);
    case 'v2-curve': return applyV2Curve(tx, chainId, raw, changes);
    case 'v2-buyback': return applyV2Buyback(tx, chainId, raw, changes);
    case 'v2-lifecycle': return applyV2Lifecycle(tx, chainId, raw, changes);
    case 'v4-initialize': return applyV4Initialize(tx, chainId, raw, changes);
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
}

/**
 * Re-attempts due unresolved events for one stream, independent of that stream's raw-read cursor
 * (which already moved past them). Each row is re-fetched by its Envio `id` and re-applied in its own
 * transaction, so one row's failure cannot block another's resolution. Returns the number resolved
 * (applied or now irrelevant) — the rest are rescheduled with backoff by settleUnresolvedEvent.
 */
export async function retryUnresolvedEvents(envioPool: Pool, appDb: Database, input: RetryUnresolvedInput): Promise<number> {
  const tables = { ...DEFAULT_STREAM_TABLES, ...input.tables };
  const now = input.now ?? new Date();
  const claims = await claimDueUnresolvedEvents(appDb, input.chainId, input.stream, now, input.limit);
  let resolved = 0;
  for (const claim of claims) {
    const raw = await readRawRowById(envioPool, tables[input.stream], claim.rawId);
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
      outcome = await applyRow(tx, input.chainId, input.stream, raw, newQuoteAssets, changes);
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
export async function advanceSourceCoverage(
  db: DbOrTx,
  idOrPrefix: { id: string } | { prefix: string },
  confirmed: bigint,
  headBlock: bigint,
  chainId?: number,
): Promise<void> {
  const idMatch = 'id' in idOrPrefix ? sql`id = ${idOrPrefix.id}` : sql`id LIKE ${idOrPrefix.prefix}`;
  const target = chainId !== undefined ? sql`chain_id = ${chainId} AND ${idMatch}` : idMatch;
  const toleratedHead = (headBlock > COVERAGE_HEAD_TOLERANCE_BLOCKS
    ? headBlock - COVERAGE_HEAD_TOLERANCE_BLOCKS : 0n).toString();
  const confirmedText = confirmed.toString();
  await db.transaction(async (tx) => {
    const result = await tx.execute(sql`
      WITH before AS (SELECT id, status FROM sources WHERE ${target}),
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
    const flipped = (result as unknown as { rows: { id: string }[] }).rows.map((row) => row.id);
    await invalidateForCoverageChange(tx, flipped);
  });
}

export async function syncSourceCoverage(appDb: Database, chainId: number, headBlock: bigint): Promise<void> {
  // Batch-read all history-lane cursors and earliest unresolved gaps once (2 queries instead of ~24 per 250ms tick).
  const [cursorResult, gapResult] = await Promise.all([
    appDb.$client.query(
      `SELECT stream, processed_watermark FROM envio_sync_cursors WHERE chain_id = $1 AND lane = 'history' AND stream = ANY($2::text[])`,
      [chainId, STREAM_ORDER],
    ),
    appDb.$client.query(
      `SELECT stream, min(block_number) AS earliest FROM unresolved_events WHERE chain_id = $1 AND stream = ANY($2::text[]) GROUP BY stream`,
      [chainId, STREAM_ORDER],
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
  const v1Confirmed = confirmedFor(['v1-launch', 'v1-swap']);
  if (v1Confirmed !== null) {
    for (const factory of v1Factories) {
      if (factory.chainId !== chainId) continue;
      for (const id of [factory.id, `${factory.id}-trades`]) {
        await advanceSourceCoverage(appDb, { id }, v1Confirmed, headBlock, chainId);
      }
    }
  }
  if (v2Factory.chainId === chainId) {
    const v2LaunchConfirmed = confirmedFor(['v2-launch']);
    if (v2LaunchConfirmed !== null) await advanceSourceCoverage(appDb, { id: v2Factory.id }, v2LaunchConfirmed, headBlock, chainId);
    const v2TradeConfirmed = confirmedFor(['v2-launch', 'v2-curve', 'v2-buyback']);
    if (v2TradeConfirmed !== null) await advanceSourceCoverage(appDb, { id: 'pons-v2-curve' }, v2TradeConfirmed, headBlock, chainId);
    const v2LifecycleConfirmed = confirmedFor(['v2-launch', 'v2-lifecycle']);
    if (v2LifecycleConfirmed !== null) await advanceSourceCoverage(appDb, { id: 'pons-v2-lifecycle' }, v2LifecycleConfirmed, headBlock, chainId);
    const v4Confirmed = confirmedFor(['v2-launch', 'v2-lifecycle', 'v4-initialize', 'v4-swap']);
    if (v4Confirmed !== null) await advanceSourceCoverage(appDb, { prefix: 'pons-v2-v4:%' }, v4Confirmed, headBlock, chainId);
  }
}

// V1/V4 swap prices (sourceEvent 'Swap') are left null only because the launch's decimals were
// unknown at insert time (minimal-launch-first design) — the underlying on-chain price was always
// real, just withheld. Curve/buyback trades are null by design regardless of decimals (unrelated;
// excluded by the sourceEvent filter) and must never be touched here. `trades` doesn't keep Envio's
// raw sqrtPriceX96, so this goes back to Envio's own raw row (by chainId/txHash/logIndex) to recompute
// the exact same pool-price formula hydrateV1SwapFromDecoded/hydrateV4SwapFromDecoded use — never an
// approximation from tokenAmountRaw/quoteAmountRaw, which is the trade's execution ratio, not the
// pool's price (final review, Critical 2).
export async function repriceNullPricedTrades(
  envioPool: Pool, db: DbOrTx, launch: Launch, tablesOverride: Partial<Record<Stream, string>> = {},
): Promise<number> {
  if (launch.tokenDecimals === null || launch.quoteAsset.decimals === null) return 0;
  const tableByStream = { ...DEFAULT_STREAM_TABLES, ...tablesOverride };
  const rows = await db.select({ trade: trades, venueKind: venues.kind }).from(trades)
    .innerJoin(venues, eq(trades.venueId, venues.id))
    .where(and(eq(trades.chainId, launch.chainId), eq(trades.tokenAddress, launch.tokenAddress.toLowerCase()),
      eq(trades.sourceEvent, 'Swap'), isNull(trades.priceNumeratorRaw)));
  if (rows.length === 0) return 0;
  const tokenIsBase = launch.tokenAddress.toLowerCase() < launch.quoteAsset.address.toLowerCase();
  const q192 = 2n ** 192n;
  const decimalScale = 10n ** BigInt(launch.tokenDecimals);
  const quoteScale = 10n ** BigInt(launch.quoteAsset.decimals);
  // Batch-read Envio raw swaps per table (1 query per venue type instead of N+1).
  const byTable = new Map<string, { txHash: string; logIndex: number }[]>();
  for (const { trade, venueKind } of rows) {
    const table = venueKind === 'v3_pool' ? tableByStream['v1-swap'] : tableByStream['v4-swap'];
    const list = byTable.get(table) ?? [];
    list.push({ txHash: trade.txHash, logIndex: trade.logIndex });
    byTable.set(table, list);
  }
  const REPRICE_CHUNK = 2_000;
  const rawByKey = new Map<string, Record<string, unknown>>();
  await Promise.all([...byTable.entries()].map(async ([table, keys]) => {
    for (let i = 0; i < keys.length; i += REPRICE_CHUNK) {
      const batch = await readRawRowsByTxLogBatch(envioPool, table, launch.chainId, keys.slice(i, i + REPRICE_CHUNK));
      for (const [k, v] of batch) rawByKey.set(k, v);
    }
  }));
  const updates: { txHash: string; logIndex: number; num: string; den: string }[] = [];
  for (const { trade } of rows) {
    const raw = rawByKey.get(`${trade.txHash.toLowerCase()}:${trade.logIndex}`);
    if (!raw) continue; // a reorg replaced/removed the raw row since this trade was recorded
    const sqrtPriceX96 = BigInt(String(raw.sqrtPriceX96));
    if (sqrtPriceX96 === 0n) continue;
    const sqrtSquared = sqrtPriceX96 * sqrtPriceX96;
    const priceNumeratorRaw = tokenIsBase ? sqrtSquared * decimalScale : q192 * decimalScale;
    const priceDenominatorRaw = tokenIsBase ? q192 * quoteScale : sqrtSquared * quoteScale;
    updates.push({ txHash: trade.txHash, logIndex: trade.logIndex, num: priceNumeratorRaw.toString(), den: priceDenominatorRaw.toString() });
  }
  if (updates.length === 0) return 0;
  // Chunked unnest UPDATE (<= 8,001 bind params per 2,000-row chunk, well under PostgreSQL's 65,535 param ceiling).
  let totalUpdated = 0;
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
      WHERE t.chain_id = ${launch.chainId} AND t.tx_hash = u.tx_hash AND t.log_index = u.log_index`);
    totalUpdated += Number((updated as { rowCount?: number }).rowCount ?? chunk.length);
  }
  return totalUpdated;
}

export interface SyncReport {
  lane: Lane;
  fence: bigint;
  results: Partial<Record<Stream, { applied: number; unresolved: number; skipped?: number }>>;
}
export interface RunPassInput {
  chainId: number;
  envioPool: Pool;
  appDb: Database;
  fence: bigint;
  limit: number;
  tables?: Partial<Record<Stream, string>>;
}

async function runPass(lane: Lane, input: RunPassInput): Promise<SyncReport> {
  const results: SyncReport['results'] = {};
  for (const stream of STREAM_ORDER) {
    const result = await applyEnvioPage(input.envioPool, input.appDb, {
      chainId: input.chainId, stream, lane, fence: input.fence, limit: input.limit, tables: input.tables,
    });
    results[stream] = { applied: result.applied, unresolved: result.unresolved, skipped: result.skipped };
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
