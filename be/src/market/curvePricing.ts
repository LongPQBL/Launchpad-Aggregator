import { mapWithConcurrency } from '../indexer/concurrency.js';
import type { Pool } from 'pg';
import { parseAbi, type Address } from 'viem';
import { and, eq } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { launchCurveReserves } from '../db/schema.js';
import { isEnvioGraphqlClient, type EnvioReadSource } from '../envioSync/envioGraphql.js';
import { historyStartBlockFromEnv, indexedFromBlockFromEnv } from '../envioSync/envioDb.js';
import { readRawRowsByTxLogBatch } from '../envioSync/incrementalPage.js';
import { v2FactoryStateAbi } from '../launchpads/pons/v2/abi.js';
import { curveTradeExecutionPrice } from '../launchpads/pons/v2/adapter.js';
import { replayCurveEvent, replayCurveBuyback, rewindCurveEvent, rewindCurveBuyback, type CurveReserves } from '../launchpads/pons/v2/curve.js';
import type { UsdPriceClient } from './usdPricing.js';

export interface LaunchKey { chainId: number; tokenAddress: string }

// A reorg-repaired launch's checkpoint is simply deleted, never patched in place: the next worker
// tick re-derives it from totalSupply() and a full replay of that launch's (now-corrected) trades —
// safe because it's idempotent, not because it's cheap to skip.
export async function invalidateCurveReserve(tx: DbOrTx, keys: readonly LaunchKey[]): Promise<void> {
  for (const key of keys) {
    await tx.delete(launchCurveReserves).where(and(eq(launchCurveReserves.chainId, key.chainId), eq(launchCurveReserves.tokenAddress, key.tokenAddress)));
  }
}

export interface CurvePricingTables {
  rawCurveTradeTable: string;
  rawCurveBuybackTable: string;
}

const DEFAULT_TABLES: CurvePricingTables = {
  rawCurveTradeTable: 'envio."RawCurveTrade"',
  rawCurveBuybackTable: 'envio."RawCurveBuyback"',
};

// A launch whose replay keeps failing (e.g. its Envio raw row is missing) must not occupy a batch
// slot every tick: with `limit` of them the worker would never reach any other launch. Back off
// per launch, process-locally (a restart simply retries everything once), doubling up to an hour.
// During an active v2-curve history backfill gap, use a short 5s retry so newly-bridged curves price immediately.
const FAILURE_BACKOFF_BASE_MS = 60_000;
const FAILURE_BACKOFF_MAX_MS = 60 * 60_000;
const BACKFILL_GAP_RETRY_MS = 5_000;
const failures = new Map<string, { count: number; retryAt: number }>();

export function __resetCurvePricingBackoffForTests(): void {
  failures.clear();
  backlogEmptyAt = null;
}

function launchKeyOf(chainId: number, tokenAddress: string): string {
  return `${chainId}:${tokenAddress}`;
}

function recordFailure(key: string, nowMs: number, shortRetry = false): void {
  if (shortRetry) {
    failures.set(key, { count: 0, retryAt: nowMs + BACKFILL_GAP_RETRY_MS });
    return;
  }
  const count = (failures.get(key)?.count ?? 0) + 1;
  failures.set(key, { count, retryAt: nowMs + Math.min(FAILURE_BACKOFF_MAX_MS, FAILURE_BACKOFF_BASE_MS * 2 ** (count - 1)) });
}

function backedOffKeys(nowMs: number): string[] {
  const keys: string[] = [];
  for (const [key, state] of failures) {
    if (state.retryAt > nowMs) keys.push(key);
    else if (state.retryAt + FAILURE_BACKOFF_MAX_MS < nowMs) failures.delete(key);
  }
  return keys;
}

interface DueLaunch {
  chainId: number; tokenAddress: string; factoryAddress: string; tokenDecimals: number; quoteAssetDecimals: number; curveAddress: string; launchBlock: bigint;
}

interface DueTrade {
  txHash: string; logIndex: number; blockHash?: string; blockNumber: bigint; sourceEvent: string;
  side: string; tokenAmountRaw: bigint; quoteAmountRaw: bigint;
}

// Launches created recently are priced first: those are the ones people are looking at, and a backlog of old launches that keep failing (no raw
// rows for them) must not starve one created minutes ago. Two cheap passes instead of one ORDER BY (ordering a join over every curve trade read the
// disk for tens of seconds on the dev database): the launches of the last RECENT_LAUNCH_BLOCKS blocks, then, only if the batch is not full, the rest.
const RECENT_LAUNCH_BLOCKS = 400_000n; // about 14 hours on a chain with ~8 blocks a second

// The pass over every launch reads the whole launches and venues tables (seconds of disk on a big database), so once it has found nothing it is
// not repeated for BACKLOG_RECHECK_MS: a launch that falls behind in the meantime is found by the cheap pass over the newest trades instead.
const BACKLOG_RECHECK_MS = 30_000;
const NEWEST_TRADES_WINDOW = 5_000;
let backlogEmptyAt: number | null = null;

