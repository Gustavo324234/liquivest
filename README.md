# LiquiVest

**LiquiVest** is a non-custodial Cardano DeFi protocol for programmable treasury streaming, fair clawback on revocable streams, and atomic secondary-market liquidity (stream/invoice factoring) with native staking credential preservation. Its Mainnet-ready revenue model collects a `0.30%` (`30 bps`) protocol fee on secondary-market buyouts (with a `1.5 ADA` min-UTxO floor) while allowing B2B treasuries to retain native ADA staking rewards on locked capital.

## Team

- **Gustavo Aversente** (@Gustavo324234) — [github.com/Gustavo324234/liquivest](https://github.com/Gustavo324234/liquivest)

## ContractsLibrary Attribution vs. New Logic

| Source (`input-output-hk/contracts-library`) | New Protocol Logic (`LiquiVest`) |
|---|---|
| `Settings` (`settings_typed` validator + `get_settings_datum` CIP-31 Reference Input) | `ProtocolSettings` (`LiquiVestParams`: `pause_protocol`, `buyout_fee_bps <= 500`, `fee_collector`, `max_validity_ms`) |
| `VestingDatum`, `VestedAsset`, `vested_quantity`, `bundle_well_formed` | `on-chain/validators/liquivest.ak` (`stream.spend` with 11 redeemers: `Claim`, `Cancel`, `Revoke`, `ConfirmStream`, `ListForBuyout`, `CancelBuyout`, `BuyoutStream`, `TransferBeneficiary`, `TopUp`, `AcceptOffer`, `SplitStream`; Fair Clawback using finite `upper_bound`, non-custodial pause) |
| `authorization.is_authorized` | Atomic `ListForBuyout` / `CancelBuyout` / `BuyoutStream` with `InlineDatum(own_ref)` anti-double-satisfaction & `StakeCredential` preservation |
| `Smart Wallet` + `lovelace_spending_limit` (`@contracts-library/meshjs`) | `off-chain/src/treasury.ts` (`SmartWalletTreasury.createStreamFromSmartWallet` atomic funding with inline `StreamDatum`) |

## Preprod Deployment

| Component | Identifier / Address (`Preprod`) |
|---|---|
| `Settings` Policy ID | `b34eb433a3fb805468e8e8e8edf8406a9800ccf8c5d3ff865616eb53` |
| `Settings` Script Address | `addr_test1wze5adpn50acq4rgar5w3m0cgp4fsqxvlrza8lux2ctwk5cwucdku` |
| `Settings` Init Tx | `b5a2524aabaabc9af41dffc5a525d6fa56a14fea14606f623fe4f441d63fce17` |
| `LiquiVest` Stream Script Hash | `a9677cdcc21cde1ecad0c4e00d9bcbb4bc0457e194c0a43b64e261e2` |
| `LiquiVest` Script Address (Preprod Treasury) | `addr_test1zz5kwlxucgwdu8k26rzwqrvmew6tcpzhux2vpfpmvn3xrcnd72uyxgprjgc343xxzvvu50e36l7cehj0yh2jkgymyytq244lne` |
| `LiquiVest` Script Address (Enterprise) | `addr_test1wz5kwlxucgwdu8k26rzwqrvmew6tcpzhux2vpfpmvn3xrcsj2d7mc` |
| `Smart Wallet` Script Hash | *Derived per treasury `seedUtxo` + `Settings`* |
| Landing & Financial Simulator | [https://liquivest.orioncrea.com](https://liquivest.orioncrea.com) |
| Hosted `Preprod` dApp (CIP-30) | [https://liquivest.orioncrea.com/dapp/](https://liquivest.orioncrea.com/dapp/) |

### Verified `Preprod` Transactions

| Operation | Transaction Hash (`preprod.cardanoscan.io`) |
|---|---|
| `Settings` Init | [`b5a2524a...63fce17`](https://preprod.cardanoscan.io/transaction/b5a2524aabaabc9af41dffc5a525d6fa56a14fea14606f623fe4f441d63fce17) |
| Batch eUTxO Payroll (3 streams: `ADA` + `tUSDM`) | [`de2cfee2...c8515544`](https://preprod.cardanoscan.io/transaction/de2cfee210f5a67542589d6e53142c24df927f3f675bfc143e6e7f5dc8515544) |
| `SplitStream` eUTxO (25% / 75% parallel split) | [`280a3856...9b268656`](https://preprod.cardanoscan.io/transaction/280a38568ca271f76aae2876000c6d4b531adce16ae0ae2f8b21fa679b268656) |
| `ListForBuyout` (Global Factoring Orderbook) | [`a4a49e72...056c80ec`](https://preprod.cardanoscan.io/transaction/a4a49e72d97621e69e3481d7c9509684c5c6c21acbd7ed43119749b4056c80ec) |

## Quickstart

1. Copy `off-chain/.env.example` to `off-chain/.env.local` (optional: set `DEMETER_API_KEY`, `BLOCKFROST_API_KEY`, or `KOIOS_API_KEY`; if omitted, `KoiosProvider("preprod")` is used automatically).
2. Run:

```bash
just build      # Compile Aiken validators (Plutus V3) & bundle off-chain SDK
just test       # Run Aiken unit tests (48 checks) & MeshJS off-chain tests
just frontend   # Start the Preprod web dApp (Vite + React + CIP-30)
```


## License

Licensed under the [Apache License, Version 2.0](LICENSE) (`Apache-2.0`).

Built with [input-output-hk/contracts-library](https://github.com/input-output-hk/contracts-library) (`Apache-2.0`).
