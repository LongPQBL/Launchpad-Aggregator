# Adding a New Blockchain or Launchpad

This repository uses single-source-of-truth registries across backend, frontend, and Envio indexing so adding a new EVM chain or launchpad does not require hunting through hardcoded constants.

---

## 1. Adding a New EVM Blockchain

### Backend (`be/`)
1. **Define the viem `Chain` object** (or import an official definition from `viem/chains`) under `be/src/chains/<chain>.ts`.
2. **Register it in `be/src/chains/registry.ts`** (`CHAIN_CONFIGS`):
   - `id`, `name`, `nativeSymbol`, `nativeDecimals`, `viemChain`
   - `rpcUrlEnvVar`, `wsUrlEnvVar`, `defaultRpcUrl`, `explorerBaseUrl`
   - `contracts`: `wrappedNative`, `v2Factory` / `v2DeploymentBlock`, `v3Factory` / `v3DeploymentBlock`, `v4PoolManager`, `v4ReservesLens`
   - Optional `feedDirectoryUrl` (Chainlink feed directory JSON) and `assetDirectoryUrl`
   - Automatic wiring: `be/src/chains/clients.ts` (`createChainClientRegistry`), pool TVL/reserves (`be/src/pools/*`), quote pricing (`be/src/market/quoteFeedRegistry.ts`), coverage SQL (`be/src/coverage/launchCoverageSql.ts`), and all workers pick up the new chain automatically.
3. **Configure quote-asset pricing** (if the chain uses custom quote assets beyond standard Chainlink feeds) in `be/src/market/quoteFeedRegistry.ts`.

### Indexer (`envio/`)
1. **Add the network entry to `envio/config.yaml`** with its `id`, `start_block`, optional `hypersync_config.url`, and factory/DEX contract addresses (`UniswapV2Factory`, `UniswapV3Factory`, `UniswapV4PoolManager`, plus launchpad factories).
2. **Deploy or restart Envio** and run one `syncEnvioStagingLoop` process per chain with:
   ```bash
   ENVIO_CHAIN_ID=<chainId> \
   ENVIO_SYNC_TARGET=real \
   ENVIO_DATABASE_URL=postgres://... \
   DATABASE_URL=postgres://... \
   npm run envio:sync-loop -w be
   ```

### Frontend (`fe/`)
1. **Register or activate the chain in `fe/src/api/chains.ts`** (`CHAIN_REGISTRY`):
   - Set `active: true`, `defaultRpcUrl`, `rpcUrlEnvVar`, `explorerBase`, `explorerName`, `nativeSymbol`, `nativeDecimals`, and `icon`.
   - Automatic wiring: Wagmi wallet config (`fe/src/wallet/config.ts`), `/api/rpc?chainId=<id>` proxy allowlist (`fe/src/app/api/rpc/route.ts`), chain badges, explorer links, and native symbol formatting update automatically.
2. **Add DEX trading contracts in `fe/src/trading/chain-contracts.ts`** (`CHAIN_TRADING_CONTRACTS`):
   - `permit2`, `universalRouter`, `wrappedNative`, `v3Quoter`, `v4Quoter`, `v4PoolManager`.
   - Automatic wiring: V2/V3/V4 swap panels, reverse quotes, Permit2 signing, and fee-on-transfer simulations resolve per `chainId`.
3. **Set the server-side RPC env var** named by `rpcUrlEnvVar` (e.g. `BASE_HTTP_RPC_URL`) in your deployment environment so API keys never reach the browser.

---

## 2. Adding a New Launchpad

### Backend (`be/`)
1. **Create the launchpad adapter folder** under `be/src/launchpads/<platform>/`:
   - `sourceRegistry.ts`: list every factory address (`FactorySource` with `platform`, `id`, `chainId`, `version`, `factory`, `startBlock`, `enabled`, `envioLaunchEventName`).
   - Event decoders / metadata enrichment helpers if the launchpad has custom curve or metadata contracts.
2. **Register a `LaunchpadAdapterConfig` in `be/src/launchpads/registry.ts`** (`LAUNCHPAD_REGISTRY`):
   - `platform`, `displayName`, `docsUrl`, `defaultChartCurrency` (`'usd' | 'quote'`)
   - `factories`, `auxiliarySources`, `lifecycleSources`
   - Optional `v4SourceIdPrefix`, `v4HooksByChain`, and `envioContractPatterns` (validated against `envio/config.yaml` by `sourceRegistryCheck.ts`).
   - Automatic wiring: DB source seeding (`ensureRegisteredSources`), coverage & safe-head SQL (`launchCoverageSql.ts`), launch/pool/search API stores, and launchpad metadata resolution pick it up automatically.