// Finds launches with a priced-behind (or never-started) curve, not just never-started: a launch
// already caught up has no row returned here (its checkpoint's (block, logIndex) is >= its latest
// curve trade's), so a steady-state tick costs one cheap query per batch, not a full rescan.
async function findDueLaunches(pool: Pool, limit: number, excludedKeys: readonly string[]): Promise<DueLaunch[]> {
  const query = async (minLaunchBlock: bigint, max: number, excluded: readonly string[]) => (await pool.query(`
    SELECT l.chain_id, l.token_address, l.factory_address, l.token_decimals, l.quote_asset_decimals, v.ref AS curve_ref, l.launch_block
    FROM launches l
    JOIN venues v ON v.chain_id = l.chain_id AND v.token_address = l.token_address AND v.kind = 'curve' AND v.official = true
    LEFT JOIN launch_curve_reserves r ON r.chain_id = l.chain_id AND r.token_address = l.token_address
    WHERE l.token_decimals IS NOT NULL AND l.quote_asset_decimals IS NOT NULL AND l.launch_block >= $3
      AND (l.chain_id::text || ':' || l.token_address) <> ALL($2::text[])
      -- A semi-join probe per launch on trades_token_block_idx (the block bound is the index range, the log index the filter): a launch that is
      -- caught up costs one short probe, where a join with DISTINCT read every curve trade of the table.
      AND EXISTS (SELECT 1 FROM trades t WHERE t.chain_id = v.chain_id AND t.token_address = v.token_address AND t.venue_id = v.id
        AND t.source_event IN ('CurveBuy', 'CurveSell', 'BuybackLocked')
        AND (r.chain_id IS NULL OR (t.block_number >= r.last_block_number AND (t.block_number, t.log_index) > (r.last_block_number, r.last_log_index))))
    LIMIT $1`, [max, excluded, minLaunchBlock.toString()])).rows as Record<string, unknown>[];
  // Pass 0, from the trades side: the launches that traded among the newest trades are the ones whose curve can have fallen behind just now. This
  // reads the newest rows of one index, however large the tables are.
  const fromNewestTrades = (await pool.query(`
    SELECT l.chain_id, l.token_address, l.factory_address, l.token_decimals, l.quote_asset_decimals, v.ref AS curve_ref, l.launch_block
    FROM (SELECT DISTINCT chain_id, token_address FROM (
        SELECT chain_id, token_address, source_event FROM trades
        ORDER BY block_number DESC NULLS LAST, tx_hash DESC NULLS LAST, log_index DESC NULLS LAST LIMIT $3) newest
      WHERE source_event IN ('CurveBuy', 'CurveSell', 'BuybackLocked')) c
    JOIN launches l ON l.chain_id = c.chain_id AND l.token_address = c.token_address
    JOIN venues v ON v.chain_id = l.chain_id AND v.token_address = l.token_address AND v.kind = 'curve' AND v.official = true
    LEFT JOIN launch_curve_reserves r ON r.chain_id = l.chain_id AND r.token_address = l.token_address
    WHERE l.token_decimals IS NOT NULL AND l.quote_asset_decimals IS NOT NULL
      AND (l.chain_id::text || ':' || l.token_address) <> ALL($2::text[])
      AND EXISTS (SELECT 1 FROM trades t WHERE t.chain_id = v.chain_id AND t.token_address = v.token_address AND t.venue_id = v.id
        AND t.source_event IN ('CurveBuy', 'CurveSell', 'BuybackLocked')
        AND (r.chain_id IS NULL OR (t.block_number >= r.last_block_number AND (t.block_number, t.log_index) > (r.last_block_number, r.last_log_index))))
    LIMIT $1`, [limit, excludedKeys, NEWEST_TRADES_WINDOW])).rows as Record<string, unknown>[];
  let rows = fromNewestTrades;
  const takenKeys = () => rows.map((row) => `${row.chain_id}:${row.token_address}`);
  const nowMs = Date.now();
  const backlogDue = backlogEmptyAt === null || nowMs - backlogEmptyAt >= BACKLOG_RECHECK_MS;
  if (rows.length < limit && backlogDue) {
    const newest = await pool.query('SELECT max(launch_block) AS newest FROM launches');
    const newestBlock = newest.rows[0]?.newest === null || newest.rows[0]?.newest === undefined ? 0n : BigInt(String(newest.rows[0].newest));
    const recent = await query(newestBlock > RECENT_LAUNCH_BLOCKS ? newestBlock - RECENT_LAUNCH_BLOCKS : 0n, limit - rows.length, [...excludedKeys, ...takenKeys()]);
    rows = [...rows, ...recent];
    if (rows.length < limit) rows = [...rows, ...await query(0n, limit - rows.length, [...excludedKeys, ...takenKeys()])];
    backlogEmptyAt = rows.length === 0 ? nowMs : null;
  }
  return rows.map((row: Record<string, unknown>) => ({
    chainId: Number(row.chain_id), tokenAddress: String(row.token_address),
    factoryAddress: String(row.factory_address),
    tokenDecimals: Number(row.token_decimals), quoteAssetDecimals: Number(row.quote_asset_decimals),
    curveAddress: String(row.curve_ref), launchBlock: BigInt(String(row.launch_block)),
  }));
}

async function readCheckpoint(pool: Pool, chainId: number, tokenAddress: string):
Promise<{ reserves: CurveReserves; lastBlockNumber: bigint; lastLogIndex: number } | null> {
  const result = await pool.query(
    `SELECT quote_reserve_raw, token_reserve_raw, last_block_number, last_log_index FROM launch_curve_reserves
     WHERE chain_id = $1 AND token_address = $2`, [chainId, tokenAddress]);
  const row = result.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    reserves: { quote: BigInt(String(row.quote_reserve_raw)), token: BigInt(String(row.token_reserve_raw)) },
    lastBlockNumber: BigInt(String(row.last_block_number)), lastLogIndex: Number(row.last_log_index),
  };
}

