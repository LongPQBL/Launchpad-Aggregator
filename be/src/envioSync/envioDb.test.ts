import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { readAllRawLaunches, readAllRawSwaps, readEnvioProgress } from './envioDb.js';

function fakePool(rows: unknown[] = []): { pool: Pool; query: ReturnType<typeof vi.fn> } {
  const query = vi.fn(async () => ({ rows }));
  return { pool: { query } as unknown as Pool, query };
}

describe('envioDb SQL identifier validation & parameterized queries', () => {
  it('reads Envio progress with a parameterized chainId for valid schema.table identifiers', async () => {
    const { pool, query } = fakePool([{ latest_processed_block: '12345', block_height: '12350' }]);
    const progress = await readEnvioProgress(pool, 'envio.chain_metadata', 8453);
    expect(progress).toEqual({ processedBlock: 12345n, headBlock: 12350n });
    expect(query).toHaveBeenCalledWith(
      'SELECT latest_processed_block, block_height FROM envio.chain_metadata WHERE chain_id = $1',
      [8453],
    );
  });

  it('accepts quoted schema/table names used by Envio Hasura/HyperIndex tables', async () => {
    const { pool, query } = fakePool([]);
    await readAllRawLaunches(pool, 'envio."RawLaunch"');
    await readAllRawSwaps(pool, '"public"."RawSwap"');
    expect(query).toHaveBeenNthCalledWith(1, 'SELECT * FROM envio."RawLaunch" ORDER BY "blockNumber", "logIndex"');
    expect(query).toHaveBeenNthCalledWith(2, 'SELECT * FROM "public"."RawSwap" ORDER BY "blockNumber", "logIndex"');
  });

  it('rejects unsafe table identifiers before executing any SQL query', async () => {
    const { pool, query } = fakePool();
    const unsafe = [
      'envio.chain_metadata; DROP TABLE users;--',
      'envio."RawLaunch" UNION SELECT * FROM pg_shadow',
      'chain_metadata',
      'envio.bad-name',
      'envio."RawLaunch"/**/WHERE 1=1',
      '',
    ];
    for (const bad of unsafe) {
      await expect(readEnvioProgress(pool, bad)).rejects.toThrow(/Unsafe or unrecognized Envio table identifier/);
      await expect(readAllRawLaunches(pool, bad)).rejects.toThrow(/Unsafe or unrecognized Envio table identifier/);
      await expect(readAllRawSwaps(pool, bad)).rejects.toThrow(/Unsafe or unrecognized Envio table identifier/);
    }
    expect(query).not.toHaveBeenCalled();
  });
});
