# LiquiVest Protocol Specification

LiquiVest is a non-custodial Cardano protocol for programmable treasury streaming, fair clawback on revocable streams, and atomic secondary-market liquidity (invoice/stream factoring) with native staking credential preservation.

## Actors

- **Treasury / Locker (`locker`)**: Originates and funds a vesting stream. Can revoke a revocable stream (`Revoke`) or lock it permanently (`ConfirmStream`), and can recover unvested/abandoned funds after `recovery_time` (`Cancel`).
- **Beneficiary (`beneficiary`)**: Receives vested assets over time (`Claim`). Once a stream is confirmed irrevocable (`revocable == False`), the beneficiary can list it for sale (`ListForBuyout`) or cancel the listing (`CancelBuyout`).
- **Liquidity Buyer (`new_beneficiary`)**: Purchases a listed irrevocable stream (`BuyoutStream`), paying `seller_net` to the outgoing beneficiary and `fee` to the protocol `fee_collector`, becoming the new `beneficiary` of the remaining stream.
- **Protocol Admin**: Governs global protocol parameters (`ProtocolSettings`) via a CIP-31 Reference Input authenticated by a Settings NFT.

## Parameters & State

### `ProtocolSettings` (CIP-31 Reference Input)

Wrapped in `ProtocolSettings { params: LiquiVestParams }`:
- `pause_protocol: Bool` — Emergency pause flag for secondary-market operations (`ListForBuyout`, `BuyoutStream`).
- `buyout_fee_bps: Int` — Protocol fee in basis points (default `30` bps = `0.30%`, bounded on-chain to `0 <= buyout_fee_bps <= 500`).
- `fee_collector: ByteArray` — 28-byte payment key hash receiving protocol fees.
- `max_validity_ms: Int` — Maximum allowed transaction validity window (`ub - lb <= max_validity_ms`) for `Revoke`.

### `StreamDatum`

- `schedule: VestingDatum` — `{ beneficiary, locker, vesting: List<VestedAsset>, start_time, end_time, recovery_time }`.
- `revocable: Bool` — `True` while subject to `Revoke` (fair clawback); `False` once confirmed irrevocable.
- `buyout_ask: Option<Int>` — Optional asking price in lovelace when listed for factoring.
- `buyout_deadline: Option<Int>` — Optional POSIX-ms expiry of the offer; `BuyoutStream` requires a finite validity upper bound `<= deadline`.

## Redeemers (`stream.spend`)

1. **`Claim`**: Beneficiary claims vested assets using `tx.validity_range.lower_bound`. Requires `buyout_ask == None`, unless `now >= end_time` (a fully vested listed stream can be claimed without `CancelBuyout`). If `now < end_time`, requires a continuing output preserving `own_input.address` (including `StakeCredential`), `own_input.datum`, and at least `total - vested_quantity(...)` of each vested asset. **Never blocked by `pause_protocol`.**
2. **`Cancel`**: Locker reclaims after `recovery_time` using a finite validity range (`lb <= ub`, entirely after `recovery_time`). Implements *Post-Recovery Push Settlement*: tras `recovery_time`, liquida lo devengado al `beneficiary` (con output etiquetado con `InlineDatum(own_ref)`) y devuelve al `locker` cualquier excedente sobre `total`. **Never blocked by `pause_protocol`.**
3. **`Revoke`**: Locker performs a fair clawback on a `revocable` stream. Reads `Settings` only for `max_validity_ms`, requires finite `[lb, ub]` with `ub - lb <= max_validity_ms`, computes `owed` at `ub`, and if `owed > 0` requires a payment output to `beneficiary` with `InlineDatum(own_ref)`. **Never blocked by `pause_protocol`.**
4. **`ConfirmStream`**: Locker transitions `revocable: True -> False` (and `buyout_ask: None`) on a single continuing output with identical address, `StakeCredential`, and value.
5. **`ListForBuyout { ask_lovelace, deadline }`**: Beneficiary sets `buyout_ask = Some(ask_lovelace)` and `buyout_deadline = deadline` with `ask_lovelace >= 5_000_000` on an irrevocable stream. **Blocked if `pause_protocol == True`.**
6. **`CancelBuyout`**: Beneficiary resets `buyout_ask` to `None`. **Never blocked by `pause_protocol`.**
7. **`BuyoutStream { new_beneficiary }`**: Atomic buyout of a listed irrevocable stream. **Blocked if `pause_protocol == True`.** Computes `fee` (with `1_500_000` lovelace min-UTxO floor when `buyout_fee_bps > 0`) and `seller_net = price - fee`. Requires payment outputs to outgoing `beneficiary` (`>= seller_net`) and `fee_collector` (`>= fee`), both tagged with `InlineDatum(own_ref)`, plus a single continuing output to `new_beneficiary` preserving address, `StakeCredential`, value, and `revocable = False`, `buyout_ask = None`.

