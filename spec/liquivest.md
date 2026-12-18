# LiquiVest Protocol Specification

LiquiVest is a non-custodial Cardano Plutus V3 protocol for programmable treasury streaming, fair clawback on revocable streams, bilateral dynamic discounting, and atomic multi-asset secondary-market liquidity (stream/invoice factoring) with native staking credential preservation.

This document is the normative formal specification for `stream.spend` (`on-chain/validators/liquivest.ak`) and `ProtocolSettings` (`on-chain/lib/protocol_settings.ak`). Every on-chain validator rule, off-chain transaction builder, unit test (`C*` / `R*`), and property-based fuzzer (`P*`) traces directly to the identifiers defined here.

**Current `HEAD` verification figures:** `aiken check` reports **107 tests** (13 fuzz properties); `aiken check --max-success 1000` reports **13 094 checks**, 0 errors; the compiled `stream.spend` hash is `12d05dbae5c4385ac44166e761c5888ac4edd5e6695172a95a412353` and its size is **9 096 bytes**.

---

## 1. Executive Summary

- **Single-Asset Vesting UTxO Model (`[VestedAsset]`)**: Every LiquiVest stream UTxO governs **exactly one** vesting asset (`schedule.vesting == [single_asset]`) — either pure ADA (`policy == ""`, `name == ""`) or a single native token (`policy != ""`, `total > 0`) accompanied only by its ledger-required minimum ADA (`min-ADA`). Multi-asset treasury grants are represented as independent UTxOs (created atomically in a single transaction via batch creation), isolating market pricing, solvency checks, and settlement accounting per asset.
- **Pruned 10-Redeemer ABI**: `stream.spend` exposes exactly 10 redeemers (`Constr 0..9`). Legacy `TopUp` and `AcceptOffer` are permanently removed from the protocol and blueprint.
- **Full `Address` Preservation & Anti-Double-Satisfaction**: Both `StreamDatum` (`beneficiary_stake: Option<StakeCredential>`) and `LiquiVestParams` (`fee_collector: Address`) encode full Cardano addresses (payment + optional stake credential). Every push payout output (`Cancel`, `Revoke`, `BuyoutStream`, `MutualEarlySettle`) must match the recipient's **exact** `Address` and carry `InlineDatum(own_ref)`, eliminating foreign stake-key injection and double-satisfaction drains across batched inputs.
- **Multi-Asset Secondary Market & Anti-Sniping**: Irrevocable streams can be listed (`ListForBuyout`) and purchased (`BuyoutStream`) against an explicit `BuyoutTerms` ask denominated in either ADA or any native token (e.g., `USDM`). `BuyoutStream` enforces a finite transaction validity upper bound `ub <= min(deadline, schedule.end_time)`, blocking post-maturity sniping with retroactive lower bounds.
- **Zero-Bypass Bilateral Early Settlement**: `MutualEarlySettle` settles an irrevocable stream in **its own vesting asset** (`settle_amount <= locked_qty`), requires `own_ref` to be the **sole script input** in the transaction, requires dual authorization from `locker` and `beneficiary`, and enforces the exact integer ceiling protocol fee split on the settled asset.
- **Unconditional Non-Custodial Control**: Six core custody and control operations (`Claim`, `Cancel`, `Revoke`, `ConfirmStream`, `TransferBeneficiary`, `SplitStream`) plus `CancelBuyout` are **never** blocked by `pause_protocol`. Specifically, `Claim`, `Cancel`, `ConfirmStream`, `CancelBuyout`, `TransferBeneficiary`, and `SplitStream` do not read the `ProtocolSettings` reference UTxO at all.

---

## 2. Roles & Authorization Model

All role authorizations use `contracts_library/authorization.is_authorized(cred, tx.extra_signatories, tx.withdrawals)`:
- `VerificationKey(vkh)` is authorized iff `vkh` is in `tx.extra_signatories`.
- `Script(sh)` (including Native Script N-of-M Multisigs and Plutus V3 scripts) is authorized iff `Script(sh)` appears as a key in `tx.withdrawals` (`withdraw-0` pattern).

| Role | Datum / Settings Field | Capabilities |
|------|------------------------|--------------|
| **Treasury / Locker** | `datum.schedule.locker: Credential` | Funds stream UTxOs (retaining its own `StakeCredential` on the script address); executes fair clawback on revocable streams (`Revoke`); permanently confirms streams (`ConfirmStream`); splits revocable streams (`SplitStream`); reclaims abandoned post-recovery remainder while pushing accrued vesting to the beneficiary (`Cancel`); co-authorizes bilateral early settlement (`MutualEarlySettle`). |
| **Beneficiary** | `datum.schedule.beneficiary: Credential` + `datum.beneficiary_stake: Option<StakeCredential>` | Claims vested assets over time (`Claim`); splits revocable or irrevocable unlisted streams (`SplitStream`); transfers irrevocable unlisted streams (`TransferBeneficiary`); lists irrevocable streams for sale (`ListForBuyout`) or delists them (`CancelBuyout`); co-authorizes bilateral early settlement (`MutualEarlySettle`); receives push payouts at `Address(beneficiary, beneficiary_stake)`. |
| **Liquidity Buyer** | `redeemer.new_beneficiary: Credential` + `redeemer.new_beneficiary_stake: Option<StakeCredential>` | Permissionlessly fulfills a listed stream's `BuyoutTerms` before `min(deadline, end_time)` (`BuyoutStream`), paying `seller_net` to the outgoing beneficiary and `fee` to `fee_collector`, and becoming the stream's new beneficiary. |
| **Protocol Admin** | Governance `Credential` of `settings_typed` (`contracts-library`) | Proposes and applies updates to the `ProtocolSettings` UTxO (authenticated by `(settings_policy, settings_token_name)`) subject to an on-chain timelock (`applyDelay >= 86_400_000` ms on Mainnet) and hard validator parameter bounds. Cannot confiscate, redirect, or freeze user funds, but can temporarily make operations that read `Settings` unusable (§3.1.1). |
| **Fee Collector** | `params.fee_collector: Address` | Receives protocol fees (`fee`) from `BuyoutStream` and `MutualEarlySettle` at its exact full `Address` (supporting Multisig script treasuries with stake delegation). |

---

## 3. State Model & Frozen CBOR ABI

Validator `stream(settings_policy: PolicyId, settings_token_name: AssetName)` is a parameterized Plutus V3 spending validator. Every constructor index and field order below is frozen across `on-chain/` and `off-chain/`.

### 3.1 `ProtocolSettings` (CIP-31 Reference Input)

Authenticated by holding `>= 1` unit of `(settings_policy, settings_token_name)` inside a `SettingsDatum { current, next, next_apply }` inline datum (`contracts_library/settings/types.SettingsDatum`), where `current` decodes to `ProtocolSettings`:

```aiken
// Constr 0 [pause_protocol, buyout_fee_bps, fee_collector, max_validity_ms]
pub type LiquiVestParams {
  pause_protocol: Bool,       // Constr 0 [] = False, Constr 1 [] = True
  buyout_fee_bps: Int,        // 0 <= buyout_fee_bps <= 500 (max 5.00%)
  fee_collector: Address,     // Constr 0 [payment_cred, Option<StakeCredential>]
  max_validity_ms: Int,       // >= 60_000 (minimum 60 seconds)
}

// Constr 0 [LiquiVestParams]
pub type ProtocolSettings {
  params: LiquiVestParams,
}
```

`protocol_settings.read(tx, settings_policy, settings_token_name)` locates the unique reference input carrying the settings token, decodes `ProtocolSettings`, and enforces:
1. `0 <= p.buyout_fee_bps && p.buyout_fee_bps <= 500`
2. `p.fee_collector` has a valid 28-byte `VerificationKey` or `Script` payment credential, and if `p.fee_collector.stake_credential == Some(sc)`, `sc` is `Inline(VerificationKey(h))` or `Inline(Script(h))` with a 28-byte hash (pointer stake credentials are rejected).
3. `p.max_validity_ms >= 60_000`

#### 3.1.1 Known limitation: malformed `Settings` proposal (VF-08 decision)

The upstream `settings_typed` validator (`contracts_library/settings/typed.ak`) only checks that the datum is `Constr(0, [_])`; the inner field is unconstrained `Data`. `protocol_settings.read` then uses `expect` to decode it. A proposal that is structurally well-formed but carries out-of-range values (for example `buyout_fee_bps > 500`, `max_validity_ms < 60_000`, or an invalid `fee_collector`) therefore passes the `Settings` validator and is applied to the live `Settings` UTxO. From that point `Revoke`, `ListForBuyout`, `BuyoutStream`, and `MutualEarlySettle` fail at validation until governance corrects the datum. `Claim` and `Cancel` are unaffected: they never read `ProtocolSettings` (invariant `I2`, non-custodial core liveness).

**Decision (VF-08): accept the risk and document it — do not change the ABI, validator hash, or deployment.** Rationale: the alternative remedies both change the frozen on-chain interface — giving `Revoke` a fallback `max_validity_ms` changes the validator ABI/hash, and shipping a custom `Settings` validator changes the deployment and the contracts-library seam. The verification rules for this freeze prohibit either without an explicit instruction, and the failure is governance-controlled rather than attacker-controlled.

Operational mitigations (required for Mainnet):
- `Settings` authority MUST be a native-script multisig credential, not a single key, and Mainnet `applyDelay >= 86_400_000` ms (24 h) timelock — enforced by the off-chain guards in `launchSettings` and `launchWalletConfigSettings`.
- Before proposing or applying any update, verify the exact `Settings` script hash recorded in `deployments/mainnet.json`, and validate the proposed `ProtocolSettings` values off-chain (`0 <= buyout_fee_bps <= 500`, `max_validity_ms >= 60_000`, valid `fee_collector` address) before submitting the proposal.
- Because the timelock gives a 24 h window, a malformed proposal can be detected and cancelled before it becomes `current`.

**Resuelto: garantía on-chain del ahorro del locker más verificación de datos independientes en el cliente (VF-29, VF-30).**

