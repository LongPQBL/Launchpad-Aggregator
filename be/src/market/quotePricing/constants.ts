/**
 * Conservative staleness ceiling shared across trade valuation, USD candles, and live USD pricing:
 * Chainlink 24h-heartbeat feeds (e.g. USDG/USD, tokenized equities) routinely land 10-45s after
 * 86,400s due to OCR consensus and L2 inclusion delay, so we allow a 5-minute heartbeat jitter
 * margin (24h 5m = 86,700s) while still rejecting genuinely stale feeds.
 */
export const MAX_PRICE_AGE_SECONDS = 24 * 60 * 60 + 5 * 60;
