import type { Pool } from 'pg';

const Q192 = 2n ** 192n;
const CHUNK_SIZE = 2_000;
const DEFAULT_BATCH_LIMIT = 10_000;

export interface RepriceV4Result {
  updatedTrades: number;
  refreshedLaunches: number;
}

/**
 * Self-heals official Uniswap V4 launch trades whose `price_numerator_raw`/`price_denominator_raw`
 * were stored as NULL because the `v4-swap` stream ingested them before metadata enrichment
 * populated `token_decimals` and `quote_asset_decimals`.
 *
 * Uses the exact BigInt formula from `transformV4.ts` against the already-persisted `pool_trades`
 * `sqrt_price_x96` and `pool_catalog` `currency0`/`currency1` (zero external RPC or Envio calls).
 * Bounded by `limit` and ordered canonically by `(chain_id, tx_hash, log_index)` so it uses
 * `trades_null_price_v4_idx`, avoids deadlocks, and never holds exclusive sync gates.
 */
export async function repriceNullPricedV4TradesFromPoolTrades(
  pool: Pool,
  chainId?: number,
  limit = DEFAULT_BATCH_LIMIT,
): Promise<RepriceV4Result> {
  const safeLimit = Math.max(1, Math.min(50_000, Math.floor(limit)));
  const rows = (await pool.query<{
    chain_id: number;
    tx_hash: string;
    log_index: number;
    token_address: string;
    token_decimals: number;
    quote_asset_decimals: number;
    currency0: string;
    currency1: string;
    sqrt_price_x96: string;
  }>(
    `SELECT t.chain_id, t.tx_hash, t.log_index, t.token_address,
            l.token_decimals, l.quote_asset_decimals,
            pc.currency0, pc.currency1, pt.sqrt_price_x96::text AS sqrt_price_x96
     FROM trades t
     JOIN venues v ON v.id = t.venue_id AND v.kind = 'v4_pool' AND v.official = true
     JOIN launches l ON l.chain_id = t.chain_id AND l.token_address = t.token_address
     JOIN pool_trades pt ON pt.chain_id = t.chain_id AND pt.protocol = 'uniswap_v4'
       AND pt.pool_id = lower(v.ref)
       AND pt.tx_hash = t.tx_hash AND pt.log_index = t.log_index
     JOIN pool_catalog pc ON pc.chain_id = pt.chain_id AND pc.protocol = pt.protocol AND pc.pool_id = pt.pool_id
     WHERE ($1::int IS NULL OR t.chain_id = $1)
       AND t.source_event = 'Swap'
       AND (t.price_numerator_raw IS NULL OR t.price_denominator_raw IS NULL)
       AND l.token_decimals IS NOT NULL
       AND l.quote_asset_decimals IS NOT NULL
       AND l.token_decimals BETWEEN 0 AND 36
       AND l.quote_asset_decimals BETWEEN 0 AND 36
       AND (
         (lower(l.token_address) = lower(pc.currency0) AND lower(l.quote_asset_address) = lower(pc.currency1))
         OR (lower(l.token_address) = lower(pc.currency1) AND lower(l.quote_asset_address) = lower(pc.currency0))
       )
       AND pt.sqrt_price_x96 > 0
     ORDER BY t.chain_id ASC, t.tx_hash ASC, t.log_index ASC
     LIMIT $2`,
    [chainId ?? null, safeLimit],
  )).rows;

  if (rows.length === 0) return { updatedTrades: 0, refreshedLaunches: 0 };

  const updates: { chainId: number; txHash: string; logIndex: number; num: string; den: string }[] = [];

  for (const row of rows) {
    const sqrtPriceX96 = BigInt(row.sqrt_price_x96);
    if (sqrtPriceX96 <= 0n) continue;
    const tokenLower = row.token_address.toLowerCase();
    const c0Lower = row.currency0.toLowerCase();
    const c1Lower = row.currency1.toLowerCase();
    if (tokenLower !== c0Lower && tokenLower !== c1Lower) continue;
    const sqrtSquared = sqrtPriceX96 * sqrtPriceX96;
    const tokenIsCurrency0 = tokenLower === c0Lower;
    const num = (tokenIsCurrency0 ? sqrtSquared : Q192) * 10n ** BigInt(row.token_decimals);
    const den = (tokenIsCurrency0 ? Q192 : sqrtSquared) * 10n ** BigInt(row.quote_asset_decimals);
    updates.push({
      chainId: Number(row.chain_id),
      txHash: row.tx_hash,
      logIndex: Number(row.log_index),
      num: num.toString(),
      den: den.toString(),
    });
  }

  let updatedTrades = 0;
  const touchedLaunches = new Map<string, { chainId: number; tokenAddress: string }>();
  for (let i = 0; i < updates.length; i += CHUNK_SIZE) {
    const chunk = updates.slice(i, i + CHUNK_SIZE);
    const res = await pool.query<{ chain_id: number; token_address: string }>(
      `UPDATE trades t
       SET price_numerator_raw = u.num, price_denominator_raw = u.den
       FROM unnest($1::int[], $2::text[], $3::int[], $4::text[], $5::text[])
         AS u(chain_id, tx_hash, log_index, num, den)
       WHERE t.chain_id = u.chain_id AND t.tx_hash = u.tx_hash AND t.log_index = u.log_index
         AND (t.price_numerator_raw IS NULL OR t.price_denominator_raw IS NULL)
       RETURNING t.chain_id, t.token_address`,
      [
        chunk.map((u) => u.chainId),
        chunk.map((u) => u.txHash),
        chunk.map((u) => u.logIndex),
        chunk.map((u) => u.num),
        chunk.map((u) => u.den),
      ],
    );
    updatedTrades += res.rowCount ?? 0;
    for (const r of res.rows) {
      const tokenAddress = String(r.token_address).toLowerCase();
      const key = `${r.chain_id}:${tokenAddress}`;
      if (!touchedLaunches.has(key)) {
        touchedLaunches.set(key, { chainId: Number(r.chain_id), tokenAddress });
      }
    }
  }

  let refreshedLaunches = 0;
  // Deterministic ascending order prevents lock deadlocks with concurrent launch_stats workers.
  const launchList = [...touchedLaunches.values()].sort(
    (a, b) => a.chainId - b.chainId || a.tokenAddress.localeCompare(b.tokenAddress),
  );
  for (let i = 0; i < launchList.length; i += CHUNK_SIZE) {
    const chunk = launchList.slice(i, i + CHUNK_SIZE);
    const res = await pool.query(
      `UPDATE launch_stats s
       SET refresh_requested_at = now()
       FROM unnest($1::int[], $2::text[]) AS u(chain_id, token_address)
       WHERE s.chain_id = u.chain_id AND s.token_address = u.token_address`,
      [chunk.map((l) => l.chainId), chunk.map((l) => l.tokenAddress)],
    );
    refreshedLaunches += res.rowCount ?? 0;
  }

  return { updatedTrades, refreshedLaunches };
}