8. **`TransferBeneficiary { new_beneficiary }`**: Beneficiary hands an irrevocable stream (`revocable == False`) to another credential for free (no sale, no fee). Requires `!revocable`, `buyout_ask == None`, valid chronology and bundle, `new_beneficiary != beneficiary`, the beneficiary's authorization, and a single continuing output identical except for the new `beneficiary`. **Never blocked by `pause_protocol`.**

9. **`TopUp { added_lovelace }`**: Locker adds ADA to the ADA vesting asset (`total += added_lovelace`) before streaming starts. Requires `added_lovelace > 0`, `buyout_ask == None`, the locker's authorization, and a finite `upper_bound < start_time` so already-vested amounts never change retroactively. Single continuing output with the updated datum and lovelace `>= input + added_lovelace`. **Never blocked by `pause_protocol`.**

10. **`AcceptOffer { price_lovelace, buyer }`**: Beneficiary accepts an on-chain buyout offer on an irrevocable stream. **Blocked if `pause_protocol == True`.** Requires beneficiary authorization, `price_lovelace >= 5_000_000`, `fee` / `seller_net` payouts tagged with `InlineDatum(own_ref)`, and a continuing output to `buyer` preserving address, `StakeCredential`, value, `revocable = False`, and `buyout_ask = None`.

11. **`SplitStream { split_bps }`**: On revocable streams, either `locker` (milestone tranching) or `beneficiary` may split; on irrevocable streams, only `beneficiary` may split (`buyout_ask == None`, `split_bps` in `[1_000, 9_000]`, i.e., `10%–90%`). Requires a single script input (`own_ref`) and exactly two script outputs `[out_a, out_b]` preserving `own_input.address` (including `StakeCredential`), `revocable`, and `reference_script == None`. Each `VestedAsset.total` is partitioned deterministically (`total_a + total_b == total`), and all locked assets are divided proportionally with `>= 1_500_000` lovelace min-UTxO per child and no token spam. **Never blocked by `pause_protocol`.**

12. **`MutualEarlySettle { settle_lovelace }`**: Dual-signed (`locker` + `beneficiary`) early settlement on an irrevocable stream (`revocable == False`, `locker != beneficiary`). **Blocked if `pause_protocol == True`.** Enforces unvested solvency and pure-ADA fair-value ceiling, closes the locked stream UTxO directly (zero double capital), pays `beneficiary` `>= settle_lovelace - fee` and `fee_collector` `>= fee` (`30 bps` / `1.5 ADA` min-UTxO floor), both tagged with `InlineDatum(own_ref)`.

## Non-Custodial Pause Rule

`pause_protocol == True` only blocks `ListForBuyout`, `BuyoutStream`, `AcceptOffer`, and `MutualEarlySettle`. Users can always `Claim`, `Cancel`, `Revoke`, `CancelBuyout`, `TransferBeneficiary`, and `SplitStream` without admin permission.

## Security Invariants

1. **Anti-Double-Satisfaction**: `BuyoutStream`, `Revoke`, and `Cancel` payout outputs must carry `InlineDatum(own_ref)`, and state transitions enforce a single script input and single script output.
2. **StakeCredential & Value Preservation**: Continuing outputs must match `own_input.address` (both payment and stake credentials) and preserve all input assets without token spam.
3. **No Stale Buyout**: before `end_time`, `Claim` requires `buyout_ask == None`, preventing a beneficiary from draining a stream while listed for sale.
4. **Asymmetric Time Bounds**: `Claim` uses `lower_bound` (cannot claim future vesting); `Revoke` uses finite `upper_bound` with `ub - lb <= max_validity_ms` (cannot underpay accrued vesting).
5. **Authentic Settings NFT**: `protocol_settings.read` authenticates the `Settings` reference input by its parameterized `settings_policy` and `settings_token_name`.
6. **Bounded Protocol Fee**: `buyout_fee_bps` is enforced on-chain to `0 <= buyout_fee_bps <= 500` (max 5%).
