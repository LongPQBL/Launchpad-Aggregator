import { describe, expect, it } from 'vitest';
import { comparePonsPoolSourceParity, type SourceLogReader } from './parity.js';

const POOL_ADDR = '0xed50bdeea8adc232f159486192a4157281d722ff';
const BH_CREATE = `0x${'11'.repeat(32)}`;
const TX_CREATE = `0x${'22'.repeat(32)}`;
const BH_SWAP = `0x${'33'.repeat(32)}`;
const TX_SWAP = `0x${'44'.repeat(32)}`;
const BH_OTHER = `0x${'55'.repeat(32)}`;
const TX_OTHER = `0x${'66'.repeat(32)}`;

function fakeEnvio(opts: {
  creationRows: { blockHash: string; txHash: string; logIndex: number }[];
  windowFactoryRows: { blockHash: string; txHash: string; logIndex: number }[];
  swapRows: { blockHash: string; txHash: string; logIndex: number }[];
}) {
  return {
    query: async (sql: string) => {
      if (sql.includes('RawV3PoolCreated') && sql.includes('lower("poolAddress")')) return { rows: opts.creationRows };
      if (sql.includes('RawV3PoolCreated')) return { rows: opts.windowFactoryRows };
      if (sql.includes('RawV3Swap')) return { rows: opts.swapRows };
      return { rows: [] };
    },
  } as never;
}

describe('comparePonsPoolSourceParity', () => {
  it('passes when sampled pool swaps match RPC 1-for-1 and creation matches RPC even if non-Pons factory logs exist in head window', async () => {
    const rpc: SourceLogReader = {
      getLogs: async ({ address, fromBlock }) => {
        if (address.toLowerCase() === POOL_ADDR) {
          return [{ blockNumber: '100050', blockHash: BH_SWAP, transactionHash: TX_SWAP, logIndex: '7' }];
        }
        if (fromBlock === 50_000n) {
          return [{ blockNumber: '50000', blockHash: BH_CREATE, transactionHash: TX_CREATE, logIndex: '3' }];
        }
        // Unrelated non-Pons pool created in the head window (intentionally filtered by Envio).
        return [{ blockNumber: '100020', blockHash: BH_OTHER, transactionHash: TX_OTHER, logIndex: '1' }];
      },
    };
    const envio = fakeEnvio({
      creationRows: [{ blockHash: BH_CREATE, txHash: TX_CREATE, logIndex: 3 }],
      windowFactoryRows: [],
      swapRows: [{ blockHash: BH_SWAP, txHash: TX_SWAP, logIndex: 7 }],
    });
    const report = await comparePonsPoolSourceParity(envio, rpc, {
      protocol: 'uniswap_v3',
      chainId: 4663,
      fromBlock: 100_000n,
      toBlock: 101_000n,
      samplePoolAddress: POOL_ADDR,
      sampleCreationBlock: 50_000n,
    });
    expect(report).toMatchObject({
      protocol: 'uniswap_v3',
      factoryLogCount: 1,
      poolSwapLogCount: 1,
      complete: true,
      mismatches: [],
    });
  });

  it('fails closed when a canonical RPC swap is missing from Envio', async () => {
    const rpc: SourceLogReader = {
      getLogs: async ({ address, fromBlock }) => {
        if (address.toLowerCase() === POOL_ADDR) {
          return [{ blockNumber: '100050', blockHash: BH_SWAP, transactionHash: TX_SWAP, logIndex: '7' }];
        }
        if (fromBlock === 50_000n) {
          return [{ blockNumber: '50000', blockHash: BH_CREATE, transactionHash: TX_CREATE, logIndex: '3' }];
        }
        return [];
      },
    };
    const envio = fakeEnvio({
      creationRows: [{ blockHash: BH_CREATE, txHash: TX_CREATE, logIndex: 3 }],
      windowFactoryRows: [],
      swapRows: [],
    });
    const report = await comparePonsPoolSourceParity(envio, rpc, {
      protocol: 'uniswap_v3',
      chainId: 4663,
      fromBlock: 100_000n,
      toBlock: 101_000n,
      samplePoolAddress: POOL_ADDR,
      sampleCreationBlock: 50_000n,
    });
    expect(report.complete).toBe(false);
    expect(report.mismatches).toHaveLength(1);
    expect(report.mismatches[0]).toContain('pool swap missing from Envio');
  });
});
