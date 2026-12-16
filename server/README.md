# LiquiVest server

Backend for the LiquiVest VPS: provider proxy, stream indexer, co-sign hand-off
and (on Preprod only) demo sandbox.

## Routes

- `GET /health` — liveness and enabled networks.
- `GET /api/config` — per-network feature flags (`demoEnabled`).
- `ANY /api/provider/:network/*` — reverse proxy with an exact method + path
  allow-list, 512 KB body limit and 30 s timeout. API keys stay on the server.
- `GET /api/streams/:network` — every unspent UTxO at the stream script, using
  Kupo, Blockfrost/Demeter and Koios in `LIQUIVEST_INDEXER_ORDER`. Fails with
  502/503 instead of returning a partial list.
- `POST /api/settlements/:network` — open a `requested` settlement.
- `POST /api/settlements/:network/:id/offer` — attach a partially signed CBOR
  (`requested -> offered`) after on-chain `verifySettlementTx`.
- `POST /api/settlements/:network/:id/complete` — counterparty finishes
  (`offered -> completed`).
- `POST /api/settlements/:network/:id/cancel` — cancel an open settlement.
- `GET /api/settlements/:network/:id` — read a settlement for hand-off.
- `POST /api/demo/fund|stream|settle` — Preprod sandbox only. Returns 404 on mainnet or when `LIQUIVEST_DEMO_MNEMONIC` is unset. Uses a SQLite lock, a per-wallet in-flight reservation and a daily faucet cap. Requires CIP-8 signed requests with actions `demo:fund`, `demo:stream` and `demo:settle`.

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

## Commands

```sh
npm install
npm run build
npm test
```