### 3.2 `BuyoutTerms` & `StreamDatum` (Inline UTxO Datum)

Every LiquiVest UTxO **must** carry an `InlineDatum` encoding `StreamDatum` (datum-hash UTxOs are unconditionally rejected):

```aiken
// From contracts_library/vesting/types:
// Constr 0 [policy, name, total]
pub type VestedAsset {
  policy: PolicyId,
  name: AssetName,
  total: Int,
}

// Constr 0 [beneficiary, locker, vesting, start_time, end_time, recovery_time]
pub type VestingDatum {
  beneficiary: Credential,
  locker: Credential,
  vesting: List<VestedAsset>, // LiquiVest requires EXACTLY 1 element: [single_asset]
  start_time: Int,            // POSIX milliseconds
  end_time: Int,              // POSIX milliseconds (start_time < end_time)
  recovery_time: Int,         // POSIX milliseconds (end_time < recovery_time)
}

// Constr 0 [ask_policy, ask_name, ask_amount, deadline]
pub type BuyoutTerms {
  ask_policy: PolicyId,       // "" for ADA
  ask_name: AssetName,        // "" for ADA
  ask_amount: Int,            // >= 5_000_000 if ADA; > 0 if native token
  deadline: Option<Int>,      // Constr 0 [Int] = Some(d) (with d <= end_time), Constr 1 [] = None
}

// Constr 0 [schedule, beneficiary_stake, revocable, buyout]
pub type StreamDatum {
  schedule: VestingDatum,
  beneficiary_stake: Option<StakeCredential>, // Constr 0 [Inline(Credential)] or Constr 1 []
  revocable: Bool,
  buyout: Option<BuyoutTerms>,
}
```

#### Single-Asset Vesting Rule (`expect_single_vesting_asset`)
A stream UTxO's `schedule.vesting` list **must** match `[VestedAsset { policy, name, total }]` with `total > 0` and valid asset identifiers:
- **Pure ADA Stream**: `policy == ""` and `name == ""`. The UTxO's `own_input.value` (and any continuing script output's `value`) contains **only** lovelace (`list.length(assets.flatten(value)) == 1`).
- **Single Native-Token Stream**: `bytearray.length(policy) == 28` and `bytearray.length(name) <= 32`. The UTxO's `value` (and any continuing script output's `value`) contains **only** lovelace (`min-ADA` companion) and `(policy, name)` (`list.length(assets.flatten(value)) <= 2`, and every entry in `assets.flatten(value)` is either `("", "")` or `(policy, name)`).
- Bundles with `0` elements (`[]`) or `>= 2` elements, `total <= 0`, or malformed `(policy, name)` pairs are rejected.

#### Full Beneficiary Address Reconstruction (`beneficiary_address`)
Given `cred = datum.schedule.beneficiary` and `stake = datum.beneficiary_stake`:
- `cred` must carry a 28-byte hash (`VerificationKey(h)` or `Script(h)`).
- If `stake == Some(sc)`, `sc` must be `Inline(VerificationKey(sh))` or `Inline(Script(sh))` with a 28-byte hash (`Pointer` stake credentials are rejected).
- `beneficiary_address(cred, stake) = Address { payment_credential: cred, stake_credential: stake }`.

### 3.3 `StreamRedeemer` — Frozen Indices `Constr 0..9`

```aiken
pub type StreamRedeemer {
  Claim                                                                                         // Constr 0 []
  Cancel                                                                                        // Constr 1 []
  Revoke                                                                                        // Constr 2 []
  ConfirmStream                                                                                 // Constr 3 []
  ListForBuyout { terms: BuyoutTerms }                                                          // Constr 4 [BuyoutTerms]
  CancelBuyout                                                                                  // Constr 5 []
  BuyoutStream { new_beneficiary: Credential, new_beneficiary_stake: Option<StakeCredential> }  // Constr 6 [Credential, Option<StakeCredential>]
  TransferBeneficiary { new_beneficiary: Credential, new_beneficiary_stake: Option<StakeCredential> } // Constr 7 [Credential, Option<StakeCredential>]
  SplitStream { split_bps: Int }                                                                // Constr 8 [Int]
  MutualEarlySettle { settle_amount: Int }                                                      // Constr 9 [Int]
}
```

> **ABI Invariant**: `TopUp` and `AcceptOffer` do **not** exist. Constructor tags `0` through `9` map 1-to-1 to the 10 variants above in exact declaration order.

---

## 4. Shared Accounting & Settlement Formulas

### 4.1 Linear Vesting Accrual (`vested_quantity`)

For a single `VestedAsset { policy, name, total }` with `start_time < end_time` and `total > 0`, evaluated at POSIX-ms timestamp `t`:

$$
\text{vested}(t) = \begin{cases}
0 & \text{if } t \le \text{start\_time} \\
\text{total} & \text{if } t \ge \text{end\_time} \\
\left\lfloor \dfrac{\text{total} \cdot (t - \text{start\_time})}{\text{end\_time} - \text{start\_time}} \right\rfloor & \text{if } \text{start\_time} < t < \text{end\_time}
\end{cases}
$$

The required unvested remainder at time `t` is $\text{unvested}(t) = \text{total} - \text{vested}(t)$.

### 4.2 Accrued Unclaimed Payout at Upper Bound (`owed_at_upper_bound`)

Shared between `Cancel` and `Revoke` to push any accrued-but-unclaimed vesting to the beneficiary when closing a stream at finite validity upper bound `ub`:

1. $\text{vested} = \text{vested\_quantity}(\text{asset.total}, \text{start\_time}, \text{end\_time}, ub)$
2. $\text{unvested} = \text{asset.total} - \text{vested}$
3. $\text{in\_utxo} = \text{quantity\_of}(\text{own\_input.value}, \text{asset.policy}, \text{asset.name})$
4. $\text{raw\_owed} = \max(0, \text{in\_utxo} - \text{unvested})$
5. $\text{owed} = \min(\text{vested}, \text{raw\_owed})$

This formula properly handles prior partial claims (where $\text{in\_utxo} < \text{asset.total}$) as well as companion `min-ADA` or surplus lovelace (capping $\text{owed}$ at $\text{vested}$ so excess ADA above `total` returns to `locker`).

### 4.3 Exact Integer Ceiling Fee Formula (`compute_fee_split`)

Used identically by `BuyoutStream` (on `(terms.ask_policy, terms.ask_name, terms.ask_amount)`) and `MutualEarlySettle` (on `(asset.policy, asset.name, settle_amount)`):

Given `amount > 0`, `is_ada = (policy == "" && name == "")`, and `0 <= buyout_fee_bps <= 500`:

1. **Integer Ceiling Raw Fee** (no floating-point arithmetic):
   $$\text{raw\_fee} = \left\lceil \frac{\text{amount} \cdot \text{buyout\_fee\_bps}}{10\,000} \right\rceil = \left\lfloor \frac{\text{amount} \cdot \text{buyout\_fee\_bps} + 9\,999}{10\,000} \right\rfloor$$

2. **Zero-Fee Regime (`buyout_fee_bps == 0`)**:
   - $\text{fee} = 0$
   - $\text{seller\_net} = \text{amount}$
   - If `is_ada`: requires $\text{seller\_net} \ge 1\,500\,000$ lovelace (`1.5 ADA`).
   - If `!is_ada` (native token): requires $\text{seller\_net} > 0$ (`>= 1` token unit).

3. **Active-Fee ADA Settlement (`is_ada == True` and `buyout_fee_bps > 0`)**:
   - $\text{fee} = \max(\text{raw\_fee}, 1\,500\,000)$ (`1.5 ADA` min-UTxO floor)
   - $\text{seller\_net} = \text{amount} - \text{fee}$
   - Requires $\text{seller\_net} \ge 1\,500\,000$ lovelace (Note: `ListForBuyout` and ADA `MutualEarlySettle` enforce `amount >= 5_000_000` lovelace, guaranteeing `seller_net >= 3_500_000 >= 1_500_000`).

4. **Active-Fee Native-Token Settlement (`is_ada == False` and `buyout_fee_bps > 0`)**:
   - $\text{fee} = \max(\text{raw\_fee}, 1)$ (`>= 1` native token unit floor; since `amount > 0` and `buyout_fee_bps > 0`, `raw_fee >= 1` holds naturally via `ceil`, and the explicit floor guarantees `fee >= 1`)
   - $\text{seller\_net} = \text{amount} - \text{fee}$
   - Requires $\text{seller\_net} > 0$ (therefore any active-fee native-token buyout or early settlement requires `amount >= 2` token units; companion `min-ADA` on both payout outputs is enforced automatically by the Cardano ledger).

5. **Conservation Identity**: In all regimes, $\text{fee} \ge 0$, $\text{seller\_net} > 0$, and $\text{fee} + \text{seller\_net} == \text{amount}$.

### 4.4 Tagged Exact-Address Payout Verification (`paid_to_address`)

For a target `exact_address: Address`, asset `(policy, name)`, and spent `own_ref: OutputReference`:

```aiken
let own_ref_data: Data = own_ref
paid_to_address(outputs, exact_address, policy, name, own_ref) =
  sum over o in outputs where (
    o.address == exact_address
    && o.datum == InlineDatum(own_ref_data)
    && o.reference_script == None
    && is_clean_asset_value(o.value, policy, name)
  )
    of assets.quantity_of(o.value, policy, name)
```

- Matching `o.address == exact_address` checks **both** `payment_credential` and `stake_credential`, preventing an attacker from redirecting staking rights of pushed payouts to a foreign stake key.
- Matching `o.datum == InlineDatum(own_ref_data)` binds every payout UTxO to the unique `OutputReference` being spent, preventing one payout output from satisfying two stream inputs in the same transaction.
- **Self-Collector Coalescing**: In fee-splitting settlements (`BuyoutStream`, `MutualEarlySettle`), let `ben_addr = beneficiary_address(datum.schedule.beneficiary, datum.beneficiary_stake)` and `col_addr = params.fee_collector`:
  - If `ben_addr == col_addr`, requires `paid_to_address(outputs, ben_addr, policy, name, own_ref) >= seller_net + fee`.
  - Otherwise (`ben_addr != col_addr`), requires `paid_to_address(outputs, ben_addr, policy, name, own_ref) >= seller_net` **and** (when `fee > 0`) `paid_to_address(outputs, col_addr, policy, name, own_ref) >= fee`.