async function readDueTrades(pool: Pool, chainId: number, tokenAddress: string,
  afterBlock: bigint, afterLogIndex: number): Promise<DueTrade[]> {
  const result = await pool.query(`
    SELECT t.tx_hash, t.log_index, t.block_hash, t.block_number, t.source_event, t.side, t.token_amount_raw, t.quote_amount_raw
    FROM trades t JOIN venues v ON v.id = t.venue_id
    WHERE t.chain_id = $1 AND t.token_address = $2 AND v.kind = 'curve' AND v.official = true
      AND t.source_event IN ('CurveBuy', 'CurveSell', 'BuybackLocked')
      AND (t.block_number, t.log_index) > ($3, $4)
    ORDER BY t.block_number ASC, t.log_index ASC`, [chainId, tokenAddress, afterBlock.toString(), afterLogIndex]);
  return result.rows.map((row: Record<string, unknown>) => ({
    txHash: String(row.tx_hash), logIndex: Number(row.log_index),
    blockHash: row.block_hash ? String(row.block_hash) : undefined,
    blockNumber: BigInt(String(row.block_number)),
    sourceEvent: String(row.source_event), side: String(row.side),
    tokenAmountRaw: BigInt(String(row.token_amount_raw)), quoteAmountRaw: BigInt(String(row.quote_amount_raw)),
  }));
}

// Fee and tax of a curve buy/sell come from Envio's raw row. A trade the WebSocket fast lane wrote has no such row until Envio reaches its
// block, but the lane recorded the same event (fee and tax included) in fast_lane_rows, so it is priced at once instead of waiting.
/**
 * Fee and tax of many curve trades in one round trip per database (Envio's raw rows, then the fast lane's copy for any Envio does not have yet).
 * Keys are `txHash:logIndex`, lowercase. A trade missing from both is simply absent from the map.
 */
async function readFeeTaxBatch(pool: Pool, envioPool: EnvioReadSource, table: string, chainId: number,
  trades: readonly { txHash: string; logIndex: number; blockHash?: string }[]): Promise<Map<string, { feeRaw: bigint; taxRaw: bigint }>> {
  const found = new Map<string, { feeRaw: bigint; taxRaw: bigint }>();
  if (trades.length === 0) return found;
  if (isEnvioGraphqlClient(envioPool)) {
    const batch = await readRawRowsByTxLogBatch(envioPool, table, chainId, trades);
    for (const [key, row] of batch) {
      found.set(key, { feeRaw: BigInt(String(row.feeRaw)), taxRaw: BigInt(String(row.taxRaw)) });
    }
  } else {
    const hashes = trades.map((trade) => trade.txHash);
    const indexes = trades.map((trade) => trade.logIndex);
    const envio = await envioPool.query(
      `SELECT "txHash", "logIndex", "feeRaw", "taxRaw" FROM ${table}
       WHERE "chainId" = $1 AND ("txHash", "logIndex") IN (SELECT * FROM unnest($2::text[], $3::int[]))`,
      [chainId, hashes, indexes]);
    for (const row of envio.rows as Record<string, unknown>[]) {
      found.set(`${String(row.txHash).toLowerCase()}:${Number(row.logIndex)}`, { feeRaw: BigInt(String(row.feeRaw)), taxRaw: BigInt(String(row.taxRaw)) });
    }
  }
  const missing = trades.filter((trade) => !found.has(`${trade.txHash.toLowerCase()}:${trade.logIndex}`));
  if (missing.length === 0) return found;
  const lane = await pool.query(
    `SELECT tx_hash, log_index, raw->>'feeRaw' AS fee, raw->>'taxRaw' AS tax FROM fast_lane_rows
     WHERE chain_id = $1 AND (tx_hash, log_index) IN (SELECT * FROM unnest($2::text[], $3::int[]))`,
    [chainId, missing.map((trade) => trade.txHash.toLowerCase()), missing.map((trade) => trade.logIndex)]);
  for (const row of lane.rows as { tx_hash: string; log_index: number; fee: string | null; tax: string | null }[]) {
    if (row.fee === null || row.tax === null) continue;
    found.set(`${row.tx_hash.toLowerCase()}:${Number(row.log_index)}`, { feeRaw: BigInt(row.fee), taxRaw: BigInt(row.tax) });
  }
  return found;
}

const curveStateAbi = parseAbi(['function quoteReserve() view returns (uint256)', 'function tokenReserve() view returns (uint256)',
  'function realQuoteReserve() view returns (uint256)']);

