use aiken/collection/list
use aiken/interval.{Finite}
use aiken/primitive/bytearray
use cardano/address.{Address, Credential, StakeCredential}
use cardano/assets.{AssetName, Assets, PolicyId, ada_asset_name, ada_policy_id}
use cardano/transaction.{InlineDatum, Output, OutputReference, Transaction}
use contracts_library/vesting/linear.{vested_quantity}
use contracts_library/vesting/types.{VestedAsset, VestingDatum}
use liquivest/types.{StreamDatum} as liquivest_types
use protocol_settings.{min_fee_utxo_lovelace, valid_address, valid_credential}

pub const min_ada_ask_lovelace: Int = 5_000_000

/// Returns `True` when `(policy, name)` denotes native ADA (lovelace).
pub fn is_ada_asset(policy: PolicyId, name: AssetName) -> Bool {
  policy == ada_policy_id && name == ada_asset_name
}

/// Validates that `value` contains only ADA (when `(policy, name)` is ADA) or
/// only ADA and `(policy, name)` (for a single native token).
pub fn is_clean_asset_value(
  value: Assets,
  policy: PolicyId,
  name: AssetName,
) -> Bool {
  let flat = assets.flatten(value)
  if is_ada_asset(policy, name) {
    list.length(flat) == 1
  } else {
    list.length(flat) <= 2 && list.all(
      flat,
      fn(item) {
        let (p, n, _) = item
        p == ada_policy_id || p == policy && n == name
      },
    )
  }
}

/// Validates that `value` contains only ADA (for pure-ADA streams) or only ADA
/// and `(asset.policy, asset.name)` (for single native-token streams).
pub fn is_clean_single_asset_value(value: Assets, asset: VestedAsset) -> Bool {
  is_clean_asset_value(value, asset.policy, asset.name)
}

/// Extracts and validates the single `VestedAsset` from `vesting` and ensures
/// `utxo_value` contains no unlisted tokens.
pub fn expect_single_vesting_asset(
  vesting: List<VestedAsset>,
  utxo_value: Assets,
) -> VestedAsset {
  expect [asset] = vesting
  expect asset.total > 0
  if is_ada_asset(asset.policy, asset.name) {
    Void
  } else {
    expect
      bytearray.length(asset.policy) == 28 && bytearray.length(asset.name) <= 32
  }
  expect is_clean_single_asset_value(utxo_value, asset)
  asset
}

/// Reconstructs and validates a full beneficiary `Address` (payment + optional
/// inline stake credential; pointer stake credentials are rejected).
pub fn beneficiary_address(
  cred: Credential,
  stake: Option<StakeCredential>,
) -> Address {
  let addr = Address { payment_credential: cred, stake_credential: stake }
  expect valid_credential(cred)
  expect valid_address(addr)
  addr
}

/// Sums the quantity of `(policy, name)` paid to `exact_address` (matching
/// both payment and stake credentials) across clean outputs carrying
/// `InlineDatum(own_ref)` and `reference_script == None`.
pub fn paid_to_address(
  outputs: List<Output>,
  exact_address: Address,
  policy: PolicyId,
  name: AssetName,
  own_ref: OutputReference,
) -> Int {
  let own_ref_data: Data = own_ref
  let expected_datum = InlineDatum(own_ref_data)
  list.foldl(
    outputs,
    0,
    fn(o, acc) {
      if o.address == exact_address && o.datum == expected_datum && o.reference_script == None && is_clean_asset_value(
        o.value,
        policy,
        name,
      ) {
        acc + assets.quantity_of(o.value, policy, name)
      } else {
        acc
      }
    },
  )
}

/// Computes the unclaimed vested balance owed to the beneficiary at `ub`,
/// shared between `Cancel` and `Revoke`.
pub fn owed_at_upper_bound(
  utxo_value: Assets,
  asset: VestedAsset,
  schedule: VestingDatum,
  ub: Int,
) -> Int {
  let vested = vested_quantity(
    asset.total,
    schedule.start_time,
    schedule.end_time,
    ub,
  )
  let unvested = asset.total - vested
  let in_utxo = assets.quantity_of(utxo_value, asset.policy, asset.name)
  let raw_owed = if in_utxo > unvested {
    in_utxo - unvested
  } else {
    0
  }
  if raw_owed > vested {
    vested
  } else {
    raw_owed
  }
}

/// Computes `(fee, seller_net)` using exact integer ceiling rounding
/// `ceil(amount * buyout_fee_bps / 10_000)` with a `1.5 ADA` floor for ADA
/// settlements and `>= 1` base unit floor for native-token settlements when
/// `buyout_fee_bps > 0`.
pub fn compute_fee_split(
  amount: Int,
  is_ada: Bool,
  buyout_fee_bps: Int,
) -> (Int, Int) {
  if buyout_fee_bps == 0 {
    if is_ada {
      expect amount >= min_fee_utxo_lovelace
    } else {
      expect amount > 0
    }
    (0, amount)
  } else {
    let raw_fee = ( amount * buyout_fee_bps + 9_999 ) / 10_000
    let fee = if is_ada {
      if raw_fee < min_fee_utxo_lovelace {
        min_fee_utxo_lovelace
      } else {
        raw_fee
      }
    } else {
      if raw_fee < 1 {
        1
      } else {
        raw_fee
      }
    }
    let seller_net = amount - fee
    if is_ada {
      expect seller_net >= min_fee_utxo_lovelace
    } else {
      expect seller_net > 0
    }
    (fee, seller_net)
  }
}