### 4.5 Single-Input / Single-Continuation Guard (`expect_single_continuation`)

Used by `ConfirmStream`, `ListForBuyout`, `CancelBuyout`, `BuyoutStream`, and `TransferBeneficiary`:
1. Filtering `tx.inputs` by `i.output.address.payment_credential == own_input.address.payment_credential` yields **exactly one** input `[only_script_in]`, and `only_script_in.output_reference == own_ref`.
2. Filtering `tx.outputs` by `o.address.payment_credential == own_input.address.payment_credential` yields **exactly one** output `[cont]`.
3. `cont.address == own_input.address` (exact payment + stake credential preservation).
4. `cont.reference_script == None` (blocks script-bloat / min-ADA griefing).
5. `cont.datum == InlineDatum(expected_data)` where `let expected_data: Data = expected_datum`.
6. `list.length(assets.flatten(cont.value)) == list.length(assets.flatten(own_input.value))` and for every `(p, n, qty)` in `own_input.value`, `assets.quantity_of(cont.value, p, n) >= qty` (no value drain and no extra token spam).

---

## 5. Detailed Specification of the 10 Redeemers

Every spend first asserts:
- `Some(datum) = datum_opt` and `own_input.datum` is `InlineDatum(_)`.
- `[asset] = expect_single_vesting_asset(datum.schedule.vesting)` (valid single asset with `asset.total > 0` and clean `own_input.value`).
- Valid `beneficiary_address(datum.schedule.beneficiary, datum.beneficiary_stake)`.

| # | Tag | Redeemer | Authorized By | Reads `Settings`? | Blocked by `pause_protocol`? |
|---|-----|----------|---------------|-------------------|------------------------------|
| 1 | `Constr 0` | `Claim` | `beneficiary` | **No** | **Never** |
| 2 | `Constr 1` | `Cancel` | `locker` | **No** | **Never** |
| 3 | `Constr 2` | `Revoke` | `locker` | Yes (`max_validity_ms` only) | **Never** |
| 4 | `Constr 3` | `ConfirmStream` | `locker` | **No** | **Never** |
| 5 | `Constr 4` | `ListForBuyout` | `beneficiary` | Yes | **Yes** |
| 6 | `Constr 5` | `CancelBuyout` | `beneficiary` | **No** | **Never** |
| 7 | `Constr 6` | `BuyoutStream` | Permissionless buyer | Yes | **Yes** |
| 8 | `Constr 7` | `TransferBeneficiary` | `beneficiary` | **No** | **Never** |
| 9 | `Constr 8` | `SplitStream` | `locker` or `beneficiary` (if revocable); `beneficiary` only (if irrevocable) | **No** | **Never** |
| 10 | `Constr 9` | `MutualEarlySettle` | `locker` **AND** `beneficiary` | Yes | **Yes** |

### 5.1 `Claim` (`Constr 0 []`)
- **Purpose**: Beneficiary withdraws vested assets accrued up to `lb`.
- **Preconditions**:
  1. Never reads `ProtocolSettings` (succeeds even if `Settings` UTxO is absent or `pause_protocol == True`).
  2. `tx.validity_range.lower_bound.bound_type == Finite(lb)`.
  3. `datum.schedule.start_time < datum.schedule.end_time`.
  4. `datum.buyout == None || lb >= datum.schedule.end_time` (an active listing blocks partial claims so buyers cannot be front-run; once fully matured at `lb >= end_time`, the beneficiary may claim directly without delisting first).
  5. `is_authorized(datum.schedule.beneficiary, tx.extra_signatories, tx.withdrawals)`.
- **State Transition**:
  - **Full Claim (`lb >= datum.schedule.end_time`)**: `unvested == 0`; no continuing output is required and the UTxO is consumed completely.
  - **Partial Claim (`lb < datum.schedule.end_time`)**: Let `k` be the number of `tx.inputs` with `i.output.address == own_input.address && i.output.datum == own_input.datum`, and `continuations` be the `tx.outputs` with `o.address == own_input.address && o.datum == own_input.datum`. Requires `list.length(continuations) >= k`, and **every** `o` in `continuations` must satisfy:
    - `o.reference_script == None`
    - Clean single-asset bundle: `o.value` contains only ADA and (if token stream) `(asset.policy, asset.name)` — no extra tokens.
    - `assets.quantity_of(o.value, asset.policy, asset.name) >= asset.total - vested_quantity(asset.total, start_time, end_time, lb)`.

### 5.2 `Cancel` (`Constr 1 []`)
- **Purpose**: Post-recovery reclamation by `locker` after `recovery_time`, with mandatory push settlement of any unclaimed vested balance to `beneficiary`.
- **Preconditions**:
  1. Never reads `ProtocolSettings`.
  2. `is_authorized(datum.schedule.locker, tx.extra_signatories, tx.withdrawals)`.
  3. `datum.schedule.start_time < datum.schedule.end_time && datum.schedule.end_time < datum.schedule.recovery_time`.
  4. Finite validity interval `[lb, ub]` with `ub >= lb` and `interval.is_entirely_after(tx.validity_range, datum.schedule.recovery_time)` (i.e., `lb > recovery_time`, or `lb >= recovery_time` with exclusive lower bound).
- **Settlement**:
  - Compute `owed = owed_at_upper_bound(own_input.value, asset, datum.schedule, ub)` (note: since `ub > recovery_time > end_time`, `vested == asset.total` and `unvested == 0`, so `owed == min(asset.total, in_utxo)`).
  - If `owed > 0`, requires `paid_to_address(tx.outputs, ben_addr, asset.policy, asset.name, own_ref) >= owed`, where `ben_addr = beneficiary_address(datum.schedule.beneficiary, datum.beneficiary_stake)`.
  - No continuing script output is required; companion `min-ADA` or surplus above `owed` is freely reclaimed by `locker`.

### 5.3 `Revoke` (`Constr 2 []`)
- **Purpose**: Fair clawback by `locker` on a revocable stream, pushing all vesting accrued up to `ub` to `beneficiary` and returning the unvested remainder to `locker`.
- **Preconditions**:
  1. `datum.revocable == True`.
  2. Reads `params = protocol_settings.read(...)` **solely** for `params.max_validity_ms` (`pause_protocol` is **ignored**).
  3. `is_authorized(datum.schedule.locker, tx.extra_signatories, tx.withdrawals)`.
  4. `datum.schedule.start_time < datum.schedule.end_time`.
  5. Finite validity interval `[lb, ub]` with `ub >= lb` and `ub - lb <= params.max_validity_ms` (bounds clock-skew underpayment to at most `max_validity_ms` of vesting).
- **Settlement**:
  - Compute `owed = owed_at_upper_bound(own_input.value, asset, datum.schedule, ub)`.
  - If `owed > 0`, requires `paid_to_address(tx.outputs, ben_addr, asset.policy, asset.name, own_ref) >= owed` at exact `ben_addr` with `InlineDatum(own_ref)`.
  - Stream UTxO is closed (no continuing output required).

### 5.4 `ConfirmStream` (`Constr 3 []`)
- **Purpose**: Locker permanently transitions a revocable stream to irrevocable (`revocable: True -> False`), unlocking secondary-market eligibility.
- **Preconditions**:
  1. Never reads `ProtocolSettings`.
  2. `datum.revocable == True`.
  3. `datum.schedule.start_time < datum.schedule.end_time && datum.schedule.end_time < datum.schedule.recovery_time`.
  4. `is_authorized(datum.schedule.locker, tx.extra_signatories, tx.withdrawals)`.
- **State Transition**:
  - `expect_single_continuation(tx, own_ref, own_input, StreamDatum { ..datum, revocable: False, buyout: None })`.

### 5.5 `ListForBuyout { terms }` (`Constr 4 [BuyoutTerms]`)
- **Purpose**: Beneficiary lists an irrevocable stream on the on-chain factoring orderbook with explicit multi-asset `BuyoutTerms`.
- **Preconditions**:
  1. Reads `params = protocol_settings.read(...)` and requires `!params.pause_protocol`.
  2. `!datum.revocable`.
  3. `datum.schedule.start_time < datum.schedule.end_time && datum.schedule.end_time < datum.schedule.recovery_time`.
  4. `is_authorized(datum.schedule.beneficiary, tx.extra_signatories, tx.withdrawals)`.
  5. **Ask Asset & Minimum Floor Validation**:
     - If `terms.ask_policy == ""` and `terms.ask_name == ""` (ADA ask): requires `terms.ask_amount >= 5_000_000` (`5 ADA`).
     - Else (native-token ask): requires `bytearray.length(terms.ask_policy) == 28`, `bytearray.length(terms.ask_name) <= 32`, and:
       - `terms.ask_amount >= 2` when `params.buyout_fee_bps > 0` (so `seller_net = ask_amount - fee > 0` is satisfiable), or `terms.ask_amount >= 1` when `params.buyout_fee_bps == 0`.
  6. **Finite Upper-Bound & Deadline Cap (Anti-Zombie Listing)**:
     - Requires `tx.validity_range.upper_bound.bound_type == Finite(ub)` with `ub <= datum.schedule.end_time` (and if `Finite(lb)` is present, `lb <= ub`).
     - If `terms.deadline == Some(d)`, requires `d > 0 && d <= datum.schedule.end_time && ub <= d` (and if `Finite(lb)` is present, `lb < d`).
  7. **On-Chain Unvested Solvency & Maturity Guard**:
     - Let `eval_time = lb` if `tx.validity_range.lower_bound.bound_type == Finite(lb)` (requiring `lb < datum.schedule.end_time`), else `datum.schedule.start_time`.
     - Requires `assets.quantity_of(own_input.value, asset.policy, asset.name) >= asset.total - vested_quantity(asset.total, start_time, end_time, eval_time)`.
  8. **Same-Asset Fair-Price Ceiling**:
     - If `(terms.ask_policy, terms.ask_name) == (asset.policy, asset.name)`, requires `terms.ask_amount <= assets.quantity_of(own_input.value, asset.policy, asset.name)` (prevents overpriced / insolvent same-asset asks exceeding the actual locked stream balance).
