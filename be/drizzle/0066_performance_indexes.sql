CREATE INDEX IF NOT EXISTS "pool_tvl_snapshots_latest_idx"
  ON "pool_tvl_snapshots" ("chain_id", "protocol", "pool_id", "block_number" DESC)
  INCLUDE ("tvl_usd") WHERE "tvl_usd" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "venues_official_pool_ref_idx"
  ON "venues" ("chain_id", "ref")
  WHERE "official" = true AND "kind" IN ('v4_pool', 'v3_pool');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trades_null_price_v4_idx"
  ON "trades" ("chain_id", "tx_hash", "log_index")
  WHERE ("price_numerator_raw" IS NULL OR "price_denominator_raw" IS NULL) AND "source_event" = 'Swap';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "launch_stats_tvl_usd_idx"
  ON "launch_stats" (((("stats"->>'tvlUsd')::numeric)) DESC NULLS LAST, "chain_id", "token_address")
  WHERE ("stats"->>'tvlUsd') ~ '^-?[0-9]+(\.[0-9]+)?$';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "launch_stats_fdv_usd_idx"
  ON "launch_stats" (((("stats"->>'fdvUsd')::numeric)) DESC NULLS LAST, "chain_id", "token_address")
  WHERE ("stats"->>'fdvUsd') ~ '^-?[0-9]+(\.[0-9]+)?$';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "launch_stats_change_1h_idx"
  ON "launch_stats" (((("stats"->>'change1h')::numeric)) DESC NULLS LAST, "chain_id", "token_address")
  WHERE ("stats"->>'change1h') ~ '^-?[0-9]+(\.[0-9]+)?$';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "launch_stats_change_1d_idx"
  ON "launch_stats" (((("stats"->>'change1d')::numeric)) DESC NULLS LAST, "chain_id", "token_address")
  WHERE ("stats"->>'change1d') ~ '^-?[0-9]+(\.[0-9]+)?$';
