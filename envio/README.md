# Envio Cloud Indexer (Robinhood Chain — Pons V1/V2/V3 & Uniswap V2/V3/V4)

This directory contains the Envio HyperIndex project deployed to **Envio Hosted Service (Envio Cloud)**.
No self-hosted Docker stack is required: the backend syncs directly over HTTPS via `ENVIO_GRAPHQL_URL`.

## Files

- `config.yaml` — canonical Robinhood Chain (`4663`) indexer config:
  - Replays sparse factory & pool discovery (`PonsV1LegacyFactory`, `PonsV1ActiveFactory`, `PonsV2Factory`, `PonsV3Factory`, `PonsV3MemeHook`, `UniswapV4PoolManager`, `UniswapV3Factory`, `UniswapV2Factory`) from deployment blocks so every launch and pool resolves cleanly.
  - Indexes heavy swap/trade streams (`PonsV3Pool`, `PonsV2Curve`, `UniswapV4PoolManagerRealtime`, `UniswapV3Pool`, `UniswapV2Pair`) from `start_block: 121560000` forward in realtime.
- `schema.graphql` — raw entity schema exposed over Envio's GraphQL API.
- `src/EventHandlersRealtime.ts` — event handlers for all Pons V1/V2/V3 and Uniswap V2/V3/V4 streams.
- `test/` — Vitest indexer simulation tests (`pnpm test`).

## Commands

```sh
cd envio
pnpm install
pnpm codegen
pnpm test
```

To deploy your own Envio Cloud endpoint, connect this repository (root directory `envio`) on [envio.dev](https://envio.dev/) and copy the resulting `https://indexer.dev.hyperindex.xyz/<id>/v1/graphql` URL into `be/.env` as `ENVIO_GRAPHQL_URL`.