- **State Transition**:
  - `expect_single_continuation(tx, own_ref, own_input, StreamDatum { ..datum, buyout: Some(terms) })`.

### 5.6 `CancelBuyout` (`Constr 5 []`)
- **Purpose**: Beneficiary removes an active buyout listing, restoring partial `Claim`, `SplitStream`, and `TransferBeneficiary` capabilities.
- **Preconditions**:
  1. Never reads `ProtocolSettings` (always works during an emergency pause).
  2. `datum.buyout != None`.
  3. `is_authorized(datum.schedule.beneficiary, tx.extra_signatories, tx.withdrawals)`.
- **State Transition**:
  - `expect_single_continuation(tx, own_ref, own_input, StreamDatum { ..datum, buyout: None })`.

### 5.7 `BuyoutStream { new_beneficiary, new_beneficiary_stake }` (`Constr 6 [Credential, Option<StakeCredential>]`)
- **Purpose**: Atomic secondary-market purchase of a listed irrevocable stream in ADA or native tokens.
- **Preconditions**:
  1. Reads `params = protocol_settings.read(...)` and requires `!params.pause_protocol`.
  2. `!datum.revocable` and `Some(terms) = datum.buyout`.
  3. `datum.schedule.start_time < datum.schedule.end_time && datum.schedule.end_time < datum.schedule.recovery_time`.
  4. **Valid New Beneficiary & Non-Self-Trade**:
     - `beneficiary_address(new_beneficiary, new_beneficiary_stake)` is well-formed (28-byte credential hashes, no pointer stake).
     - `(new_beneficiary, new_beneficiary_stake) != (datum.schedule.beneficiary, datum.beneficiary_stake)` (specifically `new_beneficiary != datum.schedule.beneficiary`).
  5. **Anti-Sniping Finite Upper-Bound Rule**:
     - Requires `tx.validity_range.upper_bound.bound_type == Finite(ub)` (and if `Finite(lb)` is set, `lb <= ub`).
     - Let `effective_cap = min(d, datum.schedule.end_time)` when `terms.deadline == Some(d)`, or `datum.schedule.end_time` when `terms.deadline == None`.
     - If `terms.deadline == Some(d)`, also requires `d <= datum.schedule.end_time`.
     - Requires **`ub <= effective_cap`** (and strictly before maturity when `terms.deadline == None`: `ub <= datum.schedule.end_time`, combined with solvency at `eval_time < end_time` or `ub <= min(deadline, end_time)`). Specifically:
       - `ub <= datum.schedule.end_time`, and if `terms.deadline == Some(d)`, `ub <= d` (i.e. `ub <= min(d, datum.schedule.end_time)`).
       - Because Cardano consensus only includes a transaction at slot time `now <= ub`, no buyer can ever execute a buyout after `deadline` or after `schedule.end_time` by setting a retroactive `lb`.
  6. **Solvency & Same-Asset Fair-Price Check**:
     - Re-verifies ask floor (`>= 5_000_000` if ADA; `> 0` if token), unvested solvency of `own_input.value` at `eval_time` (`Finite(lb)` with `lb < end_time`, or `start_time`), and `terms.ask_amount <= locked_qty` whenever `(terms.ask_policy, terms.ask_name) == (asset.policy, asset.name)`.
