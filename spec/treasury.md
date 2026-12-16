# LiquiVest Institutional Custody Specification — `SmartWalletTreasury`

This document specifies `SmartWalletTreasury` (`off-chain/src/treasury.ts`), LiquiVest's institutional DAO treasury custody module built on the precompiled Plutus V3 `smart_wallet` multivalidator and delegated `withdraw-0` spender scripts from `contracts-library` (`input-output-hk/contracts-library-aiken` / `@contracts-library/meshjs` `v0.2.0`).

---

## 1. Purpose & Motivation

DAOs and institutional treasuries often delegate operational payroll/grant execution to a sub-committee (an M-of-N operational quorum in `WalletConfig`) while retaining ultimate sovereign authority in a root DAO Admin credential (`admin: Credential`, typically a cold Native Script N-of-M Multisig or governance contract).

An earlier prototype of `SmartWalletTreasury` suffered from two critical flaws that this specification eliminates:
1. **Broken `locker` Identity Bug**: It recorded `schedule.locker = Script(walletScriptHash)` inside funded `StreamDatum` outputs instead of `schedule.locker = admin`. Because `smart_wallet` is a stateful NFT-bearing multivalidator whose `spend` endpoint enforces wallet continuation rules (and does **not** expose a generic `withdraw-0` authorization endpoint for arbitrary external contracts), setting `locker = Script(walletScriptHash)` rendered `ConfirmStream`, `Revoke`, `Cancel`, and `MutualEarlySettle` permanently unusable.
2. **Insufficient Single-Rule Guard**: Relying solely on `lovelace_spending_limit` did not restrict *where* the operational M-of-N quorum could send funds, *what datum* a funded LiquiVest stream carried (allowing an insider quorum to substitute its own `locker` credential), or *how much* ADA could be burned via inflated transaction fees.

`SmartWalletTreasury` fixes both issues by mandating **`schedule.locker == admin` (the DAO Admin credential, NEVER `Script(walletScriptHash)`)** and enforcing a locked 3-rule delegated `withdraw-0` spender suite on every spend.

---

## 2. Architecture & `contracts-library` Components

### 2.1 Core `smart_wallet` Multivalidator

Compiled deterministically via `smartWalletScript(params: WalletParams)` with compile-time parameters:
- `seedUtxo: { txHash, outputIndex }` — Consumed once in `Mint` to guarantee uniqueness of the treasury's identifying NFT `(walletScriptHash, walletTokenName)`.
- `settingsPolicy: PolicyId` & `settingsTokenName: AssetName` — Identifies the CIP-31 reference input holding `SettingsDatum { current: WalletConfig { members, threshold }, ... }` for the base M-of-N operational signing floor (`0 < threshold <= count(unique(members))`).
- `walletTokenName: AssetName` — Default hex of `"liquivest-treasury"`.
- `admin: Credential` — Sovereign DAO Admin credential (`VerificationKey` or `Script` Multisig). Controls `Mint`, `UpdatePermissions`, and `Close`, **and** serves as the `schedule.locker` of every LiquiVest stream funded by the treasury.

