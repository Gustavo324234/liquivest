use aiken/collection/pairs
use aiken/interval.{Finite, Interval, IntervalBound, PositiveInfinity}
use cardano/address.{
  Address, Credential, Inline, Script, StakeCredential, VerificationKey,
}
use cardano/assets.{
  AssetName, Assets, PolicyId, ada_asset_name, ada_policy_id, add, from_lovelace,
}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use contracts_library/vesting/types.{VestedAsset, VestingDatum}
use liquivest/types.{BuyoutTerms, StreamDatum} as liquivest_types
use protocol_settings.{LiquiVestParams, ProtocolSettings}

pub const script_hash: ByteArray =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

pub const treasury_stake_hash: ByteArray =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

pub const attacker_stake_hash: ByteArray =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

pub const locker_pkh: ByteArray =
  #"10101010101010101010101010101010101010101010101010101010"

pub const ben_pkh: ByteArray =
  #"20202020202020202020202020202020202020202020202020202020"

pub const ben_stake_hash: ByteArray =
  #"21212121212121212121212121212121212121212121212121212121"

pub const buyer_pkh: ByteArray =
  #"30303030303030303030303030303030303030303030303030303030"

pub const buyer_stake_hash: ByteArray =
  #"31313131313131313131313131313131313131313131313131313131"

pub const dao_multisig_hash: ByteArray =
  #"40404040404040404040404040404040404040404040404040404040"

pub const fee_collector_hash: ByteArray =
  #"22222222222222222222222222222222222222222222222222222222"

pub const settings_policy_id: PolicyId =
  #"11111111111111111111111111111111111111111111111111111111"

pub const settings_token_name: AssetName = "settings"

pub const usdm_policy_id: PolicyId =
  #"55555555555555555555555555555555555555555555555555555555"

pub const usdm_asset_name: AssetName = "USDM"

pub const start_ms: Int = 1_000_000

pub const end_ms: Int = 2_000_000

pub const recovery_ms: Int = 3_000_000

pub fn mk_ref(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

pub fn stream_address(stake_hash: ByteArray) -> Address {
  Address {
    payment_credential: Script(script_hash),
    stake_credential: Some(Inline(VerificationKey(stake_hash))),
  }
}

pub fn vkey_address(pkh: ByteArray, stake: Option<StakeCredential>) -> Address {
  Address { payment_credential: VerificationKey(pkh), stake_credential: stake }
}

pub fn script_address(sh: ByteArray, stake: Option<StakeCredential>) -> Address {
  Address { payment_credential: Script(sh), stake_credential: stake }
}

pub fn ada_schedule(
  beneficiary: Credential,
  locker: Credential,
  total: Int,
) -> VestingDatum {
  VestingDatum {
    beneficiary,
    locker,
    vesting: [
      VestedAsset { policy: ada_policy_id, name: ada_asset_name, total },
    ],
    start_time: start_ms,
    end_time: end_ms,
    recovery_time: recovery_ms,
  }
}

pub fn usdm_schedule(
  beneficiary: Credential,
  locker: Credential,
  total: Int,
) -> VestingDatum {
  VestingDatum {
    beneficiary,
    locker,
    vesting: [
      VestedAsset { policy: usdm_policy_id, name: usdm_asset_name, total },
    ],
    start_time: start_ms,
    end_time: end_ms,
    recovery_time: recovery_ms,
  }
}

pub fn mk_stream_datum(
  schedule: VestingDatum,
  beneficiary_stake: Option<StakeCredential>,
  revocable: Bool,
  buyout: Option<BuyoutTerms>,
) -> StreamDatum {
  StreamDatum { schedule, beneficiary_stake, revocable, buyout }
}

pub fn mk_stream_input(
  ref: OutputReference,
  addr: Address,
  value: Assets,
  datum: StreamDatum,
) -> Input {
  let d: Data = datum
  Input {
    output_reference: ref,
    output: Output {
      address: addr,
      value,
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

pub fn mk_stream_output(
  addr: Address,
  value: Assets,
  datum: StreamDatum,
) -> Output {
  let d: Data = datum
  Output { address: addr, value, datum: InlineDatum(d), reference_script: None }
}

pub fn mk_payout_output(
  addr: Address,
  value: Assets,
  own_ref: OutputReference,
) -> Output {
  let d: Data = own_ref
  Output { address: addr, value, datum: InlineDatum(d), reference_script: None }
}

pub fn mk_settings_ref_input(params: LiquiVestParams) -> Input {
  let current: Data = ProtocolSettings { params }
  Input {
    output_reference: mk_ref(99),
    output: Output {
      address: address.from_script(settings_policy_id),
      value: from_lovelace(2_000_000)
        |> add(settings_policy_id, settings_token_name, 1),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

pub fn default_params(pause_protocol: Bool) -> LiquiVestParams {
  LiquiVestParams {
    pause_protocol,
    buyout_fee_bps: 30,
    fee_collector: vkey_address(fee_collector_hash, None),
    max_validity_ms: 600_000,
  }
}

pub fn finite_interval(lb: Int, ub: Int) -> Interval {
  Interval {
    lower_bound: IntervalBound { bound_type: Finite(lb), is_inclusive: True },
    upper_bound: IntervalBound { bound_type: Finite(ub), is_inclusive: True },
  }
}

pub fn lower_only_interval(lb: Int) -> Interval {
  Interval {
    lower_bound: IntervalBound { bound_type: Finite(lb), is_inclusive: True },
    upper_bound: IntervalBound {
      bound_type: PositiveInfinity,
      is_inclusive: False,
    },
  }
}

pub fn with_withdrawal(tx: Transaction, script_cred: Credential) -> Transaction {
  Transaction {
    ..tx,
    withdrawals: pairs.insert_by_ascending_key(
      tx.withdrawals,
      script_cred,
      0,
      fn(_, _) { Less },
    ),
  }
}

pub fn base_tx(
  inputs: List<Input>,
  outputs: List<Output>,
  validity_range: Interval,
  extra_signatories: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    validity_range,
    extra_signatories,
  }
}
