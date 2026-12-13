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
| `LiquiVest` Script Address | *Derived per treasury `StakeCredential`* |
| `Smart Wallet` Script Hash | *Derived per treasury `seedUtxo` + `Settings`* |
| Landing & Financial Simulator | [https://liquivest.orioncrea.com](https://liquivest.orioncrea.com) |
| Hosted `Preprod` dApp (CIP-30) | [https://liquivest.orioncrea.com/dapp/](https://liquivest.orioncrea.com/dapp/) |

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
