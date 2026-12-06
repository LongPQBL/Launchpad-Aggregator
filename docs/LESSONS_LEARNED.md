# Lessons Learned — Pons Parity, Realtime Pipeline, Red-Team & Institutional UI

Permanent non-regression guardrails codified from live parity debugging, red-team security testing, and multi-agent adversarial review (`defi-protocol-auditor`, `web3-backend-reviewer`, `defi-visual-critic`).

---

## 1. Pons Data Parity & Exact BigInt Math

1. **Pre-priced curve trades & PostgreSQL `READ COMMITTED` write-skew:**
   - Synchronous execution pricing on `CurveBuy` / `CurveSell` eliminates 0-price / delayed-candle lag, but `curvePricing.ts` MUST NOT rely on `price_numerator_raw IS NULL` or row-only `FOR UPDATE` locks (which take zero locks when `checkpoint === null` or when `DELETE ... WHERE (last_block_number, last_log_index) > (trade)` matches 0 rows).
   - Serialize `dropCurveCheckpointPassedBy` (`incrementalSync.ts`, sorted deterministically by `(chainId, tokenAddress)` across multi-token pages) and `applyCurvePricingOnce` (`curvePricing.ts`) unconditionally on the same transaction-scoped per-launch advisory lock (`pg_advisory_xact_lock(chainId, hashtext('curve_cp:' || lower(tokenAddress)))`), and assert both `windowCount === dueTrades.length` AND `updateResult.rowCount === updates.length`.
2. **Circulating Market Cap vs FDV (`totalSupply - balanceOf(0x...dEaD)`):**
   - Distinguish genuine ERC-20 `balanceOf(DEAD)` reverts (treat burned balance as `0n`) from transient RPC/network failures (return `null` and evict from `ttlMemo` via `shouldCache`). Wrap mockable/async RPC calls in `Promise.resolve().then(...)` so synchronous non-Promise test doubles cannot crash `.then(...)`.
3. **Never pass raw PostgreSQL `numeric`-cast strings straight to `BigInt(...)`:**
   - PostgreSQL `power(10::numeric, ...)` / `numeric::text` writes exact integers with trailing zeros (e.g. `900000000000000000000000000.0000000000`). Always use `parseRawBigInt` (`be/src/market/price.ts`), which strips trailing `.0+` while still throwing on genuine non-zero fractions so precision is never silently truncated.
4. **Exact BigInt rational USD formatting (zero JS `Number` overflow or underflow):**
   - `computeFdvUsd` and `priceUsd` MUST multiply exact BigInt rationals (`multiplyRationalByUsd`) instead of converting `uint256` totals or tiny prices through `Number`, avoiding `> 2^1024` `Infinity`, scientific notation (`1e-9`), and silent underflow to `"0"` below `1e-18`.
5. **RPC-behind-launch guard & cache eviction:**
   - Require `minBlockNumber = max(launchBlock, venue.effectiveFromBlock)` before attributing `phase_unverified`, and evict transient null/unavailable results from bounded `ttlMemo` / `swrMemo` caches.
6. **Never enable `API_ONLY_IN_WINDOW_ENTITIES="true"` on production launch listings:**
   - Filtering out pre-window entities hides high-volume graduated Pons leaders (`NOVAAI`, `PONS`, `HMM`, `DELTA`, `ZZZ`, `ORBIO`) from `/launches`.

---

## 2. Pons V3 & Uniswap V4 Custom-Accounting Hooks

1. **Allowlist audited swap-fee-only hooks explicitly in `be/src/pools/lens.ts`:**
   - `PonsV3MemeHook` (`0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc`) sets `BEFORE_SWAP_RETURNS_DELTA` (bit 3) for fee capture while leaving liquidity-delta flags at `0` and holding `noOwnFunds === true`. Explicitly allowlisting this verified hook restores exact live `tvlUsd` while keeping unknown custom-accounting hooks fail-closed (`null`).
2. **Strict V3 hook, multicall & startup-restart activation invariants:**
   - Verify `row.hooks === expectedHook` before linking a V4 pool to a Pons V3 launch, guard against multiple official `v4_pool` rows per launch, iterate all matched `graduations`/`v3Rows` in `applyV4Initialize` for batched multicalls, partition `selectExistingLaunchTokens` by protocol version so V3 tokens never query `v2-lifecycle`, and trigger automatic `v4-initialize`/`v4-swap` rewind + negative-cache clear BOTH at runtime activation (`await onPonsV3Enabled()` BEFORE flipping `ponsV3SourcesReady = true`) AND at daemon startup whenever `RawLaunchV3` is ready yet `('v3-launch', 'history')` has no `processedWatermark`.
3. **Int24 tick spacing bound:**
   - Enforce `spacing <= 0x7fffff` (`MAX_INT24`) in `be/src/market/tvlReserves.ts`.