3. **Wire Envio ingestion** if the new launchpad introduces custom raw event tables (e.g. a new bonding curve event):
   - Add raw tables to `envio/schema.graphql`, handlers under `envio/src/`, and an incremental stream entry in `be/src/envioSync/incrementalCursor.ts` + `be/src/envioSync/incrementalSync.ts`.

### Frontend (`fe/`)
1. **Register or activate the launchpad in `fe/src/api/launchpads.ts`** (`LAUNCHPAD_REGISTRY`):
   - Set `id`, `name`, `iconSrc`, `docsUrl`, `defaultChartCurrency`, and `active: true`.
   - Place the icon asset under `fe/public/images/launchpads/`.
   - Automatic wiring: launchpad badges, launch/pool detail labels, buyback/fee activity labels, and filter menus update automatically.

---

## 3. Envio Cloud Sync Tuning & Environment Variables

`be/src/cli/syncEnvioStagingLoop.ts` supports both **Envio Cloud GraphQL (`ENVIO_GRAPHQL_URL`)** and direct Envio Postgres (`ENVIO_DATABASE_URL`) with decoupled realtime `tail` and `history` backfill loops:

| Variable | Default | Purpose |
| --- | --- | --- |
| `ENVIO_GRAPHQL_URL` | *(optional)* | Envio Cloud Hasura GraphQL endpoint (`https://...`); preferred when set (automatically caps page size to `1000`, batches multi-stream pages into 1 HTTP request, and applies adaptive 429 AIMD pacing) |
| `ENVIO_GRAPHQL_TOKEN` | *(optional)* | Bearer auth token for protected Envio Cloud GraphQL endpoints |
| `ENVIO_GRAPHQL_MIN_INTERVAL_MS` | `200` | Base minimum request spacing (ms) for Envio Cloud GraphQL (auto-scales up to `450ms` on HTTP 429 and decays back on clean streaks) |
| `ENVIO_DATABASE_URL` | *(optional)* | Direct Envio Postgres connection string (required if `ENVIO_GRAPHQL_URL` is unset) |
| `DATABASE_URL` | *(required)* | App Postgres connection string |
| `ENVIO_CHAIN_ID` | `4663` | Chain ID synced by this loop process (must exist in `be/src/chains/registry.ts`) |
| `ENVIO_SYNC_TARGET` | `staging` | Set to `real` for incremental live/backfill ingestion (`ENVIO_GRAPHQL_URL` requires `real`) |
| `ENVIO_HISTORY_START_BLOCK` | *(unset)* | Optional block to seed fresh `history` cursors (e.g. last 24h–10M blocks) while hydrating active pre-window launches & pools on-demand whenever recent/live swaps touch them |
| `ENVIO_INDEXED_FROM_BLOCK` | *(unset)* | Optional strict lower bound block (hides launches created before this block) |
| `ENVIO_POOL_MAX` | `8` (min `4`) | Max concurrent connections to Envio Postgres (supports parallel V4 + V3/V2 pool syncs) |
| `ENVIO_STATEMENT_TIMEOUT_MS` | `30000` / `60000` | Per-query timeout (ms) to prevent hung WAN sockets |
| `ENVIO_INCREMENTAL_PAGE_LIMIT` | `1000` (GQL) / `5000` (PG) | Max rows ingested per stream per tick (loop drains immediately with 0 ms sleep whenever any page hits `limit`) |
| `ENVIO_TAIL_PASS_INTERVAL_MS` | `300` (GQL) / `250` (PG) | Idle polling interval (ms) for the decoupled realtime `tail` loop (skips all queries when `_meta.progressBlock` has not moved) |
| `ENVIO_REPAIR_EVERY_TICKS` | `30` | Reorg window reconciliation cadence (coordinated via exclusive reader/writer lock across lanes) |
| `ENABLE_ADDITIONAL_POOL_SOURCES` | `true` | Set to `false` to disable V3/V2 additional DEX pool ingestion |
| `CANDLE_WORKER_IDLE_MS` / `POOL_CANDLE_WORKER_IDLE_MS` / `LAUNCH_VOLUME_IDLE_MS` | `250` | Idle polling interval (ms) for candle and 24h volume rollup workers |

### Verification Checklist After Adding a Chain or Launchpad
```bash
npm run lint -w be && npm run typecheck -w be && npm test -w be && npm run build -w be && npm run openapi:check -w be
npm run lint -w fe && npm run typecheck -w fe && npm test -w fe && npm run check:schema -w fe && npm run build -w fe
npm run test:e2e -w fe
```
