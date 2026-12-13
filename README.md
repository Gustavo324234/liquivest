# LiquiVest

**Programmable B2B treasury streaming on Cardano — keep native ADA staking rewards on locked capital, protect budgets with Fair Clawback, and unlock instant partial liquidity via atomic buyouts.**

- **Live Landing & Financial Simulator:** [liquivest.orioncrea.com](https://liquivest.orioncrea.com)
- **Hosted `Preprod` dApp (CIP-30):** [liquivest.orioncrea.com/dapp/](https://liquivest.orioncrea.com/dapp/)
- **Repository:** [github.com/Gustavo324234/liquivest](https://github.com/Gustavo324234/liquivest)

---

## The Problem

DAOs, Catalyst-funded teams, and Web3 treasuries face three structural trade-offs when paying grants, contributors, or vested allocations:

1. **Idle or Lost Staking Yield:** Paying upfront drains treasury capital immediately; locking ADA in standard enterprise-address vesting contracts forfeits ~2.5%–3% APY in native Cardano staking rewards.
2. **All-or-Nothing Risk:** Classic vesting is rigid (no fair mid-stream termination), while manual milestone payouts create monthly operational overhead.
3. **Illiquidity & Market Pressure:** Contributors locked in multi-month streams cannot cover immediate expenses without borrowing off-chain or selling unlocked tokens into thin DEX liquidity.

## The Solution

**LiquiVest** is an eUTxO treasury protocol built on Plutus V3 and `input-output-hk/contracts-library` that solves all three in a single lifecycle:

- **Productive Locked Capital (Cardano-Native):** Every stream preserves the originating treasury's `StakeCredential`, so locked ADA keeps earning native staking rewards while vesting.
- **Fair Clawback (`Revoke`):** While a stream is `revocable`, the treasury can terminate it at any time; the validator enforces an asymmetric finite `upper_bound` so the contributor is automatically paid every lovelace accrued up to that second, and only the unvested remainder returns to the treasury.
- **Confirmed Irrevocability (`ConfirmStream`):** Once a milestone or invoice is approved, the treasury flips `revocable: True → False`, turning the stream into an enforceable on-chain receivable.
- **Partial Liquidity (`SplitStream`) & Atomic Factoring (`BuyoutStream` / `AcceptOffer`):** Instead of an all-or-nothing sale, a beneficiary can split an unlisted stream into two independent parallel eUTxOs (`10%–90%`), sell only the slice needed today in a single atomic transaction, and keep the rest aligned long-term.
- **Zero Cold-Start via Dynamic Discounting:** The natural Day-1 buyer does not need to be an anonymous retail LP — the originating treasury itself can buy back its own confirmed stream at a discount to retire the obligation early, alongside OTC desks and ecosystem funds.

---

## LiquiVest vs. Standard Linear Vesting

| Feature / Event | Standard Linear Vesting | **LiquiVest** |
|---|---|---|
| **Create / Claim / Revoke / Split fee** | Fixed fee per stream (e.g., `1.5 ADA`) | **`0 ADA`** (network tx fee only) |
| **Native ADA Staking on Locked Funds** | Typically forfeited (enterprise script address) | **Preserved** (treasury `StakeCredential` retained) |
| **Mid-Stream Cancellation** | Irrevocable or 0/1 clawback | **Fair Clawback** (exact accrued payout via `upper_bound`) |
| **Partial Liquidity Before Unlock** | Not supported (all-or-nothing) | **`SplitStream` (`10%–90%`) + Atomic `BuyoutStream`** |
| **Secondary Liquidity / Factoring Fee** | Not offered or flat fee | **`0.30%` (`30 bps`)** with `1.5 ADA` min-UTxO floor (real `0.30%` above `500 ADA`) |
| **Treasury Governance** | Standalone wallet | **`Smart Wallet`** spending limits + `Settings` CIP-31 Reference Input |

---

## Business Model & Path to Mainnet

- **Transactional Take-Rate:** `0 ADA` for core treasury streaming (`Create`, `Claim`, `Revoke`, `ConfirmStream`, `SplitStream`). Secondary-market settlements (`BuyoutStream` and `AcceptOffer`) collect **`0.30%` (`30 bps`)** enforced on-chain via `Settings` (capped at `<= 500 bps`), subject to Cardano's `1.5 ADA` min-UTxO floor for small asks (`< 500 ADA`).
- **B2B Treasury Sustainability:** Because preserving native staking on a `1,000,000 ADA` linear grant program saves tens of thousands of ADA in yield, LiquiVest pairs its low `0.30%` factoring rate with a B2B treasury layer (batch payroll, `Smart Wallet` spending policies, accounting exports, and corporate dynamic discounting).
- **Non-Custodial Security Guarantee:** Principal funds are strictly non-custodial. The emergency `pause_protocol` switch in `Settings` can only pause new secondary-market operations (`ListForBuyout`, `BuyoutStream`, `AcceptOffer`); it can **never** block `Claim`, `Cancel`, `Revoke`, `CancelBuyout`, `TransferBeneficiary`, or `SplitStream`.
- **Current Status (`Mainnet-shaped`, audit pending):** Core Plutus V3 validators, **55 Aiken unit/negative checks**, **11 off-chain unit tests**, MeshJS SDK, and `Preprod` CIP-30 dApp are live and verified end-to-end.
- **Post-Hackathon Mainnet Roadmap:**
  1. Deploy a global **Kupo indexer** by script payment credential so buyers can browse all active listings across distinct treasury stake credentials without manual stake-hash entry.
  2. Add **stablecoin-denominated buyout asks** (`USDM` / `USDA`) alongside ADA to remove FX exposure on non-ADA streams.
  3. Migrate `fee_collector` and `Settings` admin to multi-sig governance and complete a third-party smart contract audit.

---

## Architecture & Lifecycle

```
Treasury / Payer
   │  CreateStream (inline StreamDatum + preserved StakeCredential)
   ▼
LiquiVest Plutus V3 Validator (ad2431c1...a271c6) ◀── CIP-31 Ref Input: ProtocolSettings (b34eb433...)
   ├──▶ Claim (partial or 100% final drain; non-custodial even when paused)
   ├──▶ Revoke (fair clawback via finite upper_bound; vested→beneficiary, unvested→payer)
   ├──▶ SplitStream (parallel eUTxO splitting preserving schedule & stake credential)
   └──▶ ListForBuyout ──▶ BuyoutStream (atomic swap: seller_net + 30 bps / 1.5 ADA fee floor
                                         with InlineDatum(own_ref) anti-double-satisfaction)
                            └──▶ Final Claim (new beneficiary drains 100% at maturity)
```

---

## Preprod Deployment

| Component | Identifier / Address (`Preprod`) |
|---|---|
| `Settings` Policy ID | `b34eb433a3fb805468e8e8e8edf8406a9800ccf8c5d3ff865616eb53` |
| `Settings` Script Address | `addr_test1wze5adpn50acq4rgar5w3m0cgp4fsqxvlrza8lux2ctwk5cwucdku` |
| `Settings` Init Tx | `b5a2524aabaabc9af41dffc5a525d6fa56a14fea14606f623fe4f441d63fce17` |
| `LiquiVest` Stream Script Hash (`HEAD`) | `ad2431c1adb1e8d0a1acfb225039ba485896af07f08153ecd4a271c6` |
| `LiquiVest` Script Address (Preprod Treasury) | `addr_test1zzkjgvwp4kc7359p4najy5pehfy93940qlcgz5lv6j38r3nd72uyxgprjgc343xxzvvu50e36l7cehj0yh2jkgymyytqjucd93` |
| `LiquiVest` Script Address (Enterprise) | `addr_test1wzkjgvwp4kc7359p4najy5pehfy93940qlcgz5lv6j38r3srmhx0q` |
| `Smart Wallet` Script Hash | *Derived per treasury `seedUtxo` + `Settings`* |
| Landing & Financial Simulator | [https://liquivest.orioncrea.com](https://liquivest.orioncrea.com) |
| Hosted `Preprod` dApp (CIP-30) | [https://liquivest.orioncrea.com/dapp/](https://liquivest.orioncrea.com/dapp/) |

### Verified `Preprod` Transactions (Full End-to-End Lifecycle on `ad2431c1...`)

Every step of the core **Create → Partial Claim → ListForBuyout → Atomic BuyoutStream → Final Claim** lifecycle is executed and verified on Cardano Preprod across two distinct wallets (Seller `addr_test1qqalpu...7wt965` and Buyer `addr_test1qqf2y3...hcsjel`):

| Step | Operation | Transaction Hash (`preprod.cardanoscan.io`) |
|---|---|---|
| 0 | `Settings` Init (`30 bps` fee, `1.5 ADA` floor) | [`b5a2524a...63fce17`](https://preprod.cardanoscan.io/transaction/b5a2524aabaabc9af41dffc5a525d6fa56a14fea14606f623fe4f441d63fce17) |
| 1 | `CreateStream` (25 ADA, 4m vesting, irrevocable, stake-preserved) | [`991801ff...6619769`](https://preprod.cardanoscan.io/transaction/991801ff308ef698c9482004351fc9dc9534a142acc3694182bdbd52e6619769) |
| 2 | `Claim` (Partial claim of accrued vesting mid-stream) | [`434efe66...9d6c3c27`](https://preprod.cardanoscan.io/transaction/434efe669d6609076b677cb4e2a71694c4cdfdef3fbe9e25c3449a4f9d6c3c27) |
| 3 | `ListForBuyout` (Seller lists remaining stream @ 10 ADA) | [`aa0aa346...6ba8c327`](https://preprod.cardanoscan.io/transaction/aa0aa34605dbdf3475af1943084999338416e718b60703a0be1cb5c56ba8c327) |
| 4 | `BuyoutStream` (Distinct buyer atomically buys stream + pays protocol fee) | [`d24dfa6d...08466c2d`](https://preprod.cardanoscan.io/transaction/d24dfa6d9636b2d4ec851e3b37bf03838db9cdd0a325c0624237f15e08466c2d) |
| 5 | `Final Claim` (New beneficiary drains 100% of matured stream) | [`83a38f73...25d440d88`](https://preprod.cardanoscan.io/transaction/83a38f736033b62c49117097c51a3b7d2a60088070b1d23d03dd0bc25d440d88) |
| 6 | Live 30-day Orderbook Stream (`CreateStream` 25 ADA) | [`ea9d7021...6442f19e`](https://preprod.cardanoscan.io/transaction/ea9d7021401a5b486d5c3285cdf96b7d1b910c02a302919fdeacf34e6442f19e) |
| 7 | Live 30-day Orderbook Listing (`ListForBuyout` @ 21.5 ADA, active on dApp) | [`c72386e0...5a208d9a`](https://preprod.cardanoscan.io/transaction/c72386e05d62ff6a63449237d7253ddf0daefa88213448378792e0df5a208d9a) |

---

## ContractsLibrary Attribution vs. New Logic

| Source (`input-output-hk/contracts-library`) | New Protocol Logic (`LiquiVest`) |
|---|---|
| `Settings` (`settings_typed` validator + `get_settings_datum` CIP-31 Reference Input) | `ProtocolSettings` (`LiquiVestParams`: `pause_protocol`, `buyout_fee_bps <= 500`, `fee_collector`, `max_validity_ms`) |
| `VestingDatum`, `VestedAsset`, `vested_quantity`, `bundle_well_formed` | `on-chain/validators/liquivest.ak` (`stream.spend` with 11 redeemers: `Claim`, `Cancel`, `Revoke`, `ConfirmStream`, `ListForBuyout`, `CancelBuyout`, `BuyoutStream`, `TransferBeneficiary`, `TopUp`, `AcceptOffer`, `SplitStream`; Fair Clawback using finite `upper_bound`, non-custodial pause, schedule & deadline invariants) |
| `authorization.is_authorized` | Atomic `ListForBuyout` / `CancelBuyout` / `BuyoutStream` / `AcceptOffer` with `InlineDatum(own_ref)` anti-double-satisfaction & `StakeCredential` preservation |
| `Smart Wallet` + `lovelace_spending_limit` (`@contracts-library/meshjs`) | `off-chain/src/treasury.ts` (`SmartWalletTreasury.createStreamFromSmartWallet` atomic funding with inline `StreamDatum`) |

---

## Prerequisites

- **Aiken:** `v1.1.24` (pinned in `on-chain/aiken.toml`)
- **Node.js:** `>= 22` (with `npm`)
- **just:** command runner (`just --version`) — works natively on **Linux, macOS, and Windows PowerShell** (no `sh`/`Git Bash` required on Windows)
- **Optional:** `@bloxbean/yaci-devkit` (or Docker via `just -f devnet/Justfile docker-up`) to run local devnet integration tests

## Environment Configuration

All `.env` and `.env.local` files are gitignored. Choose the file matching what you are running:

| File | Used by | Purpose |
|---|---|---|
| `off-chain/.env.local` (copy from `off-chain/.env.example`) | `off-chain` CLI & scripts | `MNEMONIC`, optional `DEMETER_API_KEY` / `BLOCKFROST_API_KEY` / `KOIOS_API_KEY`. Falls back automatically to `KoiosProvider("preprod")` when keys are omitted. |
| `frontend/.env.local` (copy from `frontend/.env.example`) | `just frontend` (Vite dApp) | Browser-only `VITE_*` variables (`VITE_CARDANO_NETWORK`, optional `VITE_DEMETER_API_KEY`, `VITE_BLOCKFROST_API_KEY`, `VITE_KOIOS_API_KEY`). Vite reads **only** `VITE_*` from `frontend/`, preventing server-side keys from leaking into client bundles. Leave empty to use Koios via the built-in Vite proxy. |
| `.env` (optional, copy from `.env.example`) | Local Yaci DevKit | Shared `INDEXER_URL` / `YACI_ADMIN_URL` seam written by `just -f devnet/Justfile dev`. |

## Quickstart

```bash
just build      # Compile Aiken validators (Plutus V3) & bundle off-chain SDK
just test       # Run 55 Aiken unit tests + 11 off-chain unit tests (+ devnet if running)
just frontend   # Start the Preprod web dApp (Vite + React + CIP-30) on http://localhost:5173
```

> **Note on `just test`:** Without a running local Yaci DevKit (`INDEXER_URL`), the 2 off-chain integration tests (`contract.integration.test.ts`, `treasury.integration.test.ts`) and the `devnet` smoke test gracefully skip while all **55 Aiken checks** and **11 off-chain unit tests** execute. To run the full integration suite against a local devnet, start Yaci DevKit (`just -f devnet/Justfile dev` on Linux/macOS or `just -f devnet/Justfile docker-up` on Windows) and re-run `just test`.

## Troubleshooting

- **CIP-30 wallet collateral / fees:** Plutus V3 interactions (`Claim`, `ListForBuyout`, `BuyoutStream`) require a small pure-ADA collateral UTxO (~5 tADA) in your Preprod wallet (Eternl / Lace). Stream funds locked in the contract cannot serve as collateral.
- **Port 5173 in use:** Vite automatically falls back to `5174` and prints the active URL.

## Team

- **Gustavo Aversente** (@Gustavo324234) — [github.com/Gustavo324234/liquivest](https://github.com/Gustavo324234/liquivest)

## License

Licensed under the [Apache License, Version 2.0](LICENSE) (`Apache-2.0`).

Built with [input-output-hk/contracts-library](https://github.com/input-output-hk/contracts-library) (`Apache-2.0`).
