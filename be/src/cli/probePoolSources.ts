import { createDatabase } from '../db/client.js';
import { EnvioGraphqlClient } from '../envioSync/envioGraphql.js';
import { comparePonsPoolSourceParity, comparePoolSourceWindow, recordPoolSourceParity, rpcSourceLogReader } from '../pools/parity.js';
import type { AdditionalPoolProtocol } from '../pools/sourceRegistry.js';

const arg1 = process.argv[2];
const autoMode = arg1 === '--auto' || process.argv.includes('--auto');
const requestedProtocols: AdditionalPoolProtocol[] = autoMode
  ? (arg1 === 'uniswap_v3' || arg1 === 'uniswap_v2' ? [arg1] : ['uniswap_v3', 'uniswap_v2'])
  : [arg1 as AdditionalPoolProtocol];

const from = process.argv[3];
const to = process.argv[4];
const samplePoolAddress = process.argv[5];
if (!autoMode && (!['uniswap_v3', 'uniswap_v2'].includes(arg1 ?? '') || !from || !to || !samplePoolAddress)) {
  throw new Error('Usage: npm run pools:parity -- --auto | uniswap_v3|uniswap_v2 fromBlock toBlock samplePoolAddress');
}
const envioGraphqlUrl = process.env.ENVIO_GRAPHQL_URL;
if (!envioGraphqlUrl) throw new Error('ENVIO_GRAPHQL_URL is required');
const appUrl = process.env.DATABASE_URL;
if (!appUrl) throw new Error('DATABASE_URL is required');
const envio = new EnvioGraphqlClient({ endpoint: envioGraphqlUrl, token: process.env.ENVIO_GRAPHQL_TOKEN || undefined });
const { db, pool } = createDatabase(appUrl);
const rpc = rpcSourceLogReader(process.env.RH_HTTP_RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com');

try {
  const progress = await pool.query('SELECT head_block FROM envio_chain_progress WHERE chain_id=4663');
  const head = progress.rows[0]?.head_block === null || progress.rows[0]?.head_block === undefined
    ? 0n : BigInt(String(progress.rows[0].head_block));
  const safeHead = head > 500n ? head - 500n : 0n;

  if (!autoMode) {
    const protocol = requestedProtocols[0]!;
    const report = await comparePoolSourceWindow(envio, rpc, {
      protocol, chainId: 4663, fromBlock: BigInt(from!), toBlock: BigInt(to!), samplePoolAddress: samplePoolAddress!,
    });
    const status = process.env.POOL_PARITY_APPLY === 'true'
      ? await recordPoolSourceParity(db, report, 4663, safeHead) : 'read_only';
    console.log(JSON.stringify({ ...report, status, safeHead: safeHead.toString() }));
    if (!report.complete) process.exitCode = 1;
  } else {
    const windowFrom = safeHead > 9_999n ? safeHead - 9_999n : 0n;
    for (const protocol of requestedProtocols) {
      const candidate = (await pool.query<{ pool_id: string; creation_block: string; swap_count: string }>(
        `SELECT pt.pool_id, pc.block_number::text AS creation_block, count(*)::text AS swap_count
         FROM pool_trades pt
         JOIN pool_catalog pc ON pc.chain_id = pt.chain_id AND pc.protocol = pt.protocol AND pc.pool_id = pt.pool_id AND pc.verified = true
         WHERE pt.chain_id = 4663 AND pt.protocol = $1
           AND pt.block_number >= $2 AND pt.block_number <= $3
         GROUP BY pt.pool_id, pc.block_number
         ORDER BY count(*) DESC, pt.pool_id ASC
         LIMIT 1`,
        [protocol, windowFrom.toString(), safeHead.toString()],
      )).rows[0];
      if (!candidate) {
        console.log(JSON.stringify({ protocol, skipped: true, reason: 'no swaps in head window', fromBlock: windowFrom.toString(), toBlock: safeHead.toString() }));
        continue;
      }
      const report = await comparePonsPoolSourceParity(envio, rpc, {
        protocol,
        chainId: 4663,
        fromBlock: windowFrom,
        toBlock: safeHead,
        samplePoolAddress: candidate.pool_id,
        sampleCreationBlock: BigInt(candidate.creation_block),
      });
      const status = process.env.POOL_PARITY_APPLY === 'true'
        ? await recordPoolSourceParity(db, report, 4663, safeHead) : 'read_only';
      console.log(JSON.stringify({ ...report, samplePoolAddress: candidate.pool_id, status, safeHead: safeHead.toString() }));
      if (!report.complete) process.exitCode = 1;
    }
  }
} finally { await envio.end(); await pool.end(); }
