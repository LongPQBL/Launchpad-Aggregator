import type { Pool } from 'pg';
import { sql } from 'drizzle-orm';
import { DEFAULT_CHAIN_ID } from '../chains/registry.js';
import type { Database } from '../db/client.js';
import { envioChainProgress } from '../db/schema.js';
import { isEnvioGraphqlClient, type EnvioReadSource } from './envioGraphql.js';

const SAFE_TABLE_PATTERN = /^(?:[A-Za-z_][A-Za-z0-9_]*|"[A-Za-z_][A-Za-z0-9_]*")\.(?:[A-Za-z_][A-Za-z0-9_]*|"[A-Za-z_][A-Za-z0-9_]*")$/;
function assertSafeTable(tableName: string): void {
  if (!SAFE_TABLE_PATTERN.test(tableName)) {
    throw new Error(`Unsafe or unrecognized Envio table identifier: ${tableName}`);
  }
}

export async function readEnvioProgress(
  envioPool: EnvioReadSource,
  tableName = 'envio.chain_metadata',
  chainId: number = DEFAULT_CHAIN_ID,
): Promise<{ processedBlock: bigint; headBlock: bigint }> {
  if (isEnvioGraphqlClient(envioPool)) {
    const { processedBlock, headBlock } = await envioPool.readProgress(chainId);
    return { processedBlock, headBlock };
  }
  assertSafeTable(tableName);
  const result = await envioPool.query(`SELECT latest_processed_block, block_height FROM ${tableName} WHERE chain_id = $1`, [chainId]);
  const row = result.rows[0] as { latest_processed_block: number | string | null; block_height: number | string | null } | undefined;
  if (!row || row.latest_processed_block === null || row.block_height === null) {
    throw new Error(`Envio chain progress is unavailable for chain ${chainId}`);
  }
  return { processedBlock: BigInt(row.latest_processed_block), headBlock: BigInt(row.block_height) };
}

// Mirrors Envio's own chain head into the app's own database (envio_chain_progress), so
// be/src/api/store.ts's safeHead()/coverage() can see it without the API process needing a second
// database connection to Envio's own Postgres. Written once per real-table sync cycle — see
// be/src/envioSync/syncAll.ts's runAllSyncsOnce.
export async function recordEnvioChainProgress(
  appDb: Database,
  chainId: number,
  headBlock: bigint,
  indexedFromBlock: bigint | null = historyStartBlockFromEnv(),
  options: { allowRollback?: boolean } = {},
): Promise<void> {
  await appDb.insert(envioChainProgress).values({ chainId, headBlock, indexedFromBlock })
    .onConflictDoUpdate({
      target: envioChainProgress.chainId,
      set: {
        headBlock: options.allowRollback ? headBlock : sql`GREATEST(${envioChainProgress.headBlock}, ${headBlock})`,
        indexedFromBlock,
        updatedAt: new Date(),
      },
    });
}

// ENVIO_INDEXED_FROM_BLOCK is set when Envio was started later than the chain's first relevant block (a short test window). Unset means
// full history, and nothing is withheld on its account.
export function indexedFromBlockFromEnv(env: NodeJS.ProcessEnv = process.env): bigint | null {
  const raw = env.ENVIO_INDEXED_FROM_BLOCK;
  if (raw === undefined || raw === '') return null;
  if (!/^\d+$/.test(raw)) throw new Error('ENVIO_INDEXED_FROM_BLOCK must be a block number');
  return BigInt(raw);
}

// ENVIO_HISTORY_START_BLOCK seeds fresh history-lane cursors at a recent block (e.g. 10M blocks behind head)
// without withholding pre-window launches discovered on-demand when recent/live swaps touch older active tokens.
export function historyStartBlockFromEnv(env: NodeJS.ProcessEnv = process.env): bigint | null {
  const raw = env.ENVIO_HISTORY_START_BLOCK;
  if (raw !== undefined && raw !== '') {
    if (!/^\d+$/.test(raw)) throw new Error('ENVIO_HISTORY_START_BLOCK must be a block number');
    return BigInt(raw);
  }
  return indexedFromBlockFromEnv(env);
}

export interface EnvioRawLaunchDbRow {
  id: string;
  chainId: number;
  tokenAddress: string;
  deployerAddress: string;
  pairTokenAddress: string;
  poolAddress: string;
  factoryAddress: string;
  blockNumber: string;
  blockHash: string;
  txHash: string;
  logIndex: number;
}

export interface EnvioRawSwapDbRow {
  id: string;
  chainId: number;
  poolAddress: string;
  txFrom: string;
  amount0: string;
  amount1: string;
  sqrtPriceX96: string;
  blockNumber: string;
  blockHash: string;
  txHash: string;
  logIndex: number;
  timestamp: number;
}

// Table/schema name is empirically confirmed in Task 1 Step 7 / Task 2 Step 7 against a real
// self-hosted Envio deployment. Caller-supplied (not env-read here) so production code defaults to
// the real schema and only a test explicitly opts into a throwaway fixture schema — see
// runSync.ts's DEFAULT_ENVIO_TABLES and runSync.integration.test.ts's explicit override.
// Ordered by (blockNumber, logIndex) so a mid-run failure always fails on the same row deterministically
// (be/src/envioSync/runSync.ts's error messages name the failing row) instead of a random insertion order.
export async function readAllRawLaunches(envioPool: Pool, tableName: string): Promise<EnvioRawLaunchDbRow[]> {
  assertSafeTable(tableName);
  const result = await envioPool.query(`SELECT * FROM ${tableName} ORDER BY "blockNumber", "logIndex"`);
  return result.rows as EnvioRawLaunchDbRow[];
}

export async function readAllRawSwaps(envioPool: Pool, tableName: string): Promise<EnvioRawSwapDbRow[]> {
  assertSafeTable(tableName);
  const result = await envioPool.query(`SELECT * FROM ${tableName} ORDER BY "blockNumber", "logIndex"`);
  return result.rows as EnvioRawSwapDbRow[];
}
