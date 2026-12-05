import type { Pool } from 'pg';
import type { CursorPosition } from './incrementalCursor.js';

export interface RawPage {
  rows: Record<string, unknown>[];
  /** The last row's position, for the caller's next `after`; `null` when the page is empty. */
  lastPosition: CursorPosition | null;
}

export interface ReadRawPageInput {
  table: string;
  chainId: number;
  after: CursorPosition;
  fence: bigint;
  limit: number;
}

// Postgres cannot parameterize an identifier, so `table` is interpolated directly — this validates
// its shape (`schema."Entity"`, optionally quoting the schema) before that happens, rejecting anything
// with the characters needed to break out of an identifier (quotes, semicolons, whitespace, comments).
// A production caller only ever passes one of Envio's real `envio."RawX"` entity tables; the pattern
// also accepts a disposable fixture schema name (e.g. `envio_fixture_cursor."RawTestEvent"`) so tests
// can stand in for Envio's own Postgres without widening what counts as safe.
const SAFE_TABLE_PATTERN = /^(?:[A-Za-z_][A-Za-z0-9_]*|"[A-Za-z_][A-Za-z0-9_]*")\.(?:[A-Za-z_][A-Za-z0-9_]*|"[A-Za-z_][A-Za-z0-9_]*")$/;

function assertSafeTable(table: string): void {
  if (!SAFE_TABLE_PATTERN.test(table)) {
    throw new Error(`Unsafe or unrecognized raw table identifier: ${table}`);
  }
}

/** Point lookup by Envio's own `id`, for retrying one unresolved row — see unresolvedEvents.ts. */
export async function readRawRowById(envioPool: Pool, table: string, id: string): Promise<Record<string, unknown> | null> {
  assertSafeTable(table);
  const result = await envioPool.query(`SELECT * FROM ${table} WHERE id = $1`, [id]);
  return (result.rows[0] as Record<string, unknown> | undefined) ?? null;
}

const RAW_ID_BATCH_CHUNK = 2_000;

/** Batch lookup by Envio primary-key `id` (chunked at 2,000), returning a Map keyed by `id`. */
export async function readRawRowsByIds(
  envioPool: Pool,
  table: string,
  ids: readonly string[],
): Promise<Map<string, Record<string, unknown>>> {
  assertSafeTable(table);
  const found = new Map<string, Record<string, unknown>>();
  if (ids.length === 0) return found;
  const uniqueIds = [...new Set(ids)];
  for (let i = 0; i < uniqueIds.length; i += RAW_ID_BATCH_CHUNK) {
    const chunk = uniqueIds.slice(i, i + RAW_ID_BATCH_CHUNK);
    const result = await envioPool.query(`SELECT * FROM ${table} WHERE id = ANY($1::text[])`, [chunk]);
    for (const row of result.rows as Record<string, unknown>[]) {
      found.set(String(row.id), row);
    }
  }
  return found;
}

/**
 * Point lookup by (chainId, txHash, logIndex) — `trades` keeps that triple as its own primary key
 * but not Envio's raw sqrtPriceX96, so repricing a trade once decimals resolve (final review,
 * Critical 2) has to go back to Envio's raw row to recompute price, not just re-read `trades` itself.
 */
export async function readRawRowByTxLog(envioPool: Pool, table: string, chainId: number, txHash: string, logIndex: number): Promise<Record<string, unknown> | null> {
  assertSafeTable(table);
  const result = await envioPool.query(
    `SELECT * FROM ${table} WHERE "chainId" = $1 AND "txHash" = $2 AND "logIndex" = $3 LIMIT 1`,
    [chainId, txHash, logIndex],
  );
  return (result.rows[0] as Record<string, unknown> | undefined) ?? null;
}

/** Batch lookup of raw Envio rows by `(txHash, logIndex)` in a single query, keyed by `${txHash.toLowerCase()}:${logIndex}`. */
export async function readRawRowsByTxLogBatch(
  envioPool: Pool, table: string, chainId: number, keys: readonly { txHash: string; logIndex: number }[],
): Promise<Map<string, Record<string, unknown>>> {
  assertSafeTable(table);
  const found = new Map<string, Record<string, unknown>>();
  if (keys.length === 0) return found;
  const result = await envioPool.query(
    `SELECT r.* FROM ${table} r
     JOIN unnest($2::text[], $3::int[]) AS k(tx_hash, log_index)
       ON r."txHash" = k.tx_hash AND r."logIndex" = k.log_index
     WHERE r."chainId" = $1`,
    [chainId, keys.map((k) => k.txHash), keys.map((k) => k.logIndex)],
  );
  for (const row of result.rows as Record<string, unknown>[]) {
    found.set(`${String(row.txHash).toLowerCase()}:${Number(row.logIndex)}`, row);
  }
  return found;
}

export interface CanonicalEventKey { txHash: string; logIndex: number; blockHash: string }

/**
 * Every canonical event key Envio currently has in a bounded block window — used by
 * incrementalRepair.ts to diff against the app's own rows in the same (narrow, ~500-block) window.
 * Unlike readRawPage this is not cursor-paginated: the window is small by construction (the reorg
 * safety margin), so reading it whole is the point — repair needs the complete current picture, not
 * one page of it.
 */
export async function readRawWindowKeys(envioPool: Pool, table: string, chainId: number, windowStart: bigint, fence: bigint): Promise<CanonicalEventKey[]> {
  assertSafeTable(table);
  const result = await envioPool.query(
    `SELECT "txHash", "logIndex", "blockHash" FROM ${table} WHERE "chainId" = $1 AND "blockNumber" >= $2 AND "blockNumber" <= $3`,
    [chainId, windowStart.toString(), fence.toString()],
  );
  return (result.rows as { txHash: string; logIndex: number; blockHash: string }[])
    .map((row) => ({ txHash: String(row.txHash).toLowerCase(), logIndex: Number(row.logIndex), blockHash: String(row.blockHash).toLowerCase() }));
}

/**
 * Reads the next bounded page of an Envio raw-event table in strict (blockNumber, logIndex, id)
 * order, never past `fence` — the pass's own observed Envio-processed block. Ties on
 * (blockNumber, logIndex) break on `id` so pagination can never skip or duplicate a row.
 */
export async function readRawPage(envioPool: Pool, input: ReadRawPageInput): Promise<RawPage> {
  assertSafeTable(input.table);
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 10_000) {
    throw new Error(`Invalid raw page limit: ${input.limit}`);
  }
  const result = await envioPool.query(
    `SELECT * FROM ${input.table}
     WHERE "chainId" = $1
       AND "blockNumber" <= $2
       AND ("blockNumber", "logIndex", id) > ($3, $4, $5)
     ORDER BY "blockNumber" ASC, "logIndex" ASC, id ASC
     LIMIT $6`,
    [input.chainId, input.fence.toString(), input.after.blockNumber.toString(), input.after.logIndex, input.after.rawId, input.limit],
  );
  const rows = result.rows as Record<string, unknown>[];
  const last = rows[rows.length - 1];
  const lastPosition: CursorPosition | null = last
    ? { blockNumber: BigInt(String(last.blockNumber)), logIndex: Number(last.logIndex), rawId: String(last.id) }
    : null;
  return { rows, lastPosition };
}