Each treasury UTxO at `walletAddress` (optionally carrying the DAO's `StakeCredential`) holds the identifying NFT `(walletScriptHash, walletTokenName)`, treasury ADA and native tokens (e.g., `USDM`), and an inline `WalletDatum`:

```aiken
pub type WalletDatum {
  spenders: Pairs<ScriptHash, Data>,   // 3 stateless withdraw-0 scripts, each mapped to Data = 0
  depositors: Pairs<ScriptHash, Data>, // [] (open deposits) or optional asset deposit filters
}
```

### 2.2 Mandatory 3 Delegated `withdraw-0` Spender Scripts

Every script listed in `WalletDatum.spenders` is registered once via `RegisterCredential` + CIP-69 `Publish` witness during `mintWalletToken` (or `UpdatePermissions`), validating its canonical initial stateless marker (`Data = 0`), and **must** be invoked via a `0`-lovelace reward withdrawal (`invokeWithdrawalScript`) on every `Spend` transaction:

1. **`full_recipient_allow_list` (`fullRecipientAllowListScript`)**
   - **Parameters**:
     - `wallet: { kind: "script", hash: walletScriptHash }`
     - `walletTokenName`
     - `allowed: [liquivestStreamAddress]` — Exact full bech32 address of `LiquiVest` (`Script(liquivestScriptHash)` paired with the DAO's `StakeCredential`, matching `contract.getStreamAddress(daoStakeCredential)`).
   - **On-Chain Enforcement (`only_allowed_recipients`)**:
     - Every transaction output whose `payment_credential != Script(walletScriptHash)` **must** have its full `Address` (`payment_credential` **and** `stake_credential`) inside `allowed`.
     - Enforces `no_hidden_outflows(tx)`: `tx.proposal_procedures == []`, `tx.treasury_donation == None`, and no deposit-taking certificates (`RegisterCredential`, `RegisterAndDelegateCredential`, `RegisterDelegateRepresentative`, `RegisterStakePool`).
   - **Consequence for Transaction Building**: No change output may ever be emitted to an external payer wallet address during a `Spend`! All treasury inputs and network fees must be balanced directly out of the treasury's own continuing output (two-pass exact-fee calculation).

2. **`recipient_datum_check` (`recipientDatumCheckScript`)**
   - **Parameters**:
     - `wallet: { kind: "script", hash: walletScriptHash }`
     - `walletTokenName`
     - `rules: [{ credential: { kind: "script", hash: liquivestScriptHash }, check: streamDatumAdminLockerCheck }]`
   - **On-Chain Enforcement (`payouts_match_rules`)**:
     - Rejects any output to `Script(liquivestScriptHash)` that uses a `DatumHash` or `NoDatum` (requires `InlineDatum`).
     - Evaluates `DataCheck` recursively against `StreamDatum` (`Constr 0 [schedule, beneficiary_stake, revocable, buyout]`):
       - Outer `Constr { index: 0, fields: [scheduleCheck, beneficiaryStakeCheck, revocableCheck, buyoutCheck] }`:
         1. `scheduleCheck`: `Constr { index: 0, fields: [Anything, Equals(credentialToData(admin)), Anything, Anything, Anything, Anything] }` — **cryptographically pins `schedule.locker == admin`** (`DAO Admin`, never `Script(walletScriptHash)` and never an attacker credential).
         2. `beneficiaryStakeCheck`: `Anything` (validated by `stream.spend` upon stream consumption).
         3. `revocableCheck`: `OneOf([False, True])` (or `Anything` / DAO-pinned policy such as `Equals(True)` if a DAO mandates revocable-only grants; default pins valid boolean `OneOf([Constr 0 [], Constr 1 []])` and `buyout == None`).
         4. `buyoutCheck`: `Equals(Constr 1 [])` (`None` — newly funded streams cannot start pre-listed for buyout).

3. **`fee_cap` (`feeCapScript`)**
   - **Parameters**:
     - `wallet: { kind: "script", hash: walletScriptHash }`
     - `walletTokenName`
     - `maxFee: number` (positive lovelace cap, e.g. `2_000_000` lovelace = `2.0 ADA`, configurable with safe headroom over Plutus V3 execution fees).
   - **On-Chain Enforcement (`fee_within_cap`)**:
     - Asserts `tx.fee <= maxFee` (`maxFee > 0`).
     - Closes the last remaining value-destruction vector where a compromised M-of-N operational quorum, unable to redirect outputs outside `allowed`, attempts to grief the DAO by burning treasury ADA into a massive transaction fee.

*(Optional Extension)*: DAOs requiring per-tx or periodic velocity caps may additionally compose `lovelace_spending_limit` or `lovelace_spending_period_limit` alongside these 3 mandatory scripts in `WalletDatum.spenders`.

---

## 3. Lifecycle & Two-Pass Exact-Fee Stream Funding

### 3.1 Initialization (`mintWalletToken`) & Deposits (`deposit`)
1. **Wallet Config Deployment**: DAO deploys a `settings_typed` UTxO holding `WalletConfig { members, threshold }` controlled by `admin` (with timelocked `applyDelay` on Mainnet).
2. **Treasury Minting (`mintWalletToken`)**: Consumes `seedUtxo`, authorized by `admin` (key signature or Native Multisig `withdraw-0` with `authorizer: { manual: true }`), mints `1` `(walletScriptHash, walletTokenName)` NFT into `walletAddress` with inline `WalletDatum` containing the 3 spender script hashes mapped to `0` (`Constr` / integer `0` canonical stateless `Data` per `contracts-library`), and publishes (`RegisterCredential` + `Publish` redeemer) all 3 withdrawal scripts in the same transaction.
3. **Permissionless / Guarded Deposit (`deposit`)**: Any contributor or treasury pipeline adds ADA and/or native tokens (`USDM`) via `Deposit { out_ix }`, preserving the wallet NFT, `walletAddress`, `spenders` verbatim, and increasing UTxO value.

### 3.2 Funding ADA or Native-Token Streams (`createStreamFromSmartWallet`)
Because `full_recipient_allow_list` forbids any output to an external fee-payer wallet's change address, `SmartWalletTreasury` funds streams self-sufficiently from `treasuryUtxo` using a **two-pass exact-fee balance**:

1. **Stream Asset & Datum Construction**:
   - Supports **both** pure-ADA streams (`vesting = [{ policyId: "", assetName: "", total: amountLovelace }]`) and single native-token streams (`vesting = [{ policyId, assetName, total: tokenAmount }]` paired with companion `min-ADA`, e.g., `2_000_000` lovelace).
   - Extracts `beneficiary` payment credential and optional inline `beneficiary_stake` from `beneficiaryAddress` (rejecting pointer addresses).
   - Sets **`schedule.locker = this.admin`** (the DAO Admin credential).
   - Sets `buyout = null`.
   - Targets `streamAddr = contract.getStreamAddress(daoStakeCredential)` (the exact single address in `full_recipient_allow_list`).
2. **Two-Pass Exact Fee Balancing (Zero External Change Output)**:
   - **Pass 1 (Fee Estimation)**: Construct the Plutus V3 `Spend` transaction spending `treasuryUtxo` (and no external wallet value inputs — collateral-only input comes from a signer wallet, which produces no regular output on valid execution), invoking all 3 `withdraw-0` spender scripts, referencing `walletSettingsUtxo`, adding `threshold` member `guard.pubKey` witnesses, creating the `LiquiVest` stream output (`streamOutValue`), and setting the provisional treasury continuation lovelace to `treasuryLovelace - streamOutLovelace - estimatedFee`. Evaluate script ExUnits and exact ledger fee `exactFee`.
   - **Pass 2 (Exact Balance)**: Set treasury continuation lovelace to `treasuryLovelace - streamOutLovelace - exactFee` (verifying `exactFee <= maxFee` and remaining treasury lovelace satisfies `min-ADA` for the NFT + remaining native tokens) and remaining native tokens to `treasuryTokens - streamOutTokens`, producing **only two outputs**:
     1. Treasury continuation UTxO at `walletAddress` (exempt from `full_recipient_allow_list` because `payment_credential == Script(walletScriptHash)`, validated by `validate_spend_continuation`).
     2. Funded `LiquiVest` stream UTxO at `streamAddr` (in `allowed`, carrying inline `StreamDatum` with `locker == admin`).

### 3.3 Post-Funding Stream Administration by `DAO Admin`
Because `schedule.locker == admin` (e.g., `VerificationKey(adminPkh)` or `Script(daoNativeMultisigHash)`):
- The DAO Admin can directly execute **`ConfirmStream`**, **`Revoke`**, **`SplitStream`** (while revocable), **`Cancel`** (post-recovery), and **`MutualEarlySettle`** (returning discounted savings back to the treasury via `Deposit` or DAO vault) using standard `is_authorized(admin, ...)` without ever needing `smart_wallet` to act as a `withdraw-0` signer.

---

## 4. Guarantees & Explicit Trust Boundaries

### What `SmartWalletTreasury` Guarantees On-Chain
1. **Zero Unauthorized Destinations**: Even if `100%` of the operational M-of-N `WalletConfig` members collude, they **cannot** send 1 lovelace or 1 token to any address other than the allow-listed `LiquiVest` script address carrying the DAO's own `StakeCredential`, nor leak ADA via governance proposals, treasury donations, or credential registration deposits (`no_hidden_outflows`).
2. **Sovereign Clawback & Control Preservation (`locker == admin`)**: Operational M-of-N signers **cannot** create a stream with `locker` set to their own key or to an unspendable script hash; `recipient_datum_check` enforces `schedule.locker == admin` on every output to `LiquiVest`.
3. **Bounded Fee Griefing**: Operational M-of-N signers **cannot** burn treasury ADA through excessive fees (`tx.fee <= maxFee`).
4. **NFT & Permission Integrity**: Across every `Spend`, `validate_spend_continuation` ensures the wallet NFT remains at `walletAddress`, `reference_script == None`, `spenders` and `depositors` remain intact with canonical stateless `Data = 0`, and no phantom NFT-less outputs are created at `walletScriptHash`.

### Known Limits & Operational Mitigations
1. **Malicious Beneficiary Selection by Operational M-of-N Quorum**: Within `WalletConfig` (`M-of-N`), a colluding operational quorum could still fund a stream to an unauthorized `beneficiary` or with `revocable = False` (unless the DAO configures `revocableCheck = Equals(True)` in `recipient_datum_check`).
   - *Mitigation*: Institutional DAOs should pin `revocableCheck = Equals(True)` (and optionally compose `lovelace_spending_period_limit` / `spending_window`) so operational signers can only originate **revocable** streams within a period budget, while only the root `DAO Admin` can later invoke `ConfirmStream` after verifying the grant off-chain!
2. **Root `admin` Authority**: As documented in `contracts-library`, `admin` is the root trust anchor of `smart_wallet`: `admin` can call `UpdatePermissions` to swap spender scripts or `Close` to burn the wallet NFT and withdraw all treasury funds. On Mainnet, `admin` **must** be a multi-party Native Script Multisig (e.g., 3-of-5 hardware wallets) or DAO governance script, never a single hot key.
3. **Protocol Fee Drift vs `fee_cap`**: Because `maxFee` is compiled into `feeCapScript`'s hash, if Cardano ledger parameters increase base transaction fees above `maxFee`, `Spend` would be blocked until `admin` executes a single atomic `UpdatePermissions` swapping the old `feeCapScript` for one with a higher `maxFee`. Configure `maxFee` with `~3x` headroom (e.g., `2_000_000` lovelace vs `~450_000` lovelace typical spend fee).

---

## 5. Treasury Completeness Conditions (`CT1`–`CT8`)

Every condition below **must** succeed in `treasury.test.ts` and `treasury.integration.test.ts` (`LV-09` / `LV-12`):

- **`CT1` (Deterministic Script & Rule Derivation)**: `SmartWalletTreasury` deterministically derives `walletScript`, `fullRecipientAllowListScript`, `recipientDatumCheckScript`, and `feeCapScript` for both `VerificationKey` and `Script` (Native Multisig) `admin` credentials.
- **`CT2` (`mintWalletToken` Initialization)**: Consuming `seedUtxo` with `admin` authorization mints the treasury NFT into `walletAddress` and publishes/registers all 3 delegated `withdraw-0` spender scripts with canonical stateless `Data = 0`.
- **`CT3` (`deposit` ADA and Native Tokens)**: Depositing additional ADA and native tokens (`USDM`) via `walletDepositParts` preserves the NFT, `spenders` map, and `walletAddress` without requiring M-of-N spender signatures.
- **`CT4` (Two-Pass Pure-ADA Stream Funding with `locker == admin`)**: Operational M-of-N quorum funds a pure-ADA LiquiVest stream from `treasuryUtxo` with exact two-pass fee balancing (zero external change output), `tx.fee <= maxFee`, exact DAO `StakeCredential` on `streamAddr`, and `StreamDatum.schedule.locker == admin`.
- **`CT5` (Two-Pass Native-Token `USDM` Stream Funding)**: Operational M-of-N quorum funds a single-token (`USDM` + companion `min-ADA`) LiquiVest stream from `treasuryUtxo` while retaining the remaining `USDM` and ADA inside the continuing treasury UTxO.
- **`CT6` (Post-Funding `ConfirmStream` & `Revoke` by `DAO Admin`)**: After `SmartWalletTreasury` funds a revocable stream, `admin` successfully executes `ConfirmStream` or `Revoke` on `LiquiVest` (proving the `locker == Script(walletScriptHash)` deadlock bug is resolved).
- **`CT7` (Post-Funding `MutualEarlySettle` Co-Signed by `DAO Admin`)**: After `ConfirmStream`, `admin` and `beneficiary` successfully execute `MutualEarlySettle` on a treasury-originated stream, returning discounted savings to the DAO.
- **`CT8` (Atomic `UpdatePermissions` & `Close` by `DAO Admin`)**: `admin` can rotate `feeCapScript` via `UpdatePermissions` (unregistering the old credential and publishing the new one atomically) and close the treasury via `Close` (burning the NFT and unregistering all 3 spender scripts).

---

## 6. Treasury Adversarial Rejection Conditions (`RT1`–`RT10`)

Every condition below **must** be rejected on-chain or by the builder (`LV-09` / `LV-12`):

- **`RT1` (Unauthorized Destination / External Change Leak)**: Any `Spend` transaction that includes an output to an attacker address, a signer's personal change address, or any address other than `walletAddress` and the allow-listed `LiquiVest` address fails `full_recipient_allow_list`.
- **`RT2` (`LiquiVest` Output with Stripped or Foreign `StakeCredential`)**: A `Spend` paying `Script(liquivestScriptHash)` paired with `None` or an attacker's `StakeCredential` (instead of the DAO's allow-listed `StakeCredential`) fails `full_recipient_allow_list`.
- **`RT3` (Hidden Outflow Bypass via Proposals, Donations, or Deposit Certificates)**: A `Spend` attempting to leak treasury ADA via `treasury_donation`, `proposal_procedures`, or a `RegisterCredential` / `RegisterStakePool` deposit fails `no_hidden_outflows` in `full_recipient_allow_list`.
- **`RT4` (Hijacked `locker` Credential in `StreamDatum`)**: A `Spend` creating a `LiquiVest` stream output whose `schedule.locker` is set to an attacker key, an operational M-of-N member, or `Script(walletScriptHash)` (anything `!= admin`) fails `recipient_datum_check`.
- **`RT5` (DatumHash, Missing Datum, or Pre-Listed `buyout != None` Output)**: A `Spend` sending funds to `LiquiVest` with `NoDatum`, `DatumHash`, malformed `StreamDatum` constructor shape, or `buyout = Some(_)` fails `recipient_datum_check`.
- **`RT6` (Fee-Burn Griefing Above `maxFee`)**: A `Spend` whose `tx.fee > maxFee` (even by `1` lovelace) fails `fee_cap`.
- **`RT7` (Omitted Delegated `withdraw-0` Script)**: A `Spend` that omits any of the 3 `withdraw-0` withdrawals (`full_recipient_allow_list`, `recipient_datum_check`, or `fee_cap`) fails `withdrawals_invoked` in `smart_wallet`.
- **`RT8` (Sub-Threshold M-of-N Signatures)**: A `Spend` signed by `threshold - 1` operational members (or signed multiple times by non-members) fails `signed_m_of_n` in `smart_wallet`.
- **`RT9` (Stateless Marker Tampering or Value Inflation on `Spend`)**: Mutating any spender's `Data` away from `0`, altering the `spenders` / `depositors` key sets during `Spend`, dropping the treasury NFT, or attaching a `reference_script` to the treasury continuation fails `smart_wallet` / `reference_withdraw`.
- **`RT10` (Out-of-Band Spender Unregistration or Unauthorized `UpdatePermissions` / `Close`)**: Attempting to unregister any of the 3 spender stake credentials while still listed in `WalletDatum.spenders`, or invoking `UpdatePermissions` / `Close` without `admin` authorization, fails on-chain.
