# Launchpad Aggregator

Realtime multi-protocol launchpad & DEX aggregator for **Robinhood Chain (chain 4663)** supporting **Pons V1, V2 (Bonding Curve + V4 Graduation), and V3 (Instant V4 Launch)** plus secondary **Uniswap V2 / V3 / V4** pools.

Indexed via **Envio Cloud HyperIndex (GraphQL over HTTPS)** — no self-hosted Envio Docker stack and no paid WebSocket RPC required.

---

## Quick Start (3 bước)

Yêu cầu: **Node.js ≥ 24** (`nvm use`) và **PostgreSQL 16+** (hoặc **Docker Desktop** để tự chạy PostgreSQL qua `compose.yaml`).

```sh
git clone https://github.com/LongPQBL/Launchpad-Aggregator.git
cd Launchpad-Aggregator
npm ci
npm run up
```

Mở giao diện tại **`http://localhost:3000`** và API tại **`http://127.0.0.1:3001`** (`http://127.0.0.1:3001/openapi.json`).

Lệnh `npm run up` tự động thực hiện trọn gói:
1. Tạo `be/.env` và `fe/.env.local` từ file `.env.example` nếu chưa có và tự sinh `VOLUME_CURSOR_SECRET` ngẫu nhiên.
2. Tự khởi động PostgreSQL qua `docker compose up -d postgres` (nếu `DATABASE_URL` trỏ cổng `55432` và DB chưa mở) hoặc kết nối trực tiếp PostgreSQL local có sẵn.
3. Chạy `db:migrate` + `seed:known-quote-feeds` (ETH, WETH, USDG, cbBTC, NVDA).
4. Khởi chạy Envio Cloud sync (`sync:envio`), BE API (`:3001`), đủ 7 worker nền (`candles`, `pool-candles`, `launch-volume`, `launch-stats`, `curve-pricing`, `prices`, `pool-tvl`), tự chạy backfill lịch sử một lần sau khi bắt kịp head (`stack-after-catchup.sh`), và chạy Next.js production server (`:3000`).

### Các lệnh vận hành nhanh

| Lệnh | Mô tả |
|---|---|
| `npm run up` | Khởi động toàn bộ stack (có thể đặt `WITH_FE=0`, `BUILD_FE=1`, `START_BLOCK=...`) |
| `npm run status` | Xem trạng thái tiến trình, tiến độ Envio Cloud, số lượng DB và độ trễ API |
| `npm run down` | Dừng gọn toàn bộ tiến trình nền & server |
| `npm run db:snapshot` | Xuất file snapshot PostgreSQL nén (`.dump`) để chia sẻ hoặc backup |
| `npm run db:restore -- <file-or-url>` | Khôi phục snapshot DB trong ~30 giây rồi `npm run up` chỉ kéo delta mới nhất |

---

## Kiến trúc thư mục

```text
├── be/        Fastify API, SSE (/v1/events), Drizzle/PostgreSQL, Envio Cloud sync, 7 background workers
├── fe/        Next.js 16 + Tailwind v4 + Lightweight Charts + Trading (Curve & Uniswap V4)
├── envio/     Envio Cloud HyperIndex project (config.yaml, schema.graphql, EventHandlersRealtime.ts)
├── scripts/   Bộ lệnh vận hành 1 chạm (stack-up/down/status/after-catchup, db-snapshot/restore)
├── compose.yaml  PostgreSQL 17 cấu hình tối ưu cho local/Docker (cổng 55432)
└── docs/      Spec thiết kế, hướng dẫn mở rộng chain/launchpad, ghi chú bảo mật & vận hành
```