/// Verifies tagged exact-address payouts for `BuyoutStream` and
/// `MutualEarlySettle`, coalescing into one output when `ben_addr ==
/// fee_collector`.
pub fn expect_fee_split_payouts(
  outputs: List<Output>,
  own_ref: OutputReference,
  ben_addr: Address,
  fee_collector: Address,
  policy: PolicyId,
  name: AssetName,
  amount: Int,
  buyout_fee_bps: Int,
) {
  let (fee, seller_net) = compute_fee_split(
    amount,
    is_ada_asset(policy, name),
    buyout_fee_bps,
  )
  if ben_addr == fee_collector {
    expect
      paid_to_address(outputs, ben_addr, policy, name, own_ref) >= seller_net + fee
  } else {
    expect
      paid_to_address(outputs, ben_addr, policy, name, own_ref) >= seller_net
    if fee > 0 {
      expect
        paid_to_address(outputs, fee_collector, policy, name, own_ref) >= fee
    } else {
      Void
    }
  }
}

/// Sums the quantity of `(policy, name)` paid to any output whose payment
/// credential is `cred`, tagged with `InlineDatum(own_ref)` and carrying no
/// reference script. The stake credential is intentionally not constrained: the
/// stream datum does not record the locker's stake credential.
pub fn paid_to_credential(
  outputs: List<Output>,
  cred: Credential,
  policy: PolicyId,
  name: AssetName,
  own_ref: OutputReference,
) -> Int {
  let own_ref_data: Data = own_ref
  let expected_datum = InlineDatum(own_ref_data)
  list.foldl(
    outputs,
    0,
    fn(o, acc) {
      if o.address.payment_credential == cred && o.datum == expected_datum && o.reference_script == None {
        acc + assets.quantity_of(o.value, policy, name)
      } else {
        acc
      }
    },
  )
}

/// Requires `MutualEarlySettle` to return the unclaimed remainder
/// (`locked_qty - settle_amount`, in the stream asset) to the locker, so the
/// locker's savings are enforced on-chain instead of only by off-chain
/// verification. When the fee collector shares the locker's payment credential,
/// the protocol fee output is not counted as locker savings.
pub fn expect_locker_savings(
  outputs: List<Output>,
  own_ref: OutputReference,
  locker: Credential,
  fee_collector: Address,
  policy: PolicyId,
  name: AssetName,
  settle_amount: Int,
  locked_qty: Int,
  buyout_fee_bps: Int,
) {
  let savings = locked_qty - settle_amount
  if savings > 0 {
    let (fee, _) = compute_fee_split(
      settle_amount,
      is_ada_asset(policy, name),
      buyout_fee_bps,
    )
    let overlap = if fee_collector.payment_credential == locker {
      fee
    } else {
      0
    }
    expect
      paid_to_credential(outputs, locker, policy, name, own_ref) - overlap >= savings
  } else {
    Void
  }
}

/// Ensures `own_ref` is the sole input from this script's payment credential.
pub fn expect_single_script_input(
  tx: Transaction,
  own_ref: OutputReference,
  own_input: Output,
) {
  expect [only_script_in] = list.filter(
    tx.inputs,
    fn(i) {
      i.output.address.payment_credential == own_input.address.payment_credential
    },
  )
  expect only_script_in.output_reference == own_ref
}

/// Ensures `own_ref` is the sole script input and produces a single clean
/// continuing output preserving `own_input.address`, `own_input.value`, no
/// `reference_script`, and `InlineDatum(expected_datum)`.
pub fn expect_single_continuation(
  tx: Transaction,
  own_ref: OutputReference,
  own_input: Output,
  expected_datum: StreamDatum,
) {
  expect_single_script_input(tx, own_ref, own_input)

  expect [cont] = list.filter(
    tx.outputs,
    fn(o) {
      o.address.payment_credential == own_input.address.payment_credential
    },
  )

  expect cont.address == own_input.address
  expect cont.reference_script == None
  let expected_data: Data = expected_datum
  expect cont.datum == InlineDatum(expected_data)

  let in_flat = assets.flatten(own_input.value)
  let cont_flat = assets.flatten(cont.value)
  expect list.length(cont_flat) == list.length(in_flat)
  expect
    list.all(
      in_flat,
      fn(item) {
        let (policy, name, qty) = item
        assets.quantity_of(cont.value, policy, name) >= qty
      },
    )
}

/// Validates ask / settle asset metadata and minimum amount floors.
pub fn validate_ask_terms(
  ask_policy: PolicyId,
  ask_name: AssetName,
  ask_amount: Int,
  buyout_fee_bps: Int,
) {
  if is_ada_asset(ask_policy, ask_name) {
    expect ask_amount >= min_ada_ask_lovelace
  } else {
    expect
      bytearray.length(ask_policy) == 28 && bytearray.length(ask_name) <= 32
    if buyout_fee_bps > 0 {
      expect ask_amount >= 2
    } else {
      expect ask_amount >= 1
    }
  }
}

/// Verifies on-chain unvested solvency at `lb` (requiring `lb < end_time` if
/// finite, defaulting to `start_time` if omitted) and returns `locked_qty`.
pub fn expect_unvested_solvency(
  tx: Transaction,
  own_input: Output,
  asset: VestedAsset,
  schedule: VestingDatum,
) -> Int {
  let eval_time = when tx.validity_range.lower_bound.bound_type is {
    Finite(lb) -> {
      expect lb < schedule.end_time
      lb
    }
    _ -> schedule.start_time
  }
  let vested = vested_quantity(
    asset.total,
    schedule.start_time,
    schedule.end_time,
    eval_time,
  )
  let locked_qty = assets.quantity_of(own_input.value, asset.policy, asset.name)
  expect locked_qty >= asset.total - vested
  locked_qty
}