---

## 3. Sync, Reorg Safety & 100% Envio Cloud HTTP Realtime

1. **Cursor rewind boundary (`>` vs `>=`):**
   - Rewind checks in `incrementalRepair.ts` MUST compare `processedWatermark > rewindWatermark` and rewind the cursor to `start - 1n` (never `start`, which skips events at the exact rewind block).
2. **Above-fence retention strictly limited to `fast_lane_rows`:**
   - Only rows verified in `fast_lane_rows` are exempt from above-fence cleanup during reorg repair, preventing orphaned rolled-back trades from surviving repair.
3. **Isolate history `pageCache` from unfenced tail prefetch:**
   - Never share unfenced tail pages with fenced history sync queries.
4. **Fast SSE without RSC storms or paid RPC WSS:**
   - Emit `pool.changed` on V4/V3/V2 pool creation (`syncV4Pools.ts`, `syncV3V2Pools.ts`), preserve `coverageStatus` on unchanged replays, bust first-page caches immediately on mutation events, and enforce `64 KiB` SSE backpressure dropping + `reply.raw.on('close', release)` so slow or disconnected clients cannot leak memory or IP slots.
   - On the frontend, drive live list & detail updates via `useLiveFirstPage` (`skipRouterRefresh: true`, `150ms` throttle) with monotonic `requestId` / `tabRevisionRef` guards and `popstate` sync.

---

## 4. API, Proxy & Trading Input Security (Red-Team Hardening)

1. **Strict query parsing across all Fastify routes:**
   - Reject duplicate query parameter arrays (`?chainId=4663&chainId=1`) and PostgreSQL `int4` overflows (`> 2_147_483_647`) with HTTP `400` so malformed input never triggers PostgreSQL `500` errors.
   - Cap `metricCursor` offset (`<= 2_000`), enforce exact 2-part HMAC `volumeCursor` validation, and paginate keys in `metricRanking.ts` before joining expensive stats/volume tables.
   - Filter unaudited V3/V2 pools out of `searchStore.ts`, preserve `computed_at` on transient fallback in `launchStatsStore.ts`, and run `repriceNullPricedTrades` before `refresh_requested_at` & `notifyChanged` in `metadataEnrichment.ts`.
2. **`/api/rpc` proxy (`fe/src/lib/rpc-proxy.ts`):**
   - Allowlist read-only methods only (explicitly excluding `eth_getLogs` and all signing/admin/debug methods).
   - Rebuild/re-serialize validated JSON-RPC 2.0 objects to block duplicate-key JSON smuggling.
   - Charge `calls.length` tokens per batch to stop 20x batch rate-limit amplification.
   - Trust only a single explicitly configured `TRUSTED_CLIENT_IP_HEADER`, bound both request (`64 KiB`) and upstream response (`2 MiB`) streams, and sanitize upstream errors.
3. **`/api/logo` proxy (`fe/src/lib/logo-proxy.ts` & `route.ts`):**
   - Allow raster image content-types only (reject `image/svg+xml` to block librsvg/XSS DoS), cancel unread response bodies on rejection, enforce a concurrency semaphore (`<= 8`), write disk cache via atomic `tmp + rename` with pruning, and send `X-Content-Type-Options: nosniff` on all responses including `400`/`404`/`429`.
4. **Trading amount parsing (`fe/src/trading/amount.ts`):**
   - Disambiguate comma-thousands from European decimal separators, floor-truncate digits beyond token `decimals` (never round up above user balance), and bound `decimals` and `MAX_UINT256`.

---

## 5. Institutional Dual-Theme UI & Responsive Discipline

1. **Zero dark-only slabs in Light Mode:**
   - Every trade panel, token selector, settings popover, disabled CTA, chart backdrop, left fade, dim overlay, OHLC tooltip, and Lightweight Charts canvas MUST read semantic CSS tokens and react live via `MutationObserver` on `document.documentElement`.
2. **Single clean chart price badge:**
   - Pass `lastValueVisible: false, priceLineVisible: false` and `scaleMargins: { top: 0.12, bottom: 0.12 }` in Lightweight Charts when rendering a custom price pill so dual labels never collide and bottom price ticks never clip.
3. **Financial typography & 320px zero-overflow baseline:**
   - Format USD uniformly to 2 decimals (`$19.30`, `$0.00`, `<$0.01`, never `$0.0`), enforce `tabular-nums`, replace raw Unicode pseudo-icons (`▲`/`▼`/`↑`/`↓`) with crisp SVGs, hide noisy `caught_up` badges, and keep KPI `<dd>` values responsive (`text-xl sm:text-2xl truncate`) for `0px` horizontal overflow across `320px`–`1440px`.

---

## 6. Chart Integrity, Uniswap/Pons Parity & 4-Tier Time-Axis Rulebook

