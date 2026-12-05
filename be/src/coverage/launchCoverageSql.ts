import type { Pool } from 'pg';
import { DEFAULT_CHAIN_ID } from '../chains/registry.js';
import { getLifecycleSourceMappings } from '../launchpads/registry.js';

// A source counts as caught up when it is within COVERAGE_HEAD_TOLERANCE_BLOCKS of the head (default 0:
// exactly at the head). With a rate-limited indexer that always trails the head by a few blocks, a small
// tolerance keeps price/volume visible, the number then being as of that block instead of withheld.
const headTolerance = Number.parseInt(process.env.COVERAGE_HEAD_TOLERANCE_BLOCKS ?? '0', 10);
export const COVERAGE_HEAD_TOLERANCE_BLOCKS = Number.isSafeInteger(headTolerance) && headTolerance > 0
  ? BigInt(headTolerance) : 0n;

// The factory (launch) and lifecycle sources carry a launch's existence and phase, not its trades, and a trade is covered by the fast lane once Envio
// has handed over. So they may trail the head by this much more than a trade stream before a launch counts as incomplete: it keeps prices, volumes and
// stats from freezing for as long as the indexer is held back by the provider's rate limit, yet still flags a source that is hours behind.
const factoryTolerance = Number.parseInt(process.env.COVERAGE_FACTORY_TOLERANCE_BLOCKS ?? '50000', 10);
export const COVERAGE_FACTORY_TOLERANCE_BLOCKS = Number.isSafeInteger(factoryTolerance) && factoryTolerance > 0 ? factoryTolerance : 0;

const SAFE_IDENTIFIER = /^[a-z0-9._:-]+$/i;
const SAFE_COLUMN_REF = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/i;
function assertSafeSqlLiteral(value: string, label: string): string {
  if (!SAFE_IDENTIFIER.test(value)) throw new Error(`Unsafe ${label} identifier in launchpad registry: ${value}`);
  return value;
}

/** Parameterized safe-head query for any chain (`$1` = `chainId`). */
export function safeHeadSql(chainIdParamIndex = 1): string {
  if (!Number.isSafeInteger(chainIdParamIndex) || chainIdParamIndex < 1) {
    throw new Error(`Invalid chainIdParamIndex: ${chainIdParamIndex}`);
  }
  return `SELECT GREATEST(
  (SELECT max(number) FROM observed_blocks WHERE chain_id = $${chainIdParamIndex}::integer),
  (SELECT head_block FROM envio_chain_progress WHERE chain_id = $${chainIdParamIndex}::integer)
) - ${COVERAGE_HEAD_TOLERANCE_BLOCKS} AS safe_head`;
}

/** Correlated per-launch safe-head SQL expression for multi-chain list/search queries (`l.chain_id`). */
export function perChainSafeHeadExpr(chainIdColumn = 'l.chain_id'): string {
  if (!SAFE_COLUMN_REF.test(chainIdColumn)) throw new Error(`Unsafe chainIdColumn SQL reference: ${chainIdColumn}`);
  return `(GREATEST(
    (SELECT max(number) FROM observed_blocks WHERE chain_id = ${chainIdColumn}),
    (SELECT head_block FROM envio_chain_progress WHERE chain_id = ${chainIdColumn})
  ) - ${COVERAGE_HEAD_TOLERANCE_BLOCKS})`;
}

/** Default-chain safe-head SQL kept for single-chain callers and backwards compatibility. */
export const SAFE_HEAD_SQL = `SELECT GREATEST(
  (SELECT max(number) FROM observed_blocks WHERE chain_id = ${DEFAULT_CHAIN_ID}),
  (SELECT head_block FROM envio_chain_progress WHERE chain_id = ${DEFAULT_CHAIN_ID})
) - ${COVERAGE_HEAD_TOLERANCE_BLOCKS} AS safe_head`;

export async function readSafeHead(pool: Pick<Pool, 'query'>, chainId: number = DEFAULT_CHAIN_ID): Promise<bigint | null> {
  const result = await pool.query(safeHeadSql(1), [chainId]);
  return result.rows[0]?.safe_head === null || result.rows[0]?.safe_head === undefined ? null : BigInt(String(result.rows[0].safe_head));
}

