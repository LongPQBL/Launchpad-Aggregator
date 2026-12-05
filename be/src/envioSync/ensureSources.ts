import { sources } from '../db/schema.js';
import type { DbOrTx } from '../db/client.js';
import { getAllStaticSourceSeeds } from '../launchpads/registry.js';

/**
 * Launches, venues and lifecycle rows point at a `sources` row, and nothing else creates the static ones: the old RPC indexer
 * that used to seed them is gone. A fresh database would otherwise fail its first launch insert on a foreign key. Idempotent —
 * an existing row (and its progress) is never touched. `fromBlock` is the indexed window's first block, when there is one.
 * Seeds every launchpad registered in `be/src/launchpads/registry.ts` for `chainId`.
 */
export async function ensureRegisteredSources(db: DbOrTx, chainId: number, fromBlock: bigint | null): Promise<void> {
  const rows = getAllStaticSourceSeeds(chainId);
  if (rows.length === 0) return;
  await db.insert(sources).values(rows.map((row) => {
    const startBlock = fromBlock !== null && fromBlock > row.startBlock ? fromBlock : row.startBlock;
    return {
      id: row.id,
      chainId,
      version: row.version,
      factoryAddress: row.factoryAddress,
      startBlock,
      scannedToBlock: startBlock,
      confirmedToBlock: startBlock,
      status: 'backfilling',
    };
  })).onConflictDoNothing();
}

/** Backwards-compatible alias for `ensureRegisteredSources`. */
export const ensurePonsSources = ensureRegisteredSources;