- **Fee Split & State Transition**:
  - Compute `(fee, seller_net) = compute_fee_split(terms.ask_amount, is_ada, params.buyout_fee_bps)` where `is_ada = (terms.ask_policy == "" && terms.ask_name == "")`.
  - Verify tagged payouts in `(terms.ask_policy, terms.ask_name)` with `InlineDatum(own_ref)`:
    - `ben_addr = beneficiary_address(datum.schedule.beneficiary, datum.beneficiary_stake)` receives `>= seller_net` (or `>= seller_net + fee` if `ben_addr == params.fee_collector`).
    - `params.fee_collector` receives `>= fee` when `fee > 0` and `ben_addr != params.fee_collector`.
  - `expect_single_continuation` to `own_input.address` (preserving the **locker's** script address and staking delegation) with exact input value and updated datum:
    ```aiken
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: new_beneficiary },
      beneficiary_stake: new_beneficiary_stake,
      revocable: False,
      buyout: None,
    }
    ```

### 5.8 `TransferBeneficiary { new_beneficiary, new_beneficiary_stake }` (`Constr 7 [Credential, Option<StakeCredential>]`)
- **Purpose**: Free non-commercial assignment of an irrevocable, unlisted stream to a new beneficiary credential and optional stake credential (e.g., rotating a hot wallet to a cold hardware wallet or multisig).
- **Preconditions**:
  1. Never reads `ProtocolSettings`.
  2. `!datum.revocable` and `datum.buyout == None`.
  3. `datum.schedule.start_time < datum.schedule.end_time && datum.schedule.end_time < datum.schedule.recovery_time`.
  4. `beneficiary_address(new_beneficiary, new_beneficiary_stake)` is well-formed.
  5. `(new_beneficiary, new_beneficiary_stake) != (datum.schedule.beneficiary, datum.beneficiary_stake)`.
  6. `is_authorized(datum.schedule.beneficiary, tx.extra_signatories, tx.withdrawals)`.
- **State Transition**:
  - `expect_single_continuation` with identical `own_input.address` and value, updating `schedule.beneficiary = new_beneficiary` and `beneficiary_stake = new_beneficiary_stake`.

### 5.9 `SplitStream { split_bps }` (`Constr 8 [Int]`)
- **Purpose**: Partition a single unlisted stream UTxO into two independent child stream UTxOs `[out_a, out_b]` according to `split_bps` (`10.00%` to `90.00%`).
- **Preconditions**:
  1. Never reads `ProtocolSettings`.
  2. `1_000 <= split_bps && split_bps <= 9_000`.
  3. `datum.buyout == None`.
  4. `datum.schedule.start_time < datum.schedule.end_time && datum.schedule.end_time < datum.schedule.recovery_time`.
  5. **Authorization**:
     - If `datum.revocable == True`: authorized by `datum.schedule.locker` **OR** `datum.schedule.beneficiary`.
     - If `datum.revocable == False`: authorized **only** by `datum.schedule.beneficiary`.
  6. **Unique Script Input & Exact Two Script Outputs**:
     - Filtering `tx.inputs` by `own_input.address.payment_credential` yields `[only_script_in]` with `only_script_in.output_reference == own_ref`.
     - Filtering `tx.outputs` by `own_input.address.payment_credential` yields `[out_a, out_b]`.
- **Deterministic Partition & Value Rules**:
  - `out_a.address == own_input.address && out_b.address == own_input.address`.
  - `out_a.reference_script == None && out_b.reference_script == None`.
  - Schedule totals:
    - `total_a = asset.total * split_bps / 10_000`
    - `total_b = asset.total - total_a`
    - Requires `total_a > 0 && total_b > 0` (`total_a + total_b == asset.total`).
  - Child datums (`InlineDatum`):
    - `out_a` carries `StreamDatum { schedule: VestingDatum { ..datum.schedule, vesting: [VestedAsset { ..asset, total: total_a }] }, beneficiary_stake: datum.beneficiary_stake, revocable: datum.revocable, buyout: None }`.
    - `out_b` carries `StreamDatum { schedule: VestingDatum { ..datum.schedule, vesting: [VestedAsset { ..asset, total: total_b }] }, beneficiary_stake: datum.beneficiary_stake, revocable: datum.revocable, buyout: None }`.
  - Locked value conservation & anti-spam:
    - `in_qty = assets.quantity_of(own_input.value, asset.policy, asset.name)`.
    - `min_a = in_qty * split_bps / 10_000` and `min_b = in_qty - min_a`.
    - `assets.quantity_of(out_a.value, asset.policy, asset.name) >= min_a` and `assets.quantity_of(out_b.value, asset.policy, asset.name) >= min_b`.
    - Both `out_a` and `out_b` have `assets.lovelace_of(out.value) >= 1_500_000` (`min_fee_utxo_lovelace`).
    - For a pure-ADA stream, `out_a.value` and `out_b.value` contain **only** ADA (`flatten` length `== 1`). For a native-token stream, `out_a.value` and `out_b.value` contain **only** ADA and `(asset.policy, asset.name)` (`flatten` length `== 2`, since `min_a >= 1` and `min_b >= 1`, or no unlisted tokens). In general, neither child may carry any asset not present in `own_input.value` (`list.length(assets.flatten(out_x.value)) == list.length(assets.flatten(own_input.value))`).

### 5.10 `MutualEarlySettle { settle_amount }` (`Constr 9 [Int]`)
- **Purpose**: True Dynamic Discounting — dual-signed bilateral early termination of an irrevocable stream directly out of its locked capital, paying `seller_net` to `beneficiary`, `fee` to `fee_collector` **in the stream's own vesting asset**, and releasing the discounted savings back to `locker`.
- **Preconditions**:
  1. Reads `params = protocol_settings.read(...)` and requires `!params.pause_protocol`.
  2. `!datum.revocable`.
  3. `datum.schedule.locker != datum.schedule.beneficiary` (prevents wash-settlement fee evasion or self-dealing).
  4. `datum.schedule.start_time < datum.schedule.end_time && datum.schedule.end_time < datum.schedule.recovery_time`.
  5. **Unique Script Input Guard (Anti-Batching / Anti-Cross-Input Drain)**:
     - Filtering `tx.inputs` by `i.output.address.payment_credential == own_input.address.payment_credential` yields **exact single input** `[only_script_in]` with `only_script_in.output_reference == own_ref`.
  6. **Dual Authorization**:
     - `is_authorized(datum.schedule.locker, tx.extra_signatories, tx.withdrawals)` **AND**
     - `is_authorized(datum.schedule.beneficiary, tx.extra_signatories, tx.withdrawals)`.
  7. **Same-Asset Settlement Floor, Solvency & Fair-Value Ceiling**:
     - Settlement is denominated strictly in `(asset.policy, asset.name)`:
       - If `is_ada` (`asset.policy == ""` and `asset.name == ""`): requires `settle_amount >= 5_000_000`.
       - If `!is_ada` (native token): requires `settle_amount >= 2` when `params.buyout_fee_bps > 0`, or `settle_amount >= 1` when `params.buyout_fee_bps == 0`.
     - Let `eval_time = lb` if `tx.validity_range.lower_bound.bound_type == Finite(lb)` (requiring `lb < datum.schedule.end_time`), else `datum.schedule.start_time`.
     - Let `locked_qty = assets.quantity_of(own_input.value, asset.policy, asset.name)`.
     - Requires `locked_qty >= asset.total - vested_quantity(asset.total, start_time, end_time, eval_time)` (unvested solvency).
     - Requires **`settle_amount <= locked_qty`** (cannot settle for more than the stream's locked quantity of `(asset.policy, asset.name)`).
     - Also requires finite upper bound `Finite(ub)` with `ub <= datum.schedule.end_time` (or `lb < end_time` maturity guard; enforcing `Finite(ub)` with `ub <= datum.schedule.end_time` guarantees early settlement cannot execute after full maturity).
- **Fee Split & Closure**:
  - Compute `(fee, seller_net) = compute_fee_split(settle_amount, is_ada, params.buyout_fee_bps)`.
  - Verify tagged payouts in **`(asset.policy, asset.name)`** with `InlineDatum(own_ref)`:
    - `ben_addr = beneficiary_address(datum.schedule.beneficiary, datum.beneficiary_stake)` receives `>= seller_net` (or `>= seller_net + fee` if `ben_addr == params.fee_collector`).
    - `params.fee_collector` receives `>= fee` when `fee > 0` and `ben_addr != params.fee_collector`.
  - **Locker Savings Guarantee (VF-26):** let `savings = locked_qty - settle_amount`. If `savings > 0`, the locker MUST receive at least `savings` units of `(asset.policy, asset.name)` in outputs that simultaneously: (1) have a `payment_credential` equal to `datum.schedule.locker`; (2) carry `InlineDatum(own_ref)` — the stream `OutputReference`, the same tag used for the beneficiary and fee payouts; and (3) have `reference_script == None`. If `params.fee_collector.payment_credential == datum.schedule.locker`, `fee` is subtracted from the amount received by the locker before comparing it with `savings`. If `savings == 0`, no locker output is required.
  - The stream UTxO is consumed and closed (no continuing output required).
  - **Limits (documented, not resolved on-chain):** the validator fixes only the locker's *payment credential* — the datum does not store its stake key — so the exact full-address check stays client-side in `verifySettlementTx`; and a Plutus-script locker must be able to spend an output carrying `InlineDatum(own_ref)` (key or native-script lockers, such as `SmartWalletTreasury`, are unaffected).

---

## 6. Formal Protocol Invariants (`I1`–`I10`)

- **`I1` (Single-Asset Clean Bundle Invariant)**: Every valid stream input and continuing script output governs exactly one `VestedAsset` (`schedule.vesting == [asset]`, `asset.total > 0`), carries `InlineDatum(StreamDatum)`, `reference_script == None`, and holds zero extraneous token policies/names beyond ADA and `(asset.policy, asset.name)`.
- **`I2` (Non-Custodial Core Liveness Invariant)**: `Claim`, `Cancel`, `ConfirmStream`, `CancelBuyout`, `TransferBeneficiary`, and `SplitStream` never inspect `ProtocolSettings`; `Revoke` inspects `ProtocolSettings` solely for `max_validity_ms` and ignores `pause_protocol`. No admin action or `pause_protocol == True` state can ever freeze user withdrawals, clawbacks, confirmations, delistings, transfers, or splits.
- **`I3` (Monotonic Vesting & Unvested Remainder Conservation)**: Before `end_time`, `Claim` evaluates accrued vesting strictly at `Finite(lb)` (which ledger consensus guarantees `<= slot_time`) and preserves `>= asset.total - vested(lb)` in `>= k` distinct identical continuations (where `k` is the count of identical spent instances), preventing premature withdrawal and UTxO-merge remainder collapse.
- **`I4` (Upper-Bound Push Accrual Protection)**: `Revoke` (with `ub - lb <= max_validity_ms`) and `Cancel` (with `[lb, ub]` strictly after `recovery_time`) evaluate accrued vesting at `Finite(ub)` (which consensus guarantees `>= slot_time`) and push `owed_at_upper_bound` to `beneficiary_address` tagged with `InlineDatum(own_ref)`, ensuring the locker can never underpay vested funds.
- **`I5` (Irrevocability Monotonicity)**: Once a stream has `revocable == False` (either at creation or after `ConfirmStream`), no redeemer can ever transition `revocable` back to `True`, and `Revoke` is permanently disabled. Furthermore, all secondary-market and assignment operations (`ListForBuyout`, `BuyoutStream`, `TransferBeneficiary`, `MutualEarlySettle`) strictly require `revocable == False`.
- **`I6` (Exact Full-Address & Staking Preservation)**: Continuing stream UTxOs preserve `own_input.address` verbatim (keeping the locker's `StakeCredential`), while all push payouts to `beneficiary` and `fee_collector` enforce exact `Address` equality (`payment_credential` + `stake_credential`), preventing stake-credential hijacking or stripping.
- **`I7` (Anti-Double-Satisfaction Isolation)**: Every push payout output in `Cancel`, `Revoke`, `BuyoutStream`, and `MutualEarlySettle` must carry `InlineDatum(own_ref)`. Every state-mutating continuation (`ConfirmStream`, `ListForBuyout`, `CancelBuyout`, `BuyoutStream`, `TransferBeneficiary`), `SplitStream`, and `MutualEarlySettle` enforces `own_ref` as the **unique** script input in `tx.inputs`.
- **`I8` (Listing Exclusivity & Anti-Sniping Maturity Bound)**: While `buyout == Some(terms)`, partial `Claim` (`lb < end_time`), `TransferBeneficiary`, and `SplitStream` are forbidden so a seller cannot drain or mutate a listed stream under a buyer. Conversely, `BuyoutStream` requires `Finite(ub)` with `ub <= min(terms.deadline, schedule.end_time)`, making post-deadline or post-maturity sniping cryptographically impossible.
- **`I9` (Same-Asset Bilateral Settlement & Ceiling Fee Integrity)**: `MutualEarlySettle` settles strictly in the stream's own `(asset.policy, asset.name)` with `settle_amount <= locked_qty`, preventing low-lovelace ADA bypasses on high-value token streams. Both `BuyoutStream` and `MutualEarlySettle` enforce `compute_fee_split` using integer ceiling division `(amount * buyout_fee_bps + 9_999) / 10_000` with `1_500_000` lovelace floor for ADA and `1` token unit floor for native tokens whenever `buyout_fee_bps > 0`, bounded on-chain by `0 <= buyout_fee_bps <= 500`.
- **`I10` (Deterministic Partition Conservation)**: `SplitStream` (`1_000 <= split_bps <= 9_000`) partitions `asset.total` into `total_a = total * split_bps / 10_000` and `total_b = total - total_a` (`total_a > 0`, `total_b > 0`, `total_a + total_b == total`) and proportionally divides `own_input.value` across `[out_a, out_b]` with `>= 1_500_000` lovelace per output and zero extra tokens.

---

## 7. Threat Model & Mitigations

| Threat ID | Attack Vector | Mitigation in LiquiVest |
|-----------|---------------|-------------------------|
| **T1 — Double-Satisfaction Payout Reuse** | Attacker batches two `Revoke`, `Cancel`, `BuyoutStream`, or `MutualEarlySettle` inputs and uses one beneficiary or fee output to satisfy both validators. | Every payout output must carry `InlineDatum(own_ref)` (`OutputReference` is unique per UTxO), and `BuyoutStream` / `MutualEarlySettle` also require a single script input in `tx.inputs`. |
| **T2 — Foreign Stake-Key Injection** | Locker revokes or buyer buys out a stream, paying the beneficiary's `payment_credential` at an address carrying the attacker's `StakeCredential` to capture staking rewards or break wallet indexing. | `StreamDatum` stores `beneficiary_stake: Option<StakeCredential>`, `LiquiVestParams` stores `fee_collector: Address`, and `paid_to_address` checks full `o.address == exact_address`. |
| **T3 — Post-Maturity / Post-Deadline Buyout Sniping** | A stream reaches `end_time` (100% vested) while still listed at an old discounted ask. A bot builds a `BuyoutStream` tx with retroactive `lb < end_time` and `ub = +inf` (or `ub > end_time`) to buy 100% vested funds at a discount. | `BuyoutStream` enforces `Finite(ub)` with `ub <= min(deadline, schedule.end_time)`. The Cardano node rejects any tx whose `ub` is earlier than the current slot. |
| **T4 — Token-Stream ADA Settlement Fee Bypass** | On a `100,000 USDM` stream, locker and beneficiary invoke `MutualEarlySettle` with `5 ADA` (`settle_lovelace`), paying `1.5 ADA` fee while settling the `100,000 USDM` off-the-books with `0 USDM` protocol fee. | `MutualEarlySettle { settle_amount }` settles strictly in the stream's own `(asset.policy, asset.name)`, enforcing `compute_fee_split` in `USDM` and `settle_amount <= locked_qty`. |
| **T5 — Co-Signing Counterparty Drain in `MutualEarlySettle`** | Malicious counterparty sends a partially signed `MutualEarlySettle` CBOR that includes an extra UTxO, collateral input, stake deregistration certificate, or governance vote belonging to the co-signer. | On-chain: `MutualEarlySettle` enforces a single script input (`own_ref`). Off-chain & Server (`LV-11` / `LV-15`): `verifySettlementTx` inspects resolved inputs, collateral, certificates, withdrawals, mints, and outputs before co-signing. |
| **T6 — UTxO Dust / Reference-Script Griefing** | Attacker attaches a huge `reference_script` or dozens of spam tokens to a continuing stream output during `Claim`, `BuyoutStream`, or `SplitStream`, inflating `min-ADA` and breaking future spends. | Every continuation check enforces `o.reference_script == None` and strict asset-count / asset-key equality against the single-asset bundle. |
| **T7 — Clock-Skew Underpayment on `Revoke`** | Locker submits `Revoke` with `[lb, ub]` spanning several weeks? No — if `Revoke` used `lb`, locker could set `lb` days in the past to pay `0` vesting. | `Revoke` computes vesting at `Finite(ub)` (so widening `ub` into the future *increases* payout to the beneficiary) and still bounds `ub - lb <= max_validity_ms`. |
| **T8 — Admin Key Compromise / Malicious Settings** | Compromised admin attempts to freeze user claims via `pause_protocol = True`, hike `buyout_fee_bps` to `100%`, or brick `Revoke` with `max_validity_ms = 0`. | Core redeemers ignore `pause_protocol` (and 6 don't read `Settings` at all). `protocol_settings.read` makes the operations that depend on `Settings` fail when values are out of range (`0 <= buyout_fee_bps <= 500`, `max_validity_ms >= 60_000`); it does not prevent such a proposal from being applied (see §3.1.1). Mainnet `Settings` enforces Multisig + `>= 24h` `applyDelay`. |
| **T9 — Same-Instance Batch Claim Merge Attack** | Two identical stream UTxOs (`address` and `datum` equal) are claimed together and merged into 1 continuation holding only `1x` the unvested remainder instead of `2x`. | Partial `Claim` counts `k` matching inputs and requires `>= k` distinct matching continuations, each independently holding the full unvested remainder. |
| **T10 — Unlocked Locker Discount Savings** | A settlement builder omits the locker's discounted remainder (or pays it to another credential, with a different tag, or with a reference script) and keeps the savings as implicit transaction change. | `MutualEarlySettle` requires tagged, reference-script-free outputs to `datum.schedule.locker` covering `savings = locked_qty - settle_amount` (net of `fee` when the locker is also the fee collector); `verifySettlementTx` checks the exact full address before co-signing. |

**Resuelto: garantía on-chain del ahorro del locker más verificación de datos independientes en el cliente (VF-29, VF-30).**

---

## 8. Traceable Completeness Conditions (`C1`–`C31`)

Every condition below represents a valid transaction or configuration that **must** succeed in unit and integration tests (`LV-06` / `LV-12`):

- **`C1` (`ProtocolSettings` VerificationKey Collector)**: `protocol_settings.read` accepts a valid `Settings` reference input with `pause_protocol = False`, `buyout_fee_bps = 30`, `max_validity_ms = 600_000`, and `fee_collector` using a `VerificationKey` payment credential (with or without inline stake key).
- **`C2` (`ProtocolSettings` Multisig Script Collector)**: `protocol_settings.read` accepts `fee_collector` using a `Script(multisig_hash)` payment credential and `Some(Inline(Script(stake_hash)))` stake credential, as well as boundary values `buyout_fee_bps = 0`, `buyout_fee_bps = 500`, and `max_validity_ms = 60_000`.
- **`C3` (Pure-ADA Partial `Claim`)**: Beneficiary claims accrued ADA at `start_time < lb < end_time` on an unlisted stream without any `Settings` reference input; single clean continuing output preserves exact `own_input.address`, inline datum, and `>= total - vested(lb)` lovelace.
- **`C4` (Native-Token Partial `Claim`)**: Beneficiary claims accrued native tokens (e.g., `USDM`) at `start_time < lb < end_time`; continuing output preserves companion `min-ADA`, exact `own_input.address`, inline datum, and `>= total - vested(lb)` tokens.
- **`C5` (Full `Claim` at/after Maturity, Including Listed Stream)**: At `lb >= end_time`, beneficiary claims 100% of an ADA or native-token stream with zero continuing outputs — succeeding even when `buyout == Some(terms)` and even when `pause_protocol == True` or `Settings` is omitted.
- **`C6` (Same-Instance Batched Partial `Claim`)**: Spending `k = 2` stream UTxOs sharing identical `address` and `datum` in one transaction succeeds when `>= 2` clean continuing outputs each hold `>= total - vested(lb)`.
- **`C7` (Multisig Beneficiary `Claim` via `withdraw-0`)**: A stream whose `beneficiary` is `Script(native_multisig_hash)` succeeds on `Claim` when `Script(native_multisig_hash)` is present in `tx.withdrawals`.
- **`C8` (`Cancel` Post-Recovery with Push Settlement)**: Strictly after `recovery_time` (`lb > recovery_time`), `locker` closes an unclaimed or partially claimed stream by pushing `owed_at_upper_bound` to exact `beneficiary_address` with `InlineDatum(own_ref)` and reclaiming surplus/companion ADA.
- **`C9` (`Cancel` Post-Recovery When Zero Owed)**: Strictly after `recovery_time`, if the beneficiary already claimed 100% of `asset.total` (leaving only surplus/companion `min-ADA` in the UTxO), `locker` closes the UTxO without needing a beneficiary payout output.
- **`C10` (`Revoke` Pre-Start Zero Accrued)**: On a `revocable == True` stream with `ub <= start_time` and `ub - lb <= max_validity_ms`, `locker` revokes 100% of funds without a beneficiary payout output.
- **`C11` (`Revoke` Mid-Stream Fair Clawback — ADA & Token)**: On a `revocable == True` stream with `start_time < ub < end_time` and `ub - lb <= max_validity_ms`, `locker` pushes `owed_at_upper_bound(ub)` to exact `beneficiary_address` with `InlineDatum(own_ref)` and recovers the unvested balance.
- **`C12` (`Revoke` While Protocol Paused)**: `Revoke` succeeds when the referenced `ProtocolSettings` has `pause_protocol == True`, proving clawback is non-custodial.
- **`C13` (`ConfirmStream` Transition)**: `locker` transitions `revocable: True -> False` (with `buyout: None`) on an ADA or token stream without reading `Settings`, preserving `own_input.address`, `beneficiary_stake`, and exact locked assets.
- **`C14` (`ListForBuyout` Same-Asset ADA Ask)**: Beneficiary lists an irrevocable `100 ADA` stream for an ADA ask (`5_000_000 <= ask_amount <= locked_lovelace`) with `deadline = Some(d)` (`d <= end_time`) when `!pause_protocol`.
- **`C15` (`ListForBuyout` Cross-Asset Native-Token Ask)**: Beneficiary lists an irrevocable ADA stream for a `USDM` ask (or a `USDM` stream for an ADA / `USDM` ask) with valid `deadline = None` or `Some(d <= end_time)` when `!pause_protocol`.
- **`C16` (`CancelBuyout` During Active or Paused Protocol)**: Beneficiary resets `buyout: Some(_) -> None` without reading `Settings` (succeeding even while `pause_protocol == True`).
- **`C17` (`BuyoutStream` in ADA with `1.5 ADA` Min-Fee Floor)**: Buyer purchases an ADA-listed stream (`ask_amount = 10_000_000`, `buyout_fee_bps = 30` -> `raw_fee = 30_000` -> `fee = 1_500_000`, `seller_net = 8_500_000`) with `Finite(ub) <= min(deadline, end_time)`, paying exact `ben_addr` and `fee_collector` with `InlineDatum(own_ref)` and rotating `(new_beneficiary, new_beneficiary_stake)`.
- **`C18` (`BuyoutStream` in ADA Above Floor with Ceiling Rounding)**: Buyer purchases a large ADA-listed stream where `raw_fee > 1_500_000` and `(ask_amount * buyout_fee_bps) % 10_000 != 0` (e.g., `ask_amount = 1_000_000_001`, `buyout_fee_bps = 30` -> `fee = 3_000_001`), verifying exact ceiling rounding.
- **`C19` (`BuyoutStream` in Native Token `USDM` with Ceiling Fee)**: Buyer purchases a token-priced stream (e.g., `ask_amount = 1_001` units at `30 bps` -> `fee = 4` units, `seller_net = 997` units; or `ask_amount = 10` units at `30 bps` -> `fee = 1` unit, `seller_net = 9` units), paying `seller_net` tokens to `ben_addr` and `fee` tokens to `fee_collector` (each with `InlineDatum(own_ref)` and ledger `min-ADA`).
- **`C20` (`BuyoutStream` with `buyout_fee_bps == 0`)**: When governance sets `buyout_fee_bps = 0`, `BuyoutStream` succeeds with `fee = 0` and `seller_net = ask_amount` (no `fee_collector` output required).
- **`C21` (`TransferBeneficiary` with Stake Rotation)**: Beneficiary transfers an irrevocable unlisted stream to `(new_beneficiary, new_beneficiary_stake)` without reading `Settings` (succeeding even when `pause_protocol == True`), preserving `own_input.address` and all locked assets.
- **`C22` (`SplitStream` on Irrevocable Pure-ADA Stream)**: Beneficiary splits an irrevocable unlisted `100 ADA` stream at `split_bps = 2_500` (`25% / 75%`) into two clean continuations (`25 ADA` and `75 ADA`) preserving `own_input.address`, `beneficiary_stake`, and `revocable = False`.
- **`C23` (`SplitStream` on Native-Token Stream)**: Beneficiary splits an irrevocable `1,000 USDM` (`+ 4 ADA` companion) stream at `split_bps = 3_333` into `out_a` (`total_a = 333 USDM`, `>= 1.5 ADA`) and `out_b` (`total_b = 667 USDM`, `>= 1.5 ADA`) with exact token conservation `333 + 667 == 1,000`.
- **`C24` (`SplitStream` by Locker on Revocable Stream)**: `locker` (without `beneficiary` signature) splits a `revocable == True` unlisted stream into milestone tranches (`1_000 <= split_bps <= 9_000`), preserving `revocable = True` on both children.
- **`C25` (`MutualEarlySettle` on Pure-ADA Stream)**: Dual-signed (`locker` + `beneficiary`) early settlement on an irrevocable `100 ADA` stream for `settle_amount = 80_000_000` lovelace (`ub <= end_time`), paying `seller_net` to `ben_addr` and `fee` to `fee_collector` (both tagged `InlineDatum(own_ref)`), closing the stream and releasing `20 ADA` savings to `locker`.
- **`C26` (`MutualEarlySettle` on Native-Token Stream in Same Asset)**: Dual-signed early settlement on an irrevocable `10,000 USDM` stream for `settle_amount = 8,500 USDM` (`30 bps` -> `fee = 26 USDM` via `ceil(25.5)`, `seller_net = 8,474 USDM`), paying both tagged outputs in `USDM` and returning `1,500 USDM` + companion ADA to `locker`.
- **`C27` (`MutualEarlySettle` with Native Multisig Locker & Key Beneficiary)**: `MutualEarlySettle` succeeds when `locker` is `Script(dao_multisig_hash)` authorized via `withdraw-0` and `beneficiary` is `VerificationKey(vkh)` authorized via `extra_signatories`.
- **`C28` (Self-Collector Coalesced Payout)**: When `beneficiary_address == params.fee_collector`, `BuyoutStream` and `MutualEarlySettle` accept a single tagged output at that exact address carrying `>= seller_net + fee`.
- **`C29` (Partial `Claim` Followed by `Revoke` or `MutualEarlySettle`)**: After a beneficiary partially claims `40%` of a stream, a subsequent `Revoke` (at `60%` vested) pushes only the incremental `20%` owed, or a subsequent `MutualEarlySettle` (after `ConfirmStream`) settles up to the remaining `60%` `locked_qty`.
- **`C30` (CIP-33 Reference Script Spend Execution)**: Spending a stream UTxO that carries `reference_script == None` by referencing an external CIP-33 UTxO publishing `stream.spend` succeeds identically across all 10 redeemers without attaching script bytes inline.

> **Test-ID note:** `C29` and `C30` above trace to pre-existing tests in `claim_revoke.test.ak`. The on-chain locker-savings suite in `market_settle.test.ak` reuses the labels `C29`–`C31`; the entries below name their exact test functions to keep the trace unambiguous.

- **`C29` (`c29_mutual_early_settle_zero_savings_needs_no_locker_output`)**: Settling for the full locked amount leaves no savings, so no locker output is required.
- **`C30` (`c30_mutual_early_settle_savings_split_across_outputs`)**: Locker savings may be split across several tagged outputs to the locker credential.
- **`C31` (`c31_mutual_early_settle_locker_is_collector_merged_output`)**: Locker is also the fee collector: one merged output holding fee + savings is accepted.

---

## 9. Traceable Adversarial Rejection Conditions (`R1`–`R44`)

Every condition below represents a malformed or malicious transaction that **must** fail on-chain validation (`LV-06` / `LV-12`):

- **`R1` (Missing or Unauthenticated `ProtocolSettings`)**: `Revoke`, `ListForBuyout`, `BuyoutStream`, or `MutualEarlySettle` fails if no reference input holds `(settings_policy, settings_token_name)`.
- **`R2` (Out-of-Bounds `ProtocolSettings`)**: `protocol_settings.read` fails if `buyout_fee_bps < 0`, `buyout_fee_bps > 500`, `max_validity_ms < 60_000`, or `fee_collector` has a non-28-byte credential hash or `Pointer` stake credential.
- **`R3` (Empty or Multi-Asset Vesting Bundle)**: Any redeemer fails if `datum.schedule.vesting` is `[]`, has `>= 2` elements, has `total <= 0`, or if `own_input.value` carries any unlisted native token alongside the stream.
- **`R4` (Non-Inline Datum or Invalid Chronology)**: Spending fails if `own_input.datum` is `DatumHash(_)` / `NoDatum`, or if `start_time >= end_time` (and `end_time >= recovery_time` where checked).
- **`R5` (`Claim` Without Authorization or Without `Finite(lb)`)**: `Claim` fails if `beneficiary` does not sign / `withdraw-0`, or if `tx.validity_range.lower_bound` is `NegativeInfinity`.
- **`R6` (`Claim` Under-Preserving Unvested Remainder)**: Partial `Claim` (`lb < end_time`) fails if the continuing output holds even `1` unit (1 lovelace or 1 token) less than `asset.total - vested(lb)`.
- **`R7` (`Claim` While Listed Before Maturity)**: `Claim` fails when `datum.buyout != None` and `lb < datum.schedule.end_time`.
- **`R8` (`Claim` Continuation Mutation or Bloat)**: Partial `Claim` fails if the continuing output alters `StakeCredential`, mutates `StreamDatum`, attaches a `reference_script`, injects an extra spam token, or merges `k = 2` identical inputs into `1` continuation.
- **`R9` (`Cancel` Before or Straddling `recovery_time`)**: `Cancel` fails if `lb < recovery_time`, if `lb == recovery_time` with an inclusive lower bound, or if `ub` is `PositiveInfinity`.
- **`R10` (`Cancel` Missing or Underpaying Accrued Beneficiary Push)**: `Cancel` fails when `owed_at_upper_bound > 0` and the beneficiary payout output is missing, short by `1` unit, lacks `InlineDatum(own_ref)`, or uses a wrong/missing `StakeCredential`.
- **`R11` (`Revoke` on Irrevocable Stream or Unauthorized)**: `Revoke` fails when `datum.revocable == False` or when `locker` is not authorized (even if `beneficiary` signs).
- **`R12` (`Revoke` Wide or Infinite Validity Window)**: `Revoke` fails if `ub` is `PositiveInfinity`, `lb` is `NegativeInfinity`, `ub < lb`, or `ub - lb > params.max_validity_ms`.
- **`R13` (`Revoke` Foreign Stake-Key Injection or Double-Satisfaction)**: `Revoke` fails when `owed > 0` and the payout output pays `datum.schedule.beneficiary` with a different `StakeCredential` than `datum.beneficiary_stake`, or carries an `InlineDatum` different from `own_ref`.
- **`R14` (`ConfirmStream` Invalid State or Unauthorized)**: `ConfirmStream` fails if `datum.revocable == False`, if `locker` does not authorize, if `buyout` is set to `Some(_)` on the continuation, or if any locked value is drained.
- **`R15` (`ListForBuyout` While Paused, Revocable, or Matured)**: `ListForBuyout` fails if `params.pause_protocol == True`, `datum.revocable == True`, or `Finite(lb)` has `lb >= datum.schedule.end_time`.
- **`R16` (`ListForBuyout` Dust Ask, Over-Ceiling Same-Asset Ask, or Post-Maturity Deadline)**: `ListForBuyout` fails if ADA `ask_amount < 5_000_000`, if token `ask_amount <= 0` (or `< 2` when `buyout_fee_bps > 0`), if same-asset `ask_amount > locked_qty`, if `own_input` is insolvent for unvested balance, or if `deadline == Some(d)` with `d <= 0` or `d > datum.schedule.end_time`.
- **`R17` (`CancelBuyout` When Unlisted or Unauthorized)**: `CancelBuyout` fails if `datum.buyout == None` or if `locker` / an attacker signs instead of `beneficiary`.
- **`R18` (`BuyoutStream` While Paused or Unlisted)**: `BuyoutStream` fails if `params.pause_protocol == True`, `datum.revocable == True`, or `datum.buyout == None`.
- **`R19` (`BuyoutStream` Post-Maturity Sniping with Retroactive `lb`)**: `BuyoutStream` fails if `tx.validity_range.upper_bound` is `PositiveInfinity` or if `Finite(ub)` has `ub > datum.schedule.end_time` — **even when `lb < datum.schedule.end_time`**.
- **`R20` (`BuyoutStream` Post-Deadline Execution)**: `BuyoutStream` fails when `terms.deadline == Some(d)` and `ub > d`.
- **`R21` (`BuyoutStream` Self-Buyout)**: `BuyoutStream` fails when `new_beneficiary == datum.schedule.beneficiary`.
- **`R22` (`BuyoutStream` Short by 1 Unit on Seller Net or Ceiling Fee)**: `BuyoutStream` fails if the tagged payout in `(terms.ask_policy, terms.ask_name)` to `ben_addr` is `seller_net - 1` or the tagged payout to `params.fee_collector` is `fee - 1` (including using floor instead of `ceil` when `(ask_amount * buyout_fee_bps) % 10_000 != 0`).
- **`R23` (`BuyoutStream` Wrong Currency, Wrong Stake Key, or Wrong Tag)**: `BuyoutStream` fails if the buyer pays ADA when `terms` asks for `USDM` (or vice versa), alters `ben_addr.stake_credential` or `fee_collector.stake_credential`, omits `InlineDatum(own_ref)`, or leaves `buyout != None` on the continuing stream.
- **`R24` (`BuyoutStream` Multi-Input Batching)**: `BuyoutStream` fails if `tx.inputs` contains more than one input sharing `own_input.address.payment_credential`.
- **`R25` (`TransferBeneficiary` Invalid State)**: `TransferBeneficiary` fails if `datum.revocable == True`, `datum.buyout != None`, `(new_beneficiary, new_beneficiary_stake) == (datum.schedule.beneficiary, datum.beneficiary_stake)`, or `beneficiary` does not authorize.
- **`R26` (`SplitStream` Out-of-Bounds Ratio or Listed Stream)**: `SplitStream` fails if `split_bps < 1_000`, `split_bps > 9_000`, `datum.buyout != None`, or `total_a == 0 || total_b == 0` (e.g., splitting a `1`-unit token stream).
- **`R27` (`SplitStream` Unauthorized Locker on Irrevocable Stream)**: `SplitStream` fails when `datum.revocable == False` and only `locker` authorizes without `beneficiary`.
- **`R28` (`SplitStream` Value Imbalance, Sub-Min-ADA Child, or Wrong Output Count)**: `SplitStream` fails if script output count `!= 2`, if either child has `< 1_500_000` lovelace, if `out_a` or `out_b` holds `1` unit less than `min_a` / `min_b`, if `beneficiary_stake` or `own_input.address` differs on either child, or if extra tokens / `reference_script` are injected.
- **`R29` (`MutualEarlySettle` Missing Either Signature or Wash-Stream)**: `MutualEarlySettle` fails if only `locker` authorizes, if only `beneficiary` authorizes, if `datum.revocable == True`, if `params.pause_protocol == True`, or if `datum.schedule.locker == datum.schedule.beneficiary`.
- **`R30` (`MutualEarlySettle` Cross-Asset ADA Fee-Bypass on Token Stream)**: `MutualEarlySettle` on a native-token stream (e.g., `USDM`) fails if payouts to `ben_addr` and `fee_collector` are denominated in ADA instead of `USDM`.
- **`R31` (`MutualEarlySettle` Over-Locked-Balance or Sub-Floor Amount)**: `MutualEarlySettle` fails if `settle_amount > locked_qty`, if `settle_amount < 5_000_000` on an ADA stream, or if `settle_amount < 2` on a token stream with `buyout_fee_bps > 0` (or `ub > end_time` / `ub == PositiveInfinity`).
- **`R32` (`MutualEarlySettle` Multi-Script-Input Drain)**: `MutualEarlySettle` fails if `tx.inputs` includes a second input from `stream.spend` alongside `own_ref`.
- **`R33` (`MutualEarlySettle` Short by 1 Unit on Ceiling Fee or Wrong Stake Key)**: `MutualEarlySettle` fails if `fee_collector` receives `fee - 1` (e.g. floor instead of `ceil`), `ben_addr` receives `seller_net - 1`, either output alters `StakeCredential`, or either output lacks `InlineDatum(own_ref)`.
- **`R34` (Continuation Value Drain or Token Spam Across All Continuing Redeemers)**: `ConfirmStream`, `ListForBuyout`, `CancelBuyout`, `BuyoutStream`, and `TransferBeneficiary` fail if `cont.value` drops `1` lovelace / `1` token from `own_input.value` or adds any unlisted token policy/name.
- **`R35` (Removed Legacy Redeemers Rejected)**: Any CBOR redeemer tag outside `Constr 0..9` (such as legacy `Constr 10` / `Constr 11` from the retired 12-redeemer ABI) fails Plutus V3 `StreamRedeemer` deserialization immediately.
- **`R36` (`SplitStream` Zero-`min_a` Foreign Token Substitution)**: When splitting a small remaining token balance where `min_a == 0` (e.g., `in_qty = 5`, `split_bps = 1_000`), injecting a foreign spam token into `out_a` fails because both children must satisfy `is_clean_single_asset_value(out_x.value, asset)`.
- **`R37` (Payout `reference_script` & Token-Spam Griefing)**: Any push payout output in `Cancel`, `Revoke`, `BuyoutStream`, or `MutualEarlySettle` carrying `reference_script != None` or any extraneous token beyond ADA and the paid `(policy, name)` is ignored by `paid_to_address`, causing validation to fail.
- **`R38` (MutualEarlySettle without any locker savings output fails)**: `MutualEarlySettle` fails when `savings > 0` but no locker-credential output is tagged with `own_ref`.
- **`R39` (MutualEarlySettle with locker savings short by one lovelace fails)**: `MutualEarlySettle` fails when the tagged locker outputs deliver `savings - 1` of the stream asset.
- **`R40` (MutualEarlySettle with savings sent to a credential that is not the locker fails)**: `MutualEarlySettle` fails when the savings are paid to a different payment credential.
- **`R41` (MutualEarlySettle with a locker output tagged for a different stream ref fails)**: `MutualEarlySettle` fails when a locker-credential output carries an `InlineDatum` different from `own_ref`.
- **`R42` (MutualEarlySettle with a reference script attached to the locker output fails)**: `MutualEarlySettle` fails when the tagged locker savings output carries `reference_script != None`.
- **`R43` (When the locker is also the fee collector, the fee output alone is not counted as savings)**: `MutualEarlySettle` fails when the fee-collector/locker receives only `fee` and the `savings` remainder is omitted.
- **`R44` (On a USDM stream, savings paid in ADA instead of USDM fail)**: `MutualEarlySettle` fails when locker savings are paid in the wrong asset for a native-token stream.

---

## 10. Property-Based Fuzzing Properties (`P1`–`P11`)

Implemented with `aiken-lang/fuzz` (`v3.0.0`) over 1,000+ generated cases per property (`aiken check --max-success 1000` in `LV-06`):

- **`P1` (Fee Split Conservation, Ceiling Exactness & Floor Bounds)**:
  For all generated `is_ada in {True, False}`, `fee_bps in [0, 500]`, and valid `amount` (`>= 5_000_000` if `is_ada`, `>= 2` if `!is_ada`):
  - `compute_fee_split(amount, is_ada, fee_bps)` returns `(fee, seller_net)` with `fee + seller_net == amount`.
  - When `fee_bps == 0`: `fee == 0 && seller_net == amount`.
  - When `fee_bps > 0 && is_ada`: `fee >= 1_500_000`, `seller_net >= 1_500_000`, and `fee * 10_000 >= amount * fee_bps`.
  - When `fee_bps > 0 && !is_ada`: `fee >= 1`, `seller_net >= 1`, `fee * 10_000 >= amount * fee_bps`, and `(fee == 1 || (fee - 1) * 10_000 < amount * fee_bps)`.
- **`P2` (Fee Monotonicity in `amount` and `fee_bps`)**:
  For all valid `amount_1 <= amount_2` and `0 <= bps_1 <= bps_2 <= 500`, `compute_fee_split(amount_1, is_ada, bps_1).1st <= compute_fee_split(amount_2, is_ada, bps_2).1st`.
- **`P3` (Linear Vesting Monotonicity & Boundary Exactness)**:
  For all `total > 0`, `start_time < end_time`, and `t_1 <= t_2`:
  - `0 <= vested_quantity(total, start_time, end_time, t_1) <= vested_quantity(total, start_time, end_time, t_2) <= total`.
  - `vested_quantity` equals `0` for all `t <= start_time` and `total` for all `t >= end_time`.
- **`P4` (Sequential Partial Claims Invariance & Non-Inflation)**:
  For any `total > 0`, `start_time < t_1 < t_2 < end_time`: claiming up to `t_1` (leaving `rem_1 = total - vested(t_1)`) and then claiming at `t_2` (leaving `rem_2 = total - vested(t_2)`) releases `(total - rem_1) + (rem_1 - rem_2) == vested(t_2)`, never exceeding a single claim at `t_2`.
- **`P5` (`owed_at_upper_bound` Accounting Identity After Arbitrary Partial Claims)**:
  For any `total > 0`, `start_time < end_time`, prior claim time `t_claim <= ub`, and `in_utxo = total - vested(t_claim) + surplus` (`surplus >= 0`):
  `owed_at_upper_bound` at `ub` equals exact incremental unpaid vesting `vested(ub) - vested(t_claim)` and never leaks `surplus` to `beneficiary`.
- **`P6` (`SplitStream` Exact Additive Total & Locked Balance Conservation)**:
  For all `total >= 10`, `in_qty >= total`, and `split_bps in [1_000, 9_000]`:
  `total_a + total_b == total`, `total_a > 0`, `total_b > 0`, `min_a + min_b == in_qty`, and for every timestamp `t`, `vested_a(t) + vested_b(t) <= vested_parent(t)` with rounding drift at most `1` base unit (`vested_parent(t) - (vested_a(t) + vested_b(t)) in {0, 1}`).
- **`P7` (`BuyoutStream` Anti-Sniping Soundness over Fuzzed Intervals)**:
  For all fuzzed `start_time < end_time`, `deadline: Option<Int>` (`Some(d <= end_time)` or `None`), and intervals `[lb, ub]`: a generated `BuyoutStream` transaction validates iff `ub` is `Finite` and `ub <= min(deadline, end_time)` (rejecting 100% of cases where `ub > end_time` or `ub > d`, regardless of `lb`).
- **`P8` (Exact Full-Address & Tagging Soundness over Fuzzed Outputs)**:
  For all generated `StreamDatum` (`VerificationKey` or `Script` credentials, `None` or `Some(Inline(_))` stake credentials) and payout-bearing redeemers (`Cancel`, `Revoke`, `BuyoutStream`, `MutualEarlySettle`), mutating either `StakeCredential` or `InlineDatum(own_ref)` on a required payout output causes 100% rejection.
- **`P9` (`MutualEarlySettle` Multi-Asset Completeness & 1-Unit Shortfall Rejection)**:
  For all generated ADA and native-token streams, `fee_bps in [0, 500]`, and valid `settle_amount <= locked_qty`, a properly balanced `MutualEarlySettle` transaction succeeds, whereas subtracting `1` unit from either `seller_net` or `fee` (or adding a second script input) fails 100% of the time.
- **`P10` (Core Non-Custodial Pause Immunity over Fuzzed Transactions)**:
  For all generated valid `Claim`, `Cancel`, `Revoke`, `ConfirmStream`, `CancelBuyout`, `TransferBeneficiary`, and `SplitStream` transactions, toggling `pause_protocol` between `False` and `True` (or omitting `Settings` on the 6 Settings-free redeemers) never changes validation from `True` to `False`.
- **`P11` (reject): Paying the locker one unit less than the unclaimed remainder always fails**:
  For all generated `MutualEarlySettle` cases, delivering `savings - 1` to the tagged locker outputs is rejected.