function lifecycleUnionSql(): string {
  return getLifecycleSourceMappings().map((mapping) => {
    if (!Number.isSafeInteger(mapping.chainId) || mapping.chainId <= 0) {
      throw new Error(`Invalid lifecycle chainId in launchpad registry: ${mapping.chainId}`);
    }
    const sourceId = assertSafeSqlLiteral(mapping.sourceId, 'lifecycle sourceId');
    const platform = assertSafeSqlLiteral(mapping.platform, 'lifecycle platform');
    const version = assertSafeSqlLiteral(mapping.protocolVersion, 'lifecycle protocolVersion');
    return `      UNION ALL SELECT '${sourceId}', NULL::text WHERE l.chain_id = ${mapping.chainId} AND l.platform = '${platform}' AND l.protocol_version = '${version}'`;
  }).join('\n');
}

// Per-launch coverage, not the global chain-wide coverage: a launch's 24h volume/price/candles are
// complete only if ITS OWN factory, registered lifecycle source (if any) and official venue trade
// sources are each certified to safe head — not every source ever discovered for the whole chain.
// Pass `'per_chain'` instead of a positional parameter index when a query spans multiple chains so
// every launch is compared against its own chain's safe head.
export function launchCoverageSql(headParamIndex: number | 'per_chain', options: { tradesOnly?: boolean; factoryToleranceBlocks?: number } = {}): string {
  const tolerance = options.factoryToleranceBlocks ?? COVERAGE_FACTORY_TOLERANCE_BLOCKS;
  if (!Number.isSafeInteger(tolerance) || tolerance < 0) throw new Error(`Invalid factoryToleranceBlocks: ${tolerance}`);
  if (headParamIndex !== 'per_chain' && (!Number.isSafeInteger(headParamIndex) || headParamIndex < 1)) {
    throw new Error(`Invalid headParamIndex: ${headParamIndex}`);
  }
  const headExpr = headParamIndex === 'per_chain' ? perChainSafeHeadExpr('l.chain_id') : `$${headParamIndex}::bigint`;
  const lifecycleClauses = lifecycleUnionSql();
  // `tradesOnly`: only the official venue's trade stream has to be current, not the factory or lifecycle source. For a chart of one venue's trades
  // those two cannot change a bucket: a trade-free bucket there really is $0, where waiting on them left every empty bucket "unavailable" for as long as
  // Envio trailed the head (the trades themselves are covered by the fast lane).
  const sources = options.tradesOnly
    ? `SELECT v.source_id AS id, v.id AS venue_id
      FROM venues v WHERE v.chain_id = l.chain_id AND v.token_address = l.token_address AND v.official = true`
    : `SELECT l.source_id AS id, NULL::text AS venue_id
${lifecycleClauses ? `${lifecycleClauses}\n` : ''}      UNION ALL SELECT v.source_id, v.id
      FROM venues v WHERE v.chain_id = l.chain_id AND v.token_address = l.token_address AND v.official = true`;
  return `(
    SELECT ${headExpr} IS NOT NULL AND count(*) = count(src.id)
      AND coalesce(bool_and(
        src.confirmed_to_block >= ${headExpr} - (CASE WHEN req.venue_id IS NULL THEN ${tolerance} ELSE 0 END)
        OR (req.venue_id IS NOT NULL
          AND lane.coverage_block >= ${headExpr}
          AND venue_lane.envio_bridge_block <= src.confirmed_to_block)
      ), false)
    FROM (
      ${sources}
    ) req
    LEFT JOIN sources src ON src.id = req.id AND src.chain_id = l.chain_id
    LEFT JOIN fast_lane_state lane ON lane.chain_id = l.chain_id
    LEFT JOIN fast_lane_venue_coverage venue_lane
      ON venue_lane.chain_id = l.chain_id AND venue_lane.venue_id = req.venue_id
  )`;
}
