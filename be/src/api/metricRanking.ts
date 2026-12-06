import type { Pool } from 'pg';
import { launchCoverageSql } from '../coverage/launchCoverageSql.js';
import { decodeMetricCursor, encodeMetricCursor, MAX_METRIC_OFFSET, type LaunchSort, type SortDirection } from './metricCursor.js';

export interface MetricRankingInput {
  sort: LaunchSort;
  direction: SortDirection;
  chainId?: number | number[];
  platform?: string | string[];
  status?: string;
  search?: string;
  cursor?: string;
  limit: number;
  headBlock: bigint | null;
  since: number;
  /** When true (multi-chain query), evaluate each launch against its own chain's safe head instead of a single `headBlock`. */
  perChainHead?: boolean;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export async function readMetricRankingPage(pool: Pool, input: MetricRankingInput): Promise<{ rows: Record<string, unknown>[]; nextCursor: string | null }> {
  const offset = input.cursor ? decodeMetricCursor(input.cursor, input.sort, input.direction).offset : 0;
  // Age increases as the launch block gets older, so its display direction is the reverse of block order.
  const sqlDirection = input.sort === 'recent'
    ? input.direction === 'asc' ? 'DESC' : 'ASC'
    : input.direction === 'asc' ? 'ASC' : 'DESC';
  // Only launches with cached stats can have a non-NULL stat value; every other launch sorts as NULL, in recency order. So for the stat sorts the
  // launches with stats are ranked on their own (a handful of rows) and only as many of the others as the page can reach are read in recency
  // order, instead of joining, evaluating and sorting every launch.
  const statSort = input.sort === 'fdvUsd' || input.sort === 'tvlUsd' || input.sort === 'change1h' || input.sort === 'change1d';
  const volumeJoinSql = statSort ? '' : 'LEFT JOIN launch_volume24h_usd vr ON vr.chain_id = l.chain_id AND vr.token_address = l.token_address';
  const baseParams: unknown[] = [input.chainId === undefined ? null : [input.chainId].flat(), input.platform === undefined ? null : [input.platform].flat(),
    input.status ?? null, input.search ? escapeLike(input.search) : null, input.since, input.limit + 1, offset];
  const params: unknown[] = [...baseParams, ...(statSort ? [input.limit + 1 + offset] : [])];
  const fastParams: unknown[] = [...baseParams];
  const coverageExpr = input.perChainHead ? launchCoverageSql('per_chain') : launchCoverageSql(params.push(input.headBlock?.toString() ?? null));
  const fastCoverageExpr = input.perChainHead ? launchCoverageSql('per_chain') : launchCoverageSql(fastParams.push(input.headBlock?.toString() ?? null));
  const inWindowSql = process.env.API_ONLY_IN_WINDOW_ENTITIES === 'true'
    ? 'AND l.launch_block >= COALESCE((SELECT ecp.indexed_from_block FROM envio_chain_progress ecp WHERE ecp.chain_id = l.chain_id), 0)'
    : '';
  const filters = `JOIN sources src ON src.id = l.source_id
      LEFT JOIN launch_stats st ON st.chain_id = l.chain_id AND st.token_address = l.token_address
      ${volumeJoinSql}
      WHERE ($1::integer[] IS NULL OR l.chain_id = ANY($1))
        AND ($2::text[] IS NULL OR l.platform = ANY($2))
        ${inWindowSql}
        AND l.name IS NOT NULL AND l.symbol IS NOT NULL
        AND ($3::text IS NULL OR l.lifecycle_status = $3)
        AND ($4::text IS NULL OR l.name ILIKE '%' || $4 || '%' ESCAPE '\\' OR l.symbol ILIKE '%' || $4 || '%' ESCAPE '\\')`;
  const officialVolumeRaw = `(SELECT COALESCE(sum(t.quote_amount_raw), 0)::text FROM trades t
         WHERE t.chain_id = l.chain_id AND t.token_address = l.token_address AND t.timestamp >= $5
           AND t.venue_id IN (SELECT v.id FROM venues v WHERE v.chain_id = l.chain_id AND v.token_address = l.token_address AND v.official = true)) AS official_volume_raw`;
  let result;
  if (statSort) {
    // Ranking by a stored figure must not compute, for every launch that has stats (thousands once the stats worker has covered them), the coverage check
    // (about 2 ms each) and the day's trade sum: the order needs only the stored value, so the page is picked first and only its rows get the expensive columns
    // (a fdv sort took 92 s that way). A launch whose coverage lapses after its stats were stored keeps its rank and shows no value (the page still applies the
    // coverage rule to what it displays).
    // Fast path: because NULLS LAST always ranks every non-null stat strictly before any NULL stat (both ASC and DESC), probe the partial expression index
    // on (st.stats->>'<sort>') IS NOT NULL first. Only fall back to the full union when the page reaches into the NULL tail.
    const numericRegex = `^-?[0-9]+(\\.[0-9]+)?$`;
    const rankValue = (alias: string) => `CASE WHEN (${alias}.cached_stats->>'${input.sort}') ~ '${numericRegex}' THEN (${alias}.cached_stats->>'${input.sort}')::numeric END`;
    const nonNullExpr = `(st.stats->>'${input.sort}')`;
    // Match the partial index predicate exactly; inside fastPage all values are non-null so
    // ASC NULLS FIRST allows PostgreSQL to backward-scan the DESC NULLS LAST index.
    const fastNullsOrder = sqlDirection === 'ASC' ? 'NULLS FIRST' : 'NULLS LAST';
    const fastFilters = `JOIN sources src ON src.id = l.source_id
      WHERE ($1::integer[] IS NULL OR l.chain_id = ANY($1))
        AND ($2::text[] IS NULL OR l.platform = ANY($2))
        ${inWindowSql}
        AND l.name IS NOT NULL AND l.symbol IS NOT NULL
        AND ($3::text IS NULL OR l.lifecycle_status = $3)
        AND ($4::text IS NULL OR l.name ILIKE '%' || $4 || '%' ESCAPE '\\' OR l.symbol ILIKE '%' || $4 || '%' ESCAPE '\\')
        AND ${nonNullExpr} ~ '${numericRegex}'`;
    const fastPage = await pool.query(`
      WITH page AS (
        SELECT l.chain_id, l.token_address, l.launch_block AS block_number, l.launch_tx_hash AS tx_hash, l.launch_log_index AS log_index,
          st.stats AS cached_stats
        FROM launch_stats st
        JOIN launches l ON l.chain_id = st.chain_id AND l.token_address = st.token_address
        ${fastFilters}
        ORDER BY (${nonNullExpr})::numeric ${sqlDirection} ${fastNullsOrder}, l.launch_block DESC, l.launch_tx_hash DESC, l.launch_log_index DESC
        LIMIT $6 OFFSET $7
      )
      SELECT l.*, l.launch_block AS block_number, l.launch_tx_hash AS tx_hash, l.launch_log_index AS log_index,
        page.cached_stats, vr.volume_usd, vr.rank_category, vr.window_end,
        ${officialVolumeRaw},
        ${fastCoverageExpr} AS launch_coverage_complete
      FROM page JOIN launches l ON l.chain_id = page.chain_id AND l.token_address = page.token_address
      LEFT JOIN launch_volume24h_usd vr ON vr.chain_id = l.chain_id AND vr.token_address = l.token_address
      ORDER BY ${rankValue('page')} ${sqlDirection} NULLS LAST, page.block_number DESC, page.tx_hash DESC, page.log_index DESC`, fastParams);
    if (fastPage.rows.length > input.limit) {
      result = fastPage;
    } else {
      result = await pool.query(`
        WITH base AS (
          (SELECT l.chain_id, l.token_address, l.launch_block AS block_number, l.launch_tx_hash AS tx_hash, l.launch_log_index AS log_index,
              st.stats AS cached_stats
            FROM launches l ${filters} AND st.stats IS NOT NULL)
          UNION ALL
          (SELECT l.chain_id, l.token_address, l.launch_block, l.launch_tx_hash, l.launch_log_index,
              st.stats
            FROM launches l ${filters} AND st.stats IS NULL
            ORDER BY l.launch_block DESC, l.launch_tx_hash DESC, l.launch_log_index DESC LIMIT $8)
        ), page AS (
          SELECT base.* FROM base
          ORDER BY ${rankValue('base')} ${sqlDirection} NULLS LAST, base.block_number DESC, base.tx_hash DESC, base.log_index DESC
          LIMIT $6 OFFSET $7
        )
        SELECT l.*, l.launch_block AS block_number, l.launch_tx_hash AS tx_hash, l.launch_log_index AS log_index,
          page.cached_stats, vr.volume_usd, vr.rank_category, vr.window_end,
          ${officialVolumeRaw},
          ${coverageExpr} AS launch_coverage_complete
        FROM page JOIN launches l ON l.chain_id = page.chain_id AND l.token_address = page.token_address
        LEFT JOIN launch_volume24h_usd vr ON vr.chain_id = l.chain_id AND vr.token_address = l.token_address
        ORDER BY ${rankValue('page')} ${sqlDirection} NULLS LAST, page.block_number DESC, page.tx_hash DESC, page.log_index DESC`, params);
    }
  } else {
    const pageOrderExpr = input.sort === 'volume24hUsd' ? 'vr.volume_usd' : 'l.launch_block::numeric';
    const outerOrderExpr = input.sort === 'volume24hUsd' ? 'page.volume_usd' : 'page.block_number::numeric';
    result = await pool.query(`
      WITH page AS (
        SELECT l.chain_id, l.token_address, l.launch_block AS block_number, l.launch_tx_hash AS tx_hash, l.launch_log_index AS log_index,
          st.stats AS cached_stats, vr.volume_usd, vr.rank_category, vr.window_end
        FROM launches l ${filters}
        ORDER BY ${pageOrderExpr} ${sqlDirection} NULLS LAST,
          l.launch_block DESC, l.launch_tx_hash DESC, l.launch_log_index DESC
        LIMIT $6 OFFSET $7
      )
      SELECT l.*, l.launch_block AS block_number, l.launch_tx_hash AS tx_hash, l.launch_log_index AS log_index,
        page.cached_stats, page.volume_usd, page.rank_category, page.window_end,
        ${officialVolumeRaw},
        ${coverageExpr} AS launch_coverage_complete
      FROM page JOIN launches l ON l.chain_id = page.chain_id AND l.token_address = page.token_address
      ORDER BY ${outerOrderExpr} ${sqlDirection} NULLS LAST,
        page.block_number DESC, page.tx_hash DESC, page.log_index DESC`, params);
  }
  const rows = result.rows.slice(0, input.limit) as Record<string, unknown>[];
  const nextOffset = offset + input.limit;
  const nextCursor = result.rows.length > input.limit && nextOffset <= MAX_METRIC_OFFSET
    ? encodeMetricCursor({ version: 1, sort: input.sort, direction: input.direction, offset: nextOffset }) : null;
  return { rows, nextCursor };
}
