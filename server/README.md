# LiquiVest server

Backend for the LiquiVest VPS: provider proxy, stream indexer, co-sign hand-off
and (on Preprod only) demo sandbox.

## Routes

- `GET /health` — liveness and enabled networks (not rate limited).
- `GET /api/config` — per-network feature flags (`demoEnabled`).
- `ANY /api/provider/:network/*` — reverse proxy with an exact method + path
  allow-list, 512 KB body limit and 30 s timeout. API keys stay on the server.
- `GET /api/streams/:network` — every unspent UTxO at the stream script, using
  Kupo, Blockfrost/Demeter and Koios in `LIQUIVEST_INDEXER_ORDER`. Fails with
  502/503 instead of returning a partial list. Cached for 10 s per network
  (single-flight); errors are never cached.
- `POST /api/settlements/:network` — open a `requested` settlement.
- `POST /api/settlements/:network/:id/offer` — attach a partially signed CBOR
  (`requested -> offered`) after on-chain `verifySettlementTx`. Requires
  `settlementId` equal to `:id` in the body (it is covered by the signature).
  Returns 409 `Protocol is paused` when Settings is paused.
- `POST /api/settlements/:network/:id/complete` — counterparty finishes
  (`offered -> completed`). Requires `settlementId`. If `txCbor` is sent, its
  transaction id must equal the offered transaction id (only witnesses may
  change).
- `POST /api/settlements/:network/:id/cancel` — cancel an open settlement.
  Requires `settlementId`.
- `GET /api/settlements/:network/:id` — read a settlement for hand-off.
- `POST /api/demo/fund|stream|settle` — Preprod sandbox only. Returns 404 on
  mainnet or when `LIQUIVEST_DEMO_MNEMONIC` is unset. Uses a SQLite lock, a
  per-wallet in-flight reservation, a per-wallet daily cap
  (`LIQUIVEST_DEMO_DAILY_CAP_LOVELACE`) and a global daily cap
  (`LIQUIVEST_DEMO_GLOBAL_CAP_LOVELACE`). `fund` charges 25 ADA, `stream`
  charges 12 ADA, and `settle` charges 1 ADA to both counters; `settle` only accepts a stream locked at
  the LiquiVest script whose locker is the demo wallet and whose beneficiary
  is the requesting address. Requires CIP-8 signed requests with actions
  `demo:fund`, `demo:stream` and `demo:settle`.

## Signed requests (CIP-8)

Every settlement mutation needs three hex headers:

- `x-liquivest-signature` — CIP-30 `signData` COSE_Sign1 signature.
- `x-liquivest-key` — CIP-30 `signData` COSE_Key.
- `x-liquivest-message-hex` — UTF-8 canonical message from
  `buildSignedRequest` (`off-chain/src/signed-request.ts`), hex encoded.

The message binds action, network, timestamp, nonce and `sha256(canonical body)`.
The server checks the allow-list of actions, the route network, freshness
(5 minutes), the body hash, the address/key binding, and consumes the nonce
once in SQLite. It resolves the signer from the stream datum, never from the
body.

## Co-sign security note

Server-side `verifySettlementTx` is defense in depth. The client of the
co-signing party MUST run `verifySettlementTx` locally again, against its own
chain data and addresses, before it signs the transaction. This is implemented
in LV-18.

## Limits of the settlement flow

- Only parties with a key payment credential (`kind: "key"`) can use the
  co-sign flow. A multi-sig or script locker/beneficiary is rejected.
- `settleAmount` must be an integer string `<= 2^53 - 1` (9007199254740991).
- The resolved stream UTxO must sit at the configured LiquiVest stream script.

## Rate limits and CORS

- Every `/api/*` route uses an in-memory token bucket per client IP:
  `LIQUIVEST_RATE_LIMIT_GET_PER_MIN` (default 120) for `GET` and proxy calls,
  `LIQUIVEST_RATE_LIMIT_POST_PER_MIN` (default 20) for `POST`. Excess requests
  get 429 with `Retry-After`.
- The client IP is the socket address. `x-forwarded-for` (first value) is only
  read when `LIQUIVEST_TRUST_PROXY=1`.
- With `LIQUIVEST_TRUST_PROXY=0` behind a proxy, all requests arrive from
  `127.0.0.1` and share a single bucket.
- CORS is an explicit allow-list in `LIQUIVEST_ALLOWED_ORIGINS` (comma
  separated). Empty means same origin (no CORS headers). Wildcards are
  rejected at startup.
- Responses carry `x-content-type-options: nosniff`; `/api/settlements` and
  `/api/demo` carry `cache-control: no-store`.

## Deployment

Run the server behind Caddy or nginx with TLS; keep `LIQUIVEST_HOST=127.0.0.1`
so the backend is not reachable directly. Set `LIQUIVEST_TRUST_PROXY=1` only
when the reverse proxy overwrites `x-forwarded-for`.

1. Create an unprivileged user and directory:

   ```sh
   sudo useradd --system --home /opt/liquivest --shell /usr/sbin/nologin liquivest
   sudo mkdir -p /opt/liquivest/server/data
   sudo chown -R liquivest:liquivest /opt/liquivest
   ```

2. Copy `dist/`, `node_modules/`, `package.json` and `.env`, then install the
   unit from `deploy/liquivest-server.service`:

   ```sh
   sudo cp deploy/liquivest-server.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now liquivest-server
   ```

   The unit restarts on failure, runs as `liquivest`, and starts Node with
   `NODE_OPTIONS=--disable-warning=ExperimentalWarning`.

3. Caddy example (`/etc/caddy/Caddyfile`):

   ```
   liquivest.example.com {
     reverse_proxy 127.0.0.1:8787
   }
   ```

   Caddy overwrites `X-Forwarded-For` with the client IP as long as
   `trusted_proxies` is not configured.

   For nginx, proxy to `http://127.0.0.1:8787` with TLS certificates and
   `proxy_set_header X-Forwarded-For $remote_addr;`.

   The proxy must overwrite `X-Forwarded-For`, not append to whatever the
   client sends. If it cannot, leave `LIQUIVEST_TRUST_PROXY=0` and rate-limit
   by IP at the proxy.

4. Back up `data/liquivest.sqlite` with SQLite's online backup, not by copying
   the live `-wal` files by hand:

   ```sh
   sqlite3 /opt/liquivest/server/data/liquivest.sqlite \
     ".backup '/var/backups/liquivest-$(date +%F).sqlite'"
   ```

   Run it from cron, for example every hour.

## Commands

```sh
npm install
npm run build
npm test
```

> **Note on the bundled blueprint:** After changing `on-chain/`, run `just build` (or copy `on-chain/plutus.json` to `blueprint/plutus.json`) and then `npm test` in `off-chain/`. Running `npx vitest run` directly does not regenerate `off-chain/src/blueprint.generated.ts` and can test against an older script.
