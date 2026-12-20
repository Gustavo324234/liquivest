# LiquiVest

**On-chain B2B treasury streaming & reverse factoring on Cardano — keep ~3% native ADA staking on locked budgets, protect delivery with Fair Clawback, and unlock instant partial liquidity without token dumps.**

- **Live Landing & 3-Actor Financial Simulator:** [liquivest.orioncrea.com](https://liquivest.orioncrea.com)
- **Hosted `Preprod` dApp (CIP-30):** [liquivest.orioncrea.com/dapp/](https://liquivest.orioncrea.com/dapp/)
- **Repository:** [github.com/Gustavo324234/liquivest](https://github.com/Gustavo324234/liquivest)

> **60-Second Executive Summary:** A DAO locks `1,000,000 ADA` for a 12-month grant program. LiquiVest keeps the locked ADA delegated to the DAO's own stake key, protects delivery via **Fair Clawback**, and turns approved milestones into **enforceable on-chain invoices (Reverse Factoring)**. Contributors cash out **only the slice they need (`10%–90%`)** either directly with the DAO via **Dynamic Discounting** (zero external LPs required, zero double-capital lockup) or with secondary buyers in one atomic transaction. Core streaming costs **`0 ADA`**; atomic early settlements pay **`0.30%`**. **A `1.5 ADA` vesting tool creates a static schedule; LiquiVest creates the treasury control plane and the atomic buyer for that schedule.**

---

## The Problem (Two Treasury Realities on Cardano)

DAOs, Catalyst-funded teams, and Cardano protocols face three broken trade-offs when distributing grants, contributor payroll, or token allocations:

1. **Forfeited Staking Yield (ADA Treasuries & Catalyst Grants):** Paying upfront drains treasury Runway immediately, while locking ADA in standard enterprise-address vesting contracts forfeits **~2.5%–3% APY** in native Cardano staking rewards (~15,000 ADA/yr lost per 1M ADA 12-month linear program).
2. **Rigid Vesting vs. Multisig Overhead:** Standard linear vesting is all-or-nothing (no fair mid-stream cancellation if a grantee stops delivering), whereas manual monthly milestone transfers create recurring multisig friction and human delay.
3. **Forced 100% OTC Sales & DEX Token Dumps (ADA & Protocol Tokens):** Contributors with urgent real-world expenses cannot tap a fraction of their stream. With native protocol tokens, they are forced to sell 100% of their position OTC at steep `5%–15%` discounts or dump unlocked cliffs into thin DEX liquidity.

## The Solution: 3-Stage On-Chain Reverse Factoring

Built on Plutus V3 and `input-output-hk/contracts-library`, **LiquiVest** separates **delivery risk** from **time/liquidity value** so incentives never collide:

1. **Stage 1 — Protected Delivery (`CreateStream` · `SplitStream` · `Revoke`):**
   - **Native Staking Retained (ADA Grants):** Every continuing stream output enforces exact payment + `StakeCredential` preservation so locked ADA keeps compounding for the originating treasury.
   - **Fair Clawback (`Revoke`):** While `revocable: True`, the DAO can terminate anytime; an asymmetric finite `upper_bound` guarantees the contributor receives every lovelace accrued up to that second, returning only the unvested remainder to the DAO.
   - **Milestone Tranching (`SplitStream`):** A DAO can fund one master grant, split out a `10%–90%` milestone slice when delivered, and keep the remaining unapproved tranches protected by Fair Clawback.
2. **Stage 2 — Approved On-Chain Receivable (`ConfirmStream`):**
   - Once a deliverable is verified, the DAO flips only that tranche `revocable: True → False`. Just like **corporate confirming (reverse factoring)**, delivery risk is now zero: the DAO keeps its capital earning staking yield until maturity while the contributor holds a risk-free on-chain receivable.
3. **Stage 3 — Partial Cashout Without Dumps (`SplitStream` + `MutualEarlySettle` or `BuyoutStream`):**
   - **Sell Only What You Need:** Instead of liquidating 100%, a contributor splits an irrevocable stream (`e.g., 25% sold / 75% retained`) — covering urgent expenses while keeping 75% long-term alignment.
   - **Day-1 Liquidity via True Dynamic Discounting (`MutualEarlySettle`):** Zero cold-start dependency on external LPs. With dual signatures (DAO + Contributor), `MutualEarlySettle` **closes the locked UTxO itself** (zero double-capital lockup), pays the contributor instant discounted cash, collects the `0.30%` protocol fee, and immediately unlocks the discount savings (or absorbs native tokens off the market so they never hit DEX pools) back to the DAO.
   - **Open Factoring Orderbook (`ListForBuyout` · `BuyoutStream` ):** Ecosystem funds and fixed-income buyers acquire solvency-verified streams atomically in one transaction.

---

## Market Positioning (Why Not a `1.5 ADA` Vesting Tool?)

| Category | Core Job | Staking on Locked ADA | Mid-Stream Fair Clawback | Partial Liquidity (`10–90%`) | Pricing & Settlement |
|---|---|---|---|---|---|
| **Standard Linear Vesting** | Static schedule lock | Typically forfeited (enterprise addr) | Irrevocable or 0/1 | No | Flat fee (e.g., `1.5 ADA`/stream), **no buyer** |
| **Manual OTC Desks** | Off-chain cashout | N/A | N/A | Manual / all-or-nothing | `5%–15%` discount + counterparty risk |
| **DeFi Lending Pools** | Over-collateralized debt | Locked in shared pool | N/A | Requires liquid collateral | Variable APR + oracle/liquidation risk |
| **LiquiVest** | **Treasury control + Reverse Factoring** | **Preserved** (DAO stake key) | **Yes** (`Revoke` exact accrued) | **Yes (`SplitStream` + Settle/Buyout)** | **`0 ADA` streaming · `0.30%` atomic settlement** |

### Separated 3-Actor Economics (`10,000 ADA`Confirmed Receivable · 6-Month Remaining · `5%` Discount)
- **DAO / Treasury:** Pays **`0 ADA`** protocol fee to create, split, confirm, or revoke. On ~5,000 ADA average locked balance at 3% APY, retains **~75 ADA** in native staking rewards — or via `MutualEarlySettle`, unlocks **`+500 ADA` immediate budget savings** from the locked UTxO itself.
- **Contributor (Seller):** Pays **`30 ADA` (`0.30%`)** *only* when cashing out early — receiving **`9,470 ADA` net instantly** (vs. `500–1,500 ADA` OTC brokerage friction), or splits `25%` to raise `2,367.5 ADA` while keeping `7,500 ADA` vesting.
- **External Buyer (Orderbook):** Pays `9,500 ADA` for `10,000 ADA` isolated in a dedicated UTxO (zero oracle or pool risk) → **`+500 ADA` fixed profit** (**~10.5% gross simple APR · ~7.5% net spread** above ~3% native ADA staking, claimable linearly day by day).

---

## Business Model & Why Fees Cannot Be Trivially Bypassed

- **Zero-CAC Protocol Wedge (`0 ADA` Core Streaming):** `Create`, `Claim`, `Revoke`, `ConfirmStream`, and `SplitStream` charge **`0 ADA`** protocol fee — outcompeting flat-fee (`1.5 ADA`) vesting tools to win DAO treasury distribution.
- **Un-Bypassable `0.30%` Atomic Settlement Fee (`1.5 ADA` min-UTxO floor):**
  - Enforced on-chain across `BuyoutStream` and `MutualEarlySettle` via `ProtocolSettings` (hard-capped `<= 500 bps`).
  - **Why `TransferBeneficiary` (`0 ADA`) does not break unit economics:** `TransferBeneficiary` exists for safe hardware/compromised wallet rotation and carries **zero payment escrow** (unacceptable counterparty risk between strangers) and **cannot unlock funds before `end_time`**. To unlock confirmed capital early via Dynamic Discounting, DAO and Contributor *must* use `MutualEarlySettle`, where the `0.30%` fee is enforced by the Plutus V3 validator.
- **Scalable B2B Treasury OS (Hybrid Revenue Engine):** No protocol token or inflationary emissions; fees are collected in ADA. While `0.30%` prices trustless liquidity settlement, recurring revenue scales via a USD/stablecoin-priced **B2B Treasury Suite** (\$250/mo target tier: CSV batch payroll automation, dynamic discounting workflows, Catalyst audit/accounting exports, and `Smart Wallet` spending-limit orchestration).

---

## Architecture, Security Guarantees & Mainnet Roadmap

```
Treasury / DAO
   │  CreateStream (inline StreamDatum + preserved StakeCredential)
   ▼
LiquiVest Plutus V3 Validator (12d05dba...412353) ◀── CIP-31 Ref Input: ProtocolSettings (b34eb433...)
   ├──▶ SplitStream (10–90% parallel eUTxO tranching on revocable milestones or irrevocable receivables)
   ├──▶ Revoke (Fair Clawback via finite upper_bound; accrued→beneficiary, unvested→treasury)
   ├──▶ ConfirmStream (flips approved tranche revocable: True → False for Reverse Factoring)
   ├──▶ Claim (partial linear or 100% maturity drain; non-custodial even when protocol paused)
   ├──▶ MutualEarlySettle (dual-signed Dynamic Discounting; closes UTxO directly + 30 bps / 1.5 ADA fee)
   └──▶ ListForBuyout ──▶ BuyoutStream (on-chain unvested solvency + pure-ADA fair-value
                                                       ceiling + InlineDatum(own_ref) anti-double-satisfaction)
```

- **Strict On-Chain Security Enforced Today (**10 Redeemers · 107 Aiken Tests (13 fuzz) · 13 094 checks with `--max-success 1000` · `stream.spend` hash `12d05dba…` / 9 096 bytes**):**
  - **Non-Custodial Principal:** Emergency `pause_protocol` can only pause secondary settlements (`ListForBuyout`, `BuyoutStream`, `MutualEarlySettle`); it can **never** block `Claim`, `Cancel`, `Revoke`, `CancelBuyout`, `TransferBeneficiary`, or `SplitStream`.
  - **On-Chain Unvested Solvency & Fair-Value Guard:** Every secondary listing and settlement (`ListForBuyout`, `BuyoutStream`, `MutualEarlySettle`) verifies on-chain at consensus-bounded `lower_bound < end_time` that the UTxO physically holds **100% of all unvested schedule assets** (blocking underfunded/fake stream listings on-chain) and caps pure-ADA settlement prices at `<= locked_lovelace`.
  - **Validity Window Safety Floor:** `ProtocolSettings` enforces `buyout_fee_bps <= 500` and `max_validity_ms >= 60,000 ms` so Fair Clawback (`Revoke`) can never be bricked by sub-minute validity parameters.
- **Mainnet Launch Gates (8-Week Roadmap):**
  1. **Dedicated Kupo Indexer + Optional Genesis Stream NFT (Weeks 1–2):** Replace public Koios `/credential_utxos` discovery with a dedicated Kupo instance + optional one-shot stream ID token for instant enterprise indexing.
  2. **Multi-Sig Governance & Stablecoin Settlement (Weeks 3–4):** Upgrade `Settings` admin and `fee_collector` from `VerificationKey` to multi-sig `Credential` (`Script` hash) and add `USDM` / `USDA` settlement denomination alongside ADA.
  3. **External Plutus V3 Audit & 3 DAO Design Partners (Weeks 5–8):** Complete third-party smart contract audit (strict gate before Mainnet TVL) and onboard 3 Catalyst/Cardano DAO treasuries.

---

## Preprod Deployment

| Component | Identifier / Address (`Preprod`) |
|---|---|
| `Settings` Policy ID | `b34eb433a3fb805468e8e8e8edf8406a9800ccf8c5d3ff865616eb53` |
| `Settings` Script Address | `addr_test1wze5adpn50acq4rgar5w3m0cgp4fsqxvlrza8lux2ctwk5cwucdku` |
| `Settings` Init Tx | `b5a2524aabaabc9af41dffc5a525d6fa56a14fea14606f623fe4f441d63fce17` |
| `LiquiVest` Stream Script Hash (`HEAD`) | `12d05dbae5c4385ac44166e761c5888ac4edd5e6695172a95a412353` (VF-26; 9 096 bytes) |
| `LiquiVest` Script Address (Preprod Treasury) | `addr_test1zrjpjpdzzesknyswfekgh7sslw3kqxvgmn7nzpmmq00wxfnd72uyxgprjgc343xxzvvu50e36l7cehj0yh2jkgymyytqkjjcaq` |
| `LiquiVest` Script Address (Enterprise) | `addr_test1wrjpjpdzzesknyswfekgh7sslw3kqxvgmn7nzpmmq00wxfspzq7qp` |
| `Smart Wallet` Script Hash | *Derived per treasury `seedUtxo` + `Settings`* |
| Landing & Financial Simulator | [https://liquivest.orioncrea.com](https://liquivest.orioncrea.com) |
| Hosted `Preprod` dApp (CIP-30) | [https://liquivest.orioncrea.com/dapp/](https://liquivest.orioncrea.com/dapp/) |

> **Note (pre-redeploy):** The public Preprod deployment still reflects the *previous* schema (12 redeemers, legacy `fee_collector` datum). The `HEAD` validator above uses the current 10-redeemer schema (`fee_collector: Address`) plus the VF-26 locker-savings guarantee, with hash `12d05dbae5c4385ac44166e761c5888ac4edd5e6695172a95a412353` (9 096 bytes); the public deployment will be redeployed with this new hash in LV-21. The transactions listed below were executed on the previous deployment.

### Verified `Preprod` Transactions (Full End-to-End Lifecycle)

Every step of the upgraded **Create → Milestone SplitStream → ConfirmStream / Fair Clawback (`Revoke`) → Partial Claim → Solvency-Guarded ListForBuyout → Atomic BuyoutStream → Dual-Signed Dynamic Discounting (`MutualEarlySettle`) → Final Claim** lifecycle is executed and verified on Cardano Preprod across two distinct wallets (Treasury / Buyer `addr_test1qqalpu...7wt965` and Contributor / Seller `addr_test1qqf2y3...hcsjel`):

| Step | Operation | Transaction Hash (`preprod.cardanoscan.io`) |
|---|---|---|
| 0 | `Settings` Init (`30 bps` fee, `1.5 ADA` floor, `600s` max validity) | [`b5a2524a...63fce17`](https://preprod.cardanoscan.io/transaction/b5a2524aabaabc9af41dffc5a525d6fa56a14fea14606f623fe4f441d63fce17) |
| 1 | `CreateStream` (50 ADA revocable grant `Treasury → Contributor`, stake-preserved) | [`3a0a7741...38de1bc`](https://preprod.cardanoscan.io/transaction/3a0a7741a98d1bcb3cab495e1ea03f540374c10be5679db0755aa001938de1bc) |
| 2 | `SplitStream` (50% / 50% revocable milestone tranching by Treasury → two 25 ADA child UTxOs) | [`ed0ba64c...7218c77`](https://preprod.cardanoscan.io/transaction/ed0ba64cc6e57968a13ac27b1780119379d5573cef145d00f86f921867218c77) |
| 3 | `ConfirmStream` (Milestone 1 `#0` approved irrevocable → enforceable on-chain receivable) | [`7ca95dd4...a23dbf3`](https://preprod.cardanoscan.io/transaction/7ca95dd4b5eaf20d3eb21745b3e2b223783953f1ec5c2784be4f84673a23dbf3) |
| 4 | `Claim` (Contributor claims accrued mid-stream balance on Milestone 1 at `0 ADA` fee) | [`aabf1651...d33f2dc`](https://preprod.cardanoscan.io/transaction/aabf1651895b0f474c8886552d0bcc4c2053027757bff5e51f1cd351ad33f2dc) |
| 5 | `ListForBuyout` (Contributor lists remaining Milestone 1 @ 11 ADA; on-chain solvency & fair-value verified) | [`767abaab...a0f14f1`](https://preprod.cardanoscan.io/transaction/767abaabf12357f8a4fe32c5a079c946ae92dd64ecfae61d04151a416a0f14f1) |
| 6 | `BuyoutStream` (Distinct buyer atomically buys Milestone 1 @ 11 ADA; `1.5 ADA` fee floor collected) | [`fb5a014c...9c7786a`](https://preprod.cardanoscan.io/transaction/fb5a014cf2189654085489a19b8e62c96cd6bc9ea9f73ed10c6f86bb59c7786a) |
| 7 | `Revoke` (**Fair Clawback** on unconfirmed Milestone 2 `#1`; accrued→Contributor, unvested→Treasury) | [`281c6db6...6614328`](https://preprod.cardanoscan.io/transaction/281c6db6748bbabae781302a0e8c438307094e20968605367d28f096d6614328) |
| 8 | `MutualEarlySettle` (**Dual-signed Dynamic Discounting** on 25 ADA receivable [`b6278702...`](https://preprod.cardanoscan.io/transaction/b6278702bd1f7f0b6e81f448ab0327b86903d380c3cdbb5640d259b2d03c0bf3) @ 22 ADA; UTxO closed, +3 ADA DAO savings, `1.5 ADA` fee) | [`b01ff2d7...a6305a7`](https://preprod.cardanoscan.io/transaction/b01ff2d7ee42dea980a4007c18c9e40d88205470914ce7b4afc7d8e71a6305a7) |
| 9 | `Final Claim` (New owner drains 100% of matured Milestone 1 at `0 ADA` protocol fee) | [`a556aa7e...da2bece`](https://preprod.cardanoscan.io/transaction/a556aa7ed4ebb9fc7686c70d431fb69381870d833d27f0d278c0f3847da2bece) |
| 10 | Live 30-day Orderbook Stream (`CreateStream` 25 ADA) | [`ab1c5cbb...394cde0`](https://preprod.cardanoscan.io/transaction/ab1c5cbbf0331a803e40e7ab389da0f8f617e643b9f6667ce90739863394cde0) |
| 11 | Live 30-day Orderbook Listing (`ListForBuyout` @ 21.5 ADA, active on dApp) | [`ba3f8ab7...50d21e1`](https://preprod.cardanoscan.io/transaction/ba3f8ab7f17231ff2660433b6bad130fc9c13861f75365d4ecc92f3ff50d21e1) |

---

## ContractsLibrary Attribution vs. New Logic

| Source (`input-output-hk/contracts-library`) | New Protocol Logic (`LiquiVest`) |
|---|---|
| `Settings` (`settings_typed` validator + `get_settings_datum` CIP-31 Reference Input) | `ProtocolSettings` (`LiquiVestParams`: `pause_protocol`, `buyout_fee_bps <= 500`, `fee_collector`, `max_validity_ms >= 60_000`) |
| `VestingDatum`, `VestedAsset`, `vested_quantity`, `bundle_well_formed` | `on-chain/validators/liquivest.ak` (`stream.spend` with **10 redeemers**: `Claim`, `Cancel`, `Revoke`, `ConfirmStream`, `ListForBuyout`, `CancelBuyout`, `BuyoutStream`, `TransferBeneficiary`, `SplitStream`, `MutualEarlySettle`; Fair Clawback via finite `upper_bound`, revocable milestone tranching, zero-double-capital Dynamic Discounting, on-chain unvested solvency & pure-ADA fair-value guards) |
| `authorization.is_authorized` | Atomic `ListForBuyout` / `BuyoutStream` / `MutualEarlySettle` with `InlineDatum(own_ref)` anti-double-satisfaction & `StakeCredential` preservation |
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
| `frontend/.env.local` (copy from `frontend/.env.example`) | `just frontend` (Vite dApp) | Browser-only `VITE_*` variables (`VITE_CARDANO_NETWORK`, optional `VITE_API_BASE_URL`, `VITE_MARKETPLACE_API_URL`). **No API keys:** the browser sends all chain requests to the backend proxy (`/api/provider/:network`, `/api/streams/:network`). Vite proxies `/api` to `http://127.0.0.1:8787` in dev. |
| `.env` (optional, copy from `.env.example`) | Local Yaci DevKit | Shared `INDEXER_URL` / `YACI_ADMIN_URL` seam written by `just -f devnet/Justfile dev`. |

## Quickstart

```bash
just demo       # One-command quickstart: compile Plutus V3 + off-chain SDK and launch the Preprod dApp
```

Or run each step individually:

```bash
just build      # Compile Aiken validators (Plutus V3) & bundle off-chain SDK
just test       # Run 107 Aiken tests (13 fuzz) + 72 off-chain unit tests (3 integration files need a devnet)
just frontend   # Start the Preprod web dApp (Vite + React + CIP-30) on http://localhost:5173
```

The frontend needs the backend running for chain reads and submissions. Configure indexer keys only in `server/.env` (they stay on the server; never in `VITE_*` variables):

```bash
cp frontend/.env.example frontend/.env.local   # optional: choose default network and API base
cp server/.env.example server/.env             # set indexer keys and script/settings addresses
```

> **Note on `just test`:** Without a running local Yaci DevKit (`INDEXER_URL`), the 3 off-chain integration files (`contract.integration.test.ts`, `treasury.integration.test.ts`, `attack.integration.test.ts`) and the `devnet` smoke test gracefully skip while all **107 Aiken tests (13 fuzz)** and **72 off-chain unit tests** execute. To run the full integration suite against a local devnet, start Yaci DevKit (`just -f devnet/Justfile dev` on Linux/macOS or `just -f devnet/Justfile docker-up` on Windows) and re-run `just test`.
>
> **Note on the bundled blueprint:** After changing `on-chain/`, run `just build` (or copy `on-chain/plutus.json` to `blueprint/plutus.json`) and then `npm test` in `off-chain/`. Running `npx vitest run` directly does not regenerate `off-chain/src/blueprint.generated.ts` and can test against an older script.

## Troubleshooting

- **CIP-30 wallet collateral / fees:** Plutus V3 interactions (`Claim`, `ListForBuyout`, `BuyoutStream`) require a small pure-ADA collateral UTxO (~5 tADA) in your Preprod wallet (Eternl / Lace). Stream funds locked in the contract cannot serve as collateral.
- **Port 5173 in use:** Vite automatically falls back to `5174` and prints the active URL.

## Team

- **Gustavo Aversente** (@Gustavo324234) — [github.com/Gustavo324234/liquivest](https://github.com/Gustavo324234/liquivest)

## License

Licensed under the [Apache License, Version 2.0](LICENSE) (`Apache-2.0`).

Built with [input-output-hk/contracts-library](https://github.com/input-output-hk/contracts-library) (`Apache-2.0`).
