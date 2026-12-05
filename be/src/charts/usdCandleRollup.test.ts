import { describe, expect, it, vi } from 'vitest';
import { rebuildUsdCandles, USD_TRADE_SPOT_PRICE_SQL, USD_TRADE_VOLUME_SQL } from './usdCandleRollup.js';

describe('usdCandleRollup SQL contract', () => {
  it('computes USD candle prices from verified on-chain spot price rational, not execution quote/token ratio', () => {
    expect(USD_TRADE_SPOT_PRICE_SQL).toContain('t.price_numerator_raw::numeric * r.answer_raw::numeric');
    expect(USD_TRADE_SPOT_PRICE_SQL).toContain('t.price_denominator_raw::numeric * power(10::numeric, r.decimals)');
    expect(USD_TRADE_SPOT_PRICE_SQL).not.toContain('quote_amount_raw');
  });

  it('keeps USD trade volume computed from actual quote_amount_raw and guards non-positive oracle rounds', () => {
    expect(USD_TRADE_VOLUME_SQL).toContain('t.quote_amount_raw::numeric * r.answer_raw::numeric');
    expect(USD_TRADE_VOLUME_SQL).toContain('r.answer_raw <= 0');
    expect(USD_TRADE_SPOT_PRICE_SQL).toContain('r.answer_raw <= 0');
    expect(USD_TRADE_SPOT_PRICE_SQL).toContain('t.price_numerator_raw::numeric <= 0');
    expect(USD_TRADE_SPOT_PRICE_SQL).toContain('t.price_denominator_raw::numeric <= 0');
  });

  it('rebuilds 60s buckets with spot price and cascades to coarser intervals', async () => {
    const queries: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        return { rows: [], rowCount: 0 };
      }),
    };
    await rebuildUsdCandles(client as never, [{ chainId: 4663, tokenAddress: '0xabc', bucketStart: 1_800_000_000 }]);
    const insert60 = queries.find((sql) => sql.includes('INSERT INTO launch_usd_candle_buckets') && sql.includes('60, k.bucket_start'));
    expect(insert60).toBeDefined();
    expect(insert60).toContain('t.price_numerator_raw::numeric * r.answer_raw::numeric');
    expect(insert60).toContain('p.price IS NULL OR p.usd IS NULL');
    // 5 intervals (60, 300, 3600, 14400, 86400) * (DELETE + INSERT) = 10 statements
    expect(queries).toHaveLength(10);
  });
});