// A function the contract does not have (an older curve) shows up as a revert or an empty answer; anything else (a timeout, a node that has
// no state for that block) is a failure, not "the contract has no such function".
function isFunctionAbsent(error: unknown): boolean {
  const names = new Set(['ContractFunctionRevertedError', 'ContractFunctionZeroDataError', 'AbiDecodingZeroDataError']);
  for (let current: unknown = error, depth = 0; current && depth < 6; depth += 1) {
    const name = (current as { name?: unknown }).name;
    if (typeof name === 'string' && names.has(name)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * True when an RPC node pruned historical state for the requested block (e.g. Robinhood Chain public
 * non-archive RPC returns `historical state <hash> is not available`). Distinct from contract reverts.
 */
export function isHistoricalStateUnavailable(error: unknown): boolean {
  const pattern = /historical state.*not available|missing trie node|state.*pruned|block.*not found/i;
  for (let current: unknown = error, depth = 0; current && depth < 6; depth += 1) {
    const record = current as { message?: unknown; details?: unknown; shortMessage?: unknown; cause?: unknown };
    for (const field of [record.message, record.details, record.shortMessage]) {
      if (typeof field === 'string' && pattern.test(field)) return true;
    }
    current = record.cause;
  }
  return false;
}

const erc20TotalSupplyAbi = parseAbi(['function totalSupply() view returns (uint256)']);

async function readTotalSupplyAtBlock(client: UsdPriceClient, tokenAddress: Address, blockNumber: bigint): Promise<bigint | null> {
  try {
    const result = await client.readContract({ address: tokenAddress, abi: erc20TotalSupplyAbi, functionName: 'totalSupply', blockNumber });
    return typeof result === 'bigint' ? result : null;
  } catch (error) {
    if (isHistoricalStateUnavailable(error)) throw error;
    return null;
  }
}

async function readCurvePhaseAtBlock(client: UsdPriceClient, factoryAddress: string, tokenAddress: string, blockNumber: bigint): Promise<number | null> {
  try {
    const launched = await client.readContract({
      address: factoryAddress as Address,
      abi: v2FactoryStateAbi,
      functionName: 'getLaunchedToken',
      args: [tokenAddress as Address],
      blockNumber,
    }) as { phase?: unknown; exists?: unknown } | undefined;
    if (!launched?.exists || typeof launched.phase !== 'number') return null;
    return launched.phase;
  } catch (error) {
    if (isFunctionAbsent(error)) return null;
    throw error;
  }
}

/**
 * Non-archive fallback for an active (unswept) curve: anchors at the current on-chain reserves and
 * rewinds every indexed trade in reverse using exact BigInt arithmetic, enforcing:
 *   1. On-chain factory `phase === 0` (active curve, not swept/graduated) when factoryAddress is known,
 *   2. Non-negative `realQuoteReserve` (`cursor.quote >= virtualQuote`) after EVERY rewind step,
 *   3. Constant-product invariant monotonicity (`prev.quote * prev.token >= cursor.quote * cursor.token`),
 *   4. 0-wei match against `virtualQuote` (and `expectedInitialTokenReserve` when known) at t=0.
 * Any violation fails closed so missing or trailing trades never corrupt prices or checkpoints.
 */
const MIN_PREWINDOW_NONDUST_RAW = 10_000n;

function assertExactCurveStep(
  before: CurveReserves,
  trade: DueTrade,
  feeTax?: { feeRaw: bigint; taxRaw: bigint },
): void {
  if (trade.sourceEvent === 'BuybackLocked') {
    const expectedTokens = (trade.quoteAmountRaw * before.token) / (before.quote + trade.quoteAmountRaw);
    if (expectedTokens !== trade.tokenAmountRaw) {
      throw new Error(`Rewound buyback equation mismatch (expected ${expectedTokens}, got ${trade.tokenAmountRaw}) at ${trade.txHash}:${trade.logIndex}`);
    }
    return;
  }
  if (!feeTax) throw new Error(`Missing raw curve trade row for ${trade.txHash}:${trade.logIndex}`);
  if (trade.side === 'buy') {
    const netQuote = trade.quoteAmountRaw - feeTax.feeRaw - feeTax.taxRaw;
    const expectedTokens = (netQuote * before.token) / (before.quote + netQuote);
    if (expectedTokens !== trade.tokenAmountRaw) {
      throw new Error(`Rewound buy equation mismatch (expected ${expectedTokens}, got ${trade.tokenAmountRaw}) at ${trade.txHash}:${trade.logIndex}`);
    }
    return;
  }
  const grossQuote = trade.quoteAmountRaw + feeTax.feeRaw + feeTax.taxRaw;
  const expectedGrossQuote = (trade.tokenAmountRaw * before.quote) / (before.token + trade.tokenAmountRaw);
  if (expectedGrossQuote !== grossQuote) {
    throw new Error(`Rewound sell equation mismatch (expected ${expectedGrossQuote}, got ${grossQuote}) at ${trade.txHash}:${trade.logIndex}`);
  }
}

export async function priceActiveCurveFromLatestReserves(
  client: UsdPriceClient,
  launch: Pick<DueLaunch, 'curveAddress' | 'tokenDecimals' | 'quoteAssetDecimals'> & Partial<Pick<DueLaunch, 'factoryAddress' | 'tokenAddress'>>,
  dueTrades: readonly DueTrade[],
  feeTaxByTrade: ReadonlyMap<string, { feeRaw: bigint; taxRaw: bigint }>,
  expectedInitialTokenReserve?: bigint,
  options: { preWindow?: boolean } = {},
): Promise<{ anchorBlock: bigint; reserves: CurveReserves; updates: { txHash: string; logIndex: number; priceNumeratorRaw: string; priceDenominatorRaw: string }[] }> {
  if (dueTrades.length === 0) throw new Error('Cannot rewind empty trade list');
  if (!client.getBlockNumber) throw new Error('Historical state unavailable and RPC client lacks getBlockNumber()');
  const last = dueTrades[dueTrades.length - 1]!;
  // Anchor at last.blockNumber FIRST when RPC state is still retained (zero trailing-trade race against newer blocks);
  // fall back to RPC head `currentBlock` only if `last.blockNumber` was pruned.
  const readAnchor = async (blockNumber: bigint) => Promise.all([
    readCurveState(client, launch.curveAddress, 'quoteReserve', blockNumber),
    readCurveState(client, launch.curveAddress, 'tokenReserve', blockNumber),
    readCurveState(client, launch.curveAddress, 'realQuoteReserve', blockNumber),
    launch.factoryAddress && launch.tokenAddress
      ? readCurvePhaseAtBlock(client, launch.factoryAddress, launch.tokenAddress, blockNumber)
      : Promise.resolve(null),
  ]);
  let anchorBlock = last.blockNumber;
  let quoteReserve: bigint | null;
  let tokenReserve: bigint | null;
  let realQuoteReserve: bigint | null;
  let phase: number | null;
  try {
    [quoteReserve, tokenReserve, realQuoteReserve, phase] = await readAnchor(anchorBlock);
  } catch (error) {
    if (!isHistoricalStateUnavailable(error)) throw error;
    const currentBlock = await client.getBlockNumber();
    if (last.blockNumber > currentBlock) {
      throw new Error(`Latest trade block ${last.blockNumber} is ahead of RPC head ${currentBlock}`, { cause: error });
    }
    anchorBlock = currentBlock;
    [quoteReserve, tokenReserve, realQuoteReserve, phase] = await readAnchor(anchorBlock);
  }
  if (phase !== null && phase !== 0) {
    throw new Error(`Curve phase ${phase} at block ${anchorBlock} is no longer active`);
  }
  if (quoteReserve === null || tokenReserve === null || realQuoteReserve === null
    || quoteReserve <= 0n || quoteReserve < realQuoteReserve || tokenReserve <= 0n) {
    throw new Error(`Current curve reserves unavailable at block ${anchorBlock}`);
  }
  const virtualQuote = quoteReserve - realQuoteReserve;
  const finalReserves: CurveReserves = { quote: quoteReserve, token: tokenReserve };
  const updates = new Array<{ txHash: string; logIndex: number; priceNumeratorRaw: string; priceDenominatorRaw: string }>(dueTrades.length);
  let cursor: CurveReserves = finalReserves;
  let hasNonDustTrade = false;
  for (let i = dueTrades.length - 1; i >= 0; i -= 1) {
    const trade = dueTrades[i]!;
    const afterReserves = cursor;
    updates[i] = { txHash: trade.txHash, logIndex: trade.logIndex, ...priceFromReserves(afterReserves, launch.tokenDecimals, launch.quoteAssetDecimals) };
    let feeTax: { feeRaw: bigint; taxRaw: bigint } | undefined;
    if (trade.sourceEvent === 'BuybackLocked') {
      cursor = rewindCurveBuyback(afterReserves, { quoteSpentRaw: trade.quoteAmountRaw, tokensLockedRaw: trade.tokenAmountRaw });
    } else {
      feeTax = feeTaxByTrade.get(`${trade.txHash.toLowerCase()}:${trade.logIndex}`);
      if (!feeTax) throw new Error(`Missing raw curve trade row for ${trade.txHash}:${trade.logIndex}`);
      cursor = rewindCurveEvent(afterReserves, {
        side: trade.side as 'buy' | 'sell',
        quoteAmountRaw: trade.quoteAmountRaw, tokenAmountRaw: trade.tokenAmountRaw, ...feeTax,
      });
    }
    if (cursor.quote < virtualQuote) {
      throw new Error(`Rewound quote reserve ${cursor.quote} dropped below virtual quote ${virtualQuote} at trade ${trade.txHash}:${trade.logIndex}`);
    }
    if (afterReserves.quote * afterReserves.token < cursor.quote * cursor.token) {
      throw new Error(`Rewound invariant k increased (${cursor.quote * cursor.token} > ${afterReserves.quote * afterReserves.token}) at trade ${trade.txHash}:${trade.logIndex}`);
    }
    if (options.preWindow) {
      assertExactCurveStep(cursor, trade, feeTax);
      if (trade.quoteAmountRaw >= MIN_PREWINDOW_NONDUST_RAW && trade.tokenAmountRaw >= MIN_PREWINDOW_NONDUST_RAW) {
        hasNonDustTrade = true;
      }
    }
  }
  if (options.preWindow) {
    if (!hasNonDustTrade) {
      throw new Error(`Pre-window curve rewind lacks a non-dust trade to verify reserves at block ${anchorBlock}`);
    }
    if (cursor.quote < virtualQuote || cursor.token <= 0n) {
      throw new Error(`Pre-window rewound reserves invalid (${cursor.quote}, ${cursor.token}) at block ${anchorBlock}`);
    }
  } else {
    if (cursor.quote !== virtualQuote) {
      throw new Error(`Rewound initial quote reserve ${cursor.quote} differs from virtual quote ${virtualQuote} at block ${anchorBlock}: a trade is missing`);
    }
    if (expectedInitialTokenReserve !== undefined && cursor.token !== expectedInitialTokenReserve) {
      throw new Error(`Rewound initial token reserve ${cursor.token} differs from launch supply ${expectedInitialTokenReserve} at block ${anchorBlock}: a trade is missing`);
    }
  }
  return { anchorBlock, reserves: finalReserves, updates };
}

async function readCurveState(client: UsdPriceClient, curve: string, functionName: 'quoteReserve' | 'tokenReserve' | 'realQuoteReserve',
  blockNumber: bigint): Promise<bigint | null> {
  try {
    const value = await client.readContract({ address: curve as Address, abi: curveStateAbi, functionName, blockNumber });
    return typeof value === 'bigint' ? value : null;
  } catch (error) {
    if (isFunctionAbsent(error)) return null;
    throw error;
  }
}

// Some curves start with a virtual quote reserve (EAR: 1.68 ETH): the contract's quoteReserve() is the virtual part plus the real deposits, so a
// replay that starts from zero quote prices every trade wrongly (checked: first trade paid 1.8e-9 per token, replay said 7e-11). The virtual part
// never changes, so reading it once at the launch block anchors the replay. A curve without realQuoteReserve() has none.
async function readVirtualQuote(client: UsdPriceClient, launch: DueLaunch): Promise<bigint> {
  const [total, real] = await Promise.all([
    readCurveState(client, launch.curveAddress, 'quoteReserve', launch.launchBlock),
    readCurveState(client, launch.curveAddress, 'realQuoteReserve', launch.launchBlock)]);
  return total !== null && real !== null && total > real ? total - real : 0n;
}

// A replay from the start must end where the chain says the curve was after that trade's block: otherwise a trade is missing (a gap the fast
// lane left, a history Envio has not reached) or the start was wrong, and writing those prices would be wrong data, not missing data.
async function assertReplayMatchesChain(client: UsdPriceClient, launch: DueLaunch, reserves: CurveReserves, blockNumber: bigint): Promise<void> {
  const [quote, token] = await Promise.all([
    readCurveState(client, launch.curveAddress, 'quoteReserve', blockNumber), readCurveState(client, launch.curveAddress, 'tokenReserve', blockNumber)]);
  if (quote === null || token === null) return; // a curve that cannot report its reserves cannot be checked
  if (quote !== reserves.quote || token !== reserves.token) {
    throw new Error(`Replayed reserves differ from the chain at block ${blockNumber} (quote ${reserves.quote} vs ${quote}, token ${reserves.token} vs ${token}): a trade is missing or the start is wrong`);
  }
}

async function readSweepBlock(pool: Pool, chainId: number, tokenAddress: string): Promise<bigint | null> {
  const result = await pool.query(
    `SELECT min(block_number) AS block FROM lifecycle_transitions WHERE chain_id = $1 AND token_address = $2 AND phase = 1`, [chainId, tokenAddress]);
  const block = result.rows[0]?.block;
  return block === null || block === undefined ? null : BigInt(String(block));
}

function priceFromReserves(reserves: CurveReserves, tokenDecimals: number, quoteAssetDecimals: number):
{ priceNumeratorRaw: string; priceDenominatorRaw: string } {
  return {
    priceNumeratorRaw: (reserves.quote * 10n ** BigInt(tokenDecimals)).toString(),
    priceDenominatorRaw: (reserves.token * 10n ** BigInt(quoteAssetDecimals)).toString(),
  };
}

// Replays a launch's curve trades from their own event amounts (be/src/launchpads/pons/v2/curve.ts)
// to price them — no per-trade RPC call. The only RPC call is totalSupply() when a launch's
// checkpoint doesn't exist yet, because every V2 curve starts with the full supply and 0 quote
// (verified live against an active and a graduated launch; see the 2026-10-06 plan).
export async function applyCurvePricingOnce(pool: Pool, envioPool: EnvioReadSource, client: UsdPriceClient, limit: number,
  now: Date, tables: CurvePricingTables = DEFAULT_TABLES, concurrency = 1): Promise<{ processed: number; pricedTrades: number; failed: number }> {
  const due = await findDueLaunches(pool, limit, backedOffKeys(now.getTime()));
  // Detect whether `v2-curve` history backfill still lags behind `tail`:
  // 1) Defer older launches whose trades are still incomplete until `v2-curve` history catches up
  //    (avoids doomed rewind attempts burning Envio Cloud GraphQL quota in a 5s retry loop),
  //    while still pricing brand-new live `tail` launches immediately.
  // 2) Any transient failure on a live tail launch during backfill gets a 5s retry instead of 60m backoff.
  const backfillGapByChain = new Map<number, bigint>();
  if (due.length > 0) {
    try {
      const gapRows = await pool.query(`
        SELECT h.chain_id, coalesce(t.processed_watermark, 0) AS tail_wm
        FROM envio_sync_cursors h
        JOIN envio_sync_cursors t ON t.chain_id = h.chain_id AND t.stream = h.stream AND t.lane = 'tail'
        WHERE h.stream = 'v2-curve' AND h.lane = 'history'
          AND coalesce(h.processed_watermark, -1) < coalesce(t.processed_watermark, 0) - 500
      `);
      for (const r of gapRows.rows) backfillGapByChain.set(Number(r.chain_id), BigInt(String(r.tail_wm)));
    } catch { /* table may not exist in isolated unit tests; fall back to normal backoff */ }
  }
  const activeDue = due.filter((launch) => {
    const tailWm = backfillGapByChain.get(launch.chainId);
    if (tailWm === undefined) return true;
    const liveFloor = tailWm > 500n ? tailWm - 500n : 0n;
    return launch.launchBlock >= liveFloor;
  });
  let pricedTrades = 0;
  let failed = 0;
  // Launches are independent (own trades, own checkpoint) and each one waits on several archive RPC reads, so they run side by side.
  await mapWithConcurrency(activeDue, Math.max(1, concurrency), async (launch) => {
    try {
      const checkpoint = await readCheckpoint(pool, launch.chainId, launch.tokenAddress);
      let reserves: CurveReserves;
      let afterBlock: bigint;
      let afterLogIndex: number;
      let fromScratch = false;
      let useLatestAnchor = false;
      let useGraduatedExecutionFallback = false;
      let anchorBlock: bigint | null = null;
      let launchInitialSupply: bigint | undefined;
      const historyStart = historyStartBlockFromEnv();
      const isPreWindow = historyStart !== null && indexedFromBlockFromEnv() === null && launch.launchBlock < historyStart;
      const sweepBlock = checkpoint ? null : await readSweepBlock(pool, launch.chainId, launch.tokenAddress);
      if (checkpoint) {
        reserves = checkpoint.reserves; afterBlock = checkpoint.lastBlockNumber; afterLogIndex = checkpoint.lastLogIndex;
      } else if (isPreWindow && sweepBlock === null && client.getBlockNumber) {
        afterBlock = 0n; afterLogIndex = -1; fromScratch = true;
        useLatestAnchor = true;
        reserves = { quote: 0n, token: 0n };
      } else {
        afterBlock = 0n; afterLogIndex = -1; fromScratch = true;
        try {
          // The curve starts with the supply minted at launch. Reading the supply now would miss every token burned since (checked on 3 curves: the
          // gap was exactly the burned 123,000 / 1,066,006 / 19,200,000 tokens), and the replay would never match the chain.
          const [totalSupply, virtualQuote] = await Promise.all([
            readTotalSupplyAtBlock(client, launch.tokenAddress as `0x${string}`, launch.launchBlock),
            readVirtualQuote(client, launch),
          ]);
          if (totalSupply === null) throw new Error('totalSupply() unavailable');
          launchInitialSupply = totalSupply;
          reserves = { quote: virtualQuote, token: totalSupply };
        } catch (error) {
          if (sweepBlock === null && isHistoricalStateUnavailable(error) && client.getBlockNumber) {
            useLatestAnchor = true;
            reserves = { quote: 0n, token: 0n };
          } else if (sweepBlock !== null && isHistoricalStateUnavailable(error)) {
            // Non-archive RPC fallback for permanently closed (swept/graduated) V2 curves whose launchBlock state was pruned:
            // use each canonical event's exact BigInt execution price (`quoteAmountRaw / tokenAmountRaw`) directly instead of failing forever.
            useGraduatedExecutionFallback = true;
            reserves = { quote: 0n, token: 0n };
          } else {
            throw error;
          }
        }
      }
      const dueTrades = await readDueTrades(pool, launch.chainId, launch.tokenAddress, afterBlock, afterLogIndex);
      if (dueTrades.length === 0) return;
      const feeTaxByTrade = useGraduatedExecutionFallback
        ? new Map<string, { feeRaw: bigint; taxRaw: bigint }>()
        : await readFeeTaxBatch(pool, envioPool, tables.rawCurveTradeTable, launch.chainId,
          dueTrades.filter((trade) => trade.sourceEvent !== 'BuybackLocked'));
      let updates: { txHash: string; logIndex: number; priceNumeratorRaw: string; priceDenominatorRaw: string }[] = [];
      const last = dueTrades[dueTrades.length - 1]!;
      if (useGraduatedExecutionFallback) {
        for (const trade of dueTrades) {
          const exec = curveTradeExecutionPrice(trade.quoteAmountRaw, trade.tokenAmountRaw, launch.tokenDecimals, launch.quoteAssetDecimals);
          if (exec) {
            updates.push({
              txHash: trade.txHash,
              logIndex: trade.logIndex,
              priceNumeratorRaw: exec.priceNumeratorRaw.toString(),
              priceDenominatorRaw: exec.priceDenominatorRaw.toString(),
            });
          }
        }
      } else if (useLatestAnchor) {
        const anchored = await priceActiveCurveFromLatestReserves(client, launch, dueTrades, feeTaxByTrade, undefined, { preWindow: isPreWindow });
        anchorBlock = anchored.anchorBlock;
        reserves = anchored.reserves;
        updates = dueTrades.map((trade, index) => {
          const exec = trade.sourceEvent === 'BuybackLocked'
            ? null
            : curveTradeExecutionPrice(trade.quoteAmountRaw, trade.tokenAmountRaw, launch.tokenDecimals, launch.quoteAssetDecimals);
          return exec
            ? { txHash: trade.txHash, logIndex: trade.logIndex, priceNumeratorRaw: exec.priceNumeratorRaw.toString(), priceDenominatorRaw: exec.priceDenominatorRaw.toString() }
            : anchored.updates[index]!;
        });
      } else {
        // A sweep empties the curve in the block it happens, which can be the block of its last trade: the end-of-block state then no longer
        // matches a replay of trades. Keep the reserves as they stood before that block and check the chain at the block before it instead.
        let beforeSweep: CurveReserves | null = null;
        let beforeSweepCaptured = false;
        for (const trade of dueTrades) {
          if (sweepBlock !== null && !beforeSweepCaptured && trade.blockNumber >= sweepBlock) {
            beforeSweep = reserves; beforeSweepCaptured = true;
          }
          if (trade.sourceEvent === 'BuybackLocked') {
            reserves = replayCurveBuyback(reserves, { quoteSpentRaw: trade.quoteAmountRaw, tokensLockedRaw: trade.tokenAmountRaw });
            updates.push({ txHash: trade.txHash, logIndex: trade.logIndex,
              ...priceFromReserves(reserves, launch.tokenDecimals, launch.quoteAssetDecimals) });
          } else {
            const feeTax = feeTaxByTrade.get(`${trade.txHash.toLowerCase()}:${trade.logIndex}`);
            if (!feeTax) throw new Error(`Missing raw curve trade row for ${trade.txHash}:${trade.logIndex}`);
            reserves = replayCurveEvent(reserves, { side: trade.side as 'buy' | 'sell',
              quoteAmountRaw: trade.quoteAmountRaw, tokenAmountRaw: trade.tokenAmountRaw, ...feeTax });
            const exec = curveTradeExecutionPrice(trade.quoteAmountRaw, trade.tokenAmountRaw, launch.tokenDecimals, launch.quoteAssetDecimals);
            updates.push({ txHash: trade.txHash, logIndex: trade.logIndex,
              ...(exec
                ? { priceNumeratorRaw: exec.priceNumeratorRaw.toString(), priceDenominatorRaw: exec.priceDenominatorRaw.toString() }
                : priceFromReserves(reserves, launch.tokenDecimals, launch.quoteAssetDecimals)) });
          }
        }
        if (fromScratch) {
          if (sweepBlock !== null && last.blockNumber >= sweepBlock) {
            // Nothing to compare when the sweep is in the launch block itself (no earlier state exists);
            // on pruned non-archive RPCs, accept the replay when sweepBlock - 1 state is no longer retained.
            if (sweepBlock - 1n >= launch.launchBlock) {
              try {
                await assertReplayMatchesChain(client, launch, beforeSweep ?? reserves, sweepBlock - 1n);
              } catch (error) {
                if (!isHistoricalStateUnavailable(error)) throw error;
              }
            }
          } else {
            try {
              await assertReplayMatchesChain(client, launch, reserves, last.blockNumber);
            } catch (error) {
              if (sweepBlock === null && isHistoricalStateUnavailable(error) && client.getBlockNumber) {
                const anchored = await priceActiveCurveFromLatestReserves(client, launch, dueTrades, feeTaxByTrade, launchInitialSupply);
                anchorBlock = anchored.anchorBlock;
                reserves = anchored.reserves;
                updates = dueTrades.map((trade, index) => {
                  const exec = trade.sourceEvent === 'BuybackLocked'
                    ? null
                    : curveTradeExecutionPrice(trade.quoteAmountRaw, trade.tokenAmountRaw, launch.tokenDecimals, launch.quoteAssetDecimals);
                  return exec
                    ? { txHash: trade.txHash, logIndex: trade.logIndex, priceNumeratorRaw: exec.priceNumeratorRaw.toString(), priceDenominatorRaw: exec.priceDenominatorRaw.toString() }
                    : anchored.updates[index]!;
                });
              } else {
                throw error;
              }
            }
          }
        }
      }
      const dbClient = await pool.connect();
      try {
        await dbClient.query('BEGIN');
        // Serialize unconditionally against concurrent `dropCurveCheckpointPassedBy` in `incrementalSync`
        // (including initial replays when `checkpoint === null`, and concurrent trades inside `(after, last]`
        // where `DELETE ... WHERE (last_block_number, last_log_index) > (trade)` would match 0 rows and take no lock).
        await dbClient.query(
          `SELECT pg_advisory_xact_lock($1::int, hashtext('curve_cp:' || $2::text))`,
          [launch.chainId, launch.tokenAddress.toLowerCase()],
        );
        // One statement for every price of the replay (it used to be one round trip per trade).
        const updateResult = await dbClient.query(
          `UPDATE trades t SET price_numerator_raw = u.numerator, price_denominator_raw = u.denominator
           FROM unnest($2::text[], $3::int[], $4::text[], $5::text[]) AS u(tx_hash, log_index, numerator, denominator)
           WHERE t.chain_id = $1 AND t.tx_hash = u.tx_hash AND t.log_index = u.log_index`,
          [launch.chainId, updates.map((update) => update.txHash), updates.map((update) => update.logIndex),
            updates.map((update) => update.priceNumeratorRaw), updates.map((update) => update.priceDenominatorRaw)]);
        // Verify no trade was inserted/deleted/replaced inside the replayed window (or below the checkpoint,
        // which drops/changes the checkpoint row) while we were replaying off-transaction. Checking
        // exact trade count AND update rowCount rather than `price_numerator_raw IS NULL` is mandatory because
        // CurveBuy / CurveSell rows are pre-priced at ingest time — an un-replayed concurrent trade or reorg
        // replacement would still corrupt the reserve checkpoint and BuybackLocked prices.
        if (checkpoint !== null) {
          const cpCheck = await dbClient.query(
            `SELECT last_block_number, last_log_index FROM launch_curve_reserves
             WHERE chain_id = $1 AND token_address = $2 FOR UPDATE`,
            [launch.chainId, launch.tokenAddress]);
          const cpRow = cpCheck.rows[0] as { last_block_number: string; last_log_index: number } | undefined;
          if (!cpRow || BigInt(cpRow.last_block_number) !== afterBlock || Number(cpRow.last_log_index) !== afterLogIndex) {
            await dbClient.query('ROLLBACK');
            await dbClient.query(`DELETE FROM launch_curve_reserves WHERE chain_id = $1 AND token_address = $2`, [launch.chainId, launch.tokenAddress]);
            return;
          }
        }
        const missedCheckBlock = anchorBlock !== null ? anchorBlock : last.blockNumber;
        const missedCheckLogIndex = anchorBlock !== null ? 2_147_483_647 : last.logIndex;
        const windowCount = await dbClient.query(
          `SELECT count(*)::int AS cnt FROM trades t JOIN venues v ON v.id = t.venue_id
           WHERE t.chain_id = $1 AND t.token_address = $2 AND v.kind = 'curve' AND v.official = true
             AND t.source_event IN ('CurveBuy', 'CurveSell', 'BuybackLocked')
             AND (t.block_number, t.log_index) > ($3, $4)
             AND (t.block_number, t.log_index) <= ($5, $6)`,
          [launch.chainId, launch.tokenAddress, afterBlock.toString(), afterLogIndex, missedCheckBlock.toString(), missedCheckLogIndex]);
        if (Number(windowCount.rows[0]?.cnt ?? 0) !== dueTrades.length || (updateResult.rowCount ?? 0) !== updates.length) {
          // Roll back stale trade prices BEFORE dropping the checkpoint so wrong prices/reserves are never committed.
          await dbClient.query('ROLLBACK');
          await dbClient.query(`DELETE FROM launch_curve_reserves WHERE chain_id = $1 AND token_address = $2`, [launch.chainId, launch.tokenAddress]);
          return;
        }
        await dbClient.query(
          `INSERT INTO launch_curve_reserves (chain_id, token_address, quote_reserve_raw, token_reserve_raw, last_block_number, last_log_index, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (chain_id, token_address) DO UPDATE SET
             quote_reserve_raw = EXCLUDED.quote_reserve_raw, token_reserve_raw = EXCLUDED.token_reserve_raw,
             last_block_number = EXCLUDED.last_block_number, last_log_index = EXCLUDED.last_log_index, updated_at = EXCLUDED.updated_at`,
          [launch.chainId, launch.tokenAddress, reserves.quote.toString(), reserves.token.toString(),
            last.blockNumber.toString(), last.logIndex, now]);
        if (updates.length > 0) {
          await dbClient.query('SELECT pg_notify($1, $2)', ['launchpad_events', JSON.stringify({
            type: 'launch.changed', chainId: launch.chainId, tokenAddress: launch.tokenAddress, refreshStats: true,
          })]);
        }
        await dbClient.query('COMMIT');
      } catch (error) {
        await dbClient.query('ROLLBACK');
        throw error;
      } finally {
        dbClient.release();
      }
      pricedTrades += updates.length;
      failures.delete(launchKeyOf(launch.chainId, launch.tokenAddress));
    } catch (error) {
      // One launch's bad data (or a transient RPC failure for its first totalSupply read) must not
      // block the rest of the batch: back it off and retry later.
      failed += 1;
      recordFailure(launchKeyOf(launch.chainId, launch.tokenAddress), now.getTime(), backfillGapByChain.has(launch.chainId));
      console.error(`Curve pricing failed for ${launch.chainId}:${launch.tokenAddress}:`, error instanceof Error ? error.message : error);
    }
  });
  return { processed: activeDue.length, pricedTrades, failed };
}