### Luồng dữ liệu & Realtime
- **Ingestion (`~1.9–2.2s` p50 mặc định):** `be/src/cli/syncEnvio.ts` tách 2 luồng độc lập (`tail` 1-RTT `_meta + 15 streams` và `history` backfill dùng chung `sharedPageCache` + adaptive rate limiter khớp hạn mức `100 req/60s` của Envio Cloud) → ghi PostgreSQL → `pg_notify('launchpad_events')` → Fastify SSE `/v1/events` → cập nhật DOM/chart trình duyệt realtime (`~150ms`). Toàn bộ thông số tối ưu đã được cấu hình sẵn trong `be/.env.example` và default trong code, nên người clone mới chạy `npm run up` sẽ đạt cùng tốc độ ngay khi `history` bắt kịp head.
- **Lưu ý về hạn mức IP Envio Cloud & tăng tốc clone mới:**
  - Hạn mức `100 req/60s` của Envio Cloud tính **theo từng IP**, nên mỗi máy clone ở mạng khác nhau đều có đủ `100 req/60s` độc lập (nếu nhiều máy chạy cùng một IP văn phòng/NAT, hãy dùng chung 1 BE hoặc tự deploy endpoint Envio riêng).
  - Trong lúc backfill lần đầu (~10M block gần nhất, mất vài phút), `tail` tự động tạm giãn nhịp `2s` để nhường quota cho `history`; ngay khi bắt kịp head sẽ tự chuyển về full tốc độ `~1.9–2.2s` và chạy xong `stack-after-catchup.sh` (oracle, nến, volume, parity V2/V3).
  - Để người clone không phải đợi backfill lần đầu: chạy `npm run db:snapshot` rồi gửi file `.dump`, người nhận chạy `npm run db:restore -- <file>` + `npm run up` là bắt kịp realtime trong ~10 giây.
  - **Tùy chọn `< 1s` (WebSocket Fast Lane):** nếu có private WSS RPC (Alchemy/QuickNode), mở comment `FAST_LANE_MODE=on` và `RH_WS_RPC_URL=wss://...` trong `be/.env` rồi chạy `npm run up` — script tự khởi chạy `fast-lane`.
- **Định giá USD & Oracle:** `prices:worker` đồng bộ trực tiếp Chainlink aggregators, giá dẫn xuất cho token quote phụ, và cầu nối phiên nghỉ cuối tuần cho cổ phiếu tokenized (`stockReference.ts`, giới hạn fail-closed 96h).
- **Charts & Metrics:**
  - **Candles (`1m / 5m / 1H / 4H / 1D`):** đọc nến dựng sẵn từ `candles` / `launch_usd_candle_buckets` / `pool_candles` kèm 52W High/Low.
  - **Line (`1H / 1D / 1W / 1M / 1Y`):** đường liên tục kiểu Uniswap kèm chấm live ở điểm mới nhất.
  - **Volume / TVL / Curve:** cột volume gộp toàn cửa sổ, vùng TVL có chụp snapshot định kỳ, và đường cong bonding curve cho token V2 chưa graduate.

### Tự deploy Envio Cloud riêng (tùy chọn)
`be/.env.example` đã trỏ sẵn endpoint Envio Cloud demo (`ENVIO_GRAPHQL_URL`). Nếu muốn chạy endpoint riêng hoàn toàn độc lập:
1. Kết nối repo này trên [envio.dev](https://envio.dev/) với thư mục gốc `envio` (dùng sẵn `envio/config.yaml`).
2. Thay `ENVIO_GRAPHQL_URL` trong `be/.env` bằng URL GraphQL vừa được cấp và chạy lại `npm run up`.

---

## Kiểm thử & Chất lượng

```sh
# Lint, typecheck, unit tests & build toàn monorepo
npm run lint
npm run typecheck
npm test
npm run build

# Backend integration tests (cần PostgreSQL *_test)
TEST_DATABASE_URL=postgres://launchpad:launchpad_local@127.0.0.1:55432/launchpad_test \
  VOLUME_CURSOR_SECRET=$(openssl rand -hex 32) \
  npm run test:integration -w be

# Kiểm tra OpenAPI & FE schema parity + Playwright E2E
npm run openapi:check -w be
npm run check:schema -w fe
npm run test:e2e -w fe

# Envio indexer handler tests
(cd envio && npx vitest run)
```