1. **Unified 4-Tier Time-Axis Rulebook (`fe/src/features/chart/time-axis.ts`):**
   - **Tier 1 (`intervalSeconds < 3600`: `1m`, `5m`, `1H` span, `1D` span):** Local 24h `HH:mm`; local midnight (`00:00`) explicitly prints `MMM D` / `MMM` / `YYYY` via `localCalendarAnchor(date)`. Ignore Lightweight Charts' UTC-computed `DAY_OF_MONTH` flag at non-midnight local hours (e.g., `07:00` in `UTC+7`) so the axis never duplicates date labels mid-day.
   - **Tier 2 (`3600 <= intervalSeconds < 14400`: `1H` candle, `1W` span):** Format `tickMarkType <= DAY_OF_MONTH` strictly via `localCalendarAnchor(date)` (NEVER map UTC `YEAR`/`MONTH` enum flags directly to local `getFullYear()`/`getMonth()`, which prints `"2026"` on `2027-01-01T00:00Z` and `"Nov"` on `2026-12-01T00:00Z` in western timezones like `UTC-5`).
   - **Tier 3 (`14400 <= intervalSeconds < 86400`: `4H` candle, `1M` span):** `timeVisible: false`; clean local calendar dates (`YYYY` / `MMM` / `MMM D`) with zero `04:00` clutter; crosshair & hover headers still show exact local 24h `MMM D, HH:mm`.
   - **Tier 4 (`intervalSeconds >= 86400`: `1D` candle, `1Y` span):** `timeVisible: false`; format ticks, crosshair pill, and hover header strictly in **UTC calendar dates** (`MMM D, YYYY`, caption `UTC`) matching backend UTC daily bucket boundaries worldwide.
   - **Zero clipped/vanished axis ticks:** Keep Lightweight Charts' default greedy tick placement (NEVER `uniformDistribution: true`, which drops ALL `DayOfMonth` ticks on 2–5 day daily charts), keep `ChartLeftFade` / `ChartDimAfter` / `ChartBarHighlight` bounded to `bottom: 28`, pad logical ranges on both edges for Line/TVL/Volume, set `minBarSpacing: 0.2` for full-24h mobile TVL fit, and use generous `barSpacing` (`64px` / `maxBarSpacing: 72`) on sparse daily candle charts.
2. **Candlestick, Line, Volume & TVL Series Invariants:**
   - **Candlesticks (`chainCandles`):** Chain `open_i = prev.close`, `high_i = max(open, rawHigh, rawLow, close)`, `low_i = min(open, rawHigh, rawLow, close)` and plot compactly without blank dead-minute voids (matching Pons/DEXScreener); gate `setData`, `createPriceLine`, `timeScale.applyOptions`, `onRangeChange`, and `handleCrosshairMove` strictly on `isDataCurrent` (`candlesOwnerKey === wantedDataKey`) so in-flight currency (`USD ↔ ETH`) or range switches NEVER emit 1,335× stale-currency hovers or mismatched time axes.
   - **Line / Area Price (`buildContinuousLineSeries`):** Defensively sort/dedupe ascending, keep leading pre-launch whitespace empty, carry forward last verified close across quiet buckets with `LineType.Simple` (zero broken `AreaSeries` gaps, zero spline overshoot), align Line `% change` and red/green tone to `firstCandle.close` (`candles` to `firstCandle.open`).
   - **Volume Histogram (`aggregateVolumeBuckets`):** Coalesce high-granularity ranges (`> 60` buckets, e.g. `288×5m` → `24×1H` bars for `1D`) into full-window bars framed `[-0.75, n - 0.5]` so 100% of the claimed window reconciles visually with the header total (exact Uniswap parity); guard `points.length > 0` (prevent inverted `{ from: 0, to: -0.5 }`) and `isPlottableHistoryValue` (`<= 9e13`).
   - **TVL Area (`buildContinuousTvlSeries`):** Trim excessive leading nulls to `<= 2` padding slots, carry forward hourly snapshots across sub-hourly gaps while preserving `snapshotDay` for truthful `(snapshot ...)` hover disclosure and anchoring `ChartLiveDot` strictly on the last verified real snapshot.
3. **Bonding Curve & CLMM Depth Math (`curve-shape.ts`, `curveDepth.ts`, `liquidityMath.ts`):**
   - Compute curve price & tokens sold algebraically (`(reserve/quote)*(reserve/token)` and `(quote/virtual)*(token/reserve)*(deltaQuote/scaleToken)`) to eliminate `k = quote * token` float64 overflow (`>1e154`) and `k/v - k/r` cancellation; enforce `realQuoteReserve < quoteReserve` and `feeBps < 10_000n` in `buildCurveDepth`; enforce strictly monotonic directional tick steps (`direction === 1 ? next <= edge : next >= edge`) in `buildDepth` so Q64.96 truncation never emits bids priced above spot.
