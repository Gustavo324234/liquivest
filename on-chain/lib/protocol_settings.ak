use aiken/primitive/bytearray
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{AssetName, PolicyId, add, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum}
use contracts_library/settings/utils.{get_settings_datum}

pub const max_fee_bps: Int = 500

pub const min_fee_utxo_lovelace: Int = 1_500_000

pub const min_validity_window_ms: Int = 60_000

pub type LiquiVestParams {
  pause_protocol: Bool,
  buyout_fee_bps: Int,
  fee_collector: Address,
  max_validity_ms: Int,
}

/// Wrapped in a single-field record so it encodes as `Constr(0, [_])`,
/// matching `@contracts-library/meshjs` precompiled `settings_typed` validator.
pub type ProtocolSettings {
  params: LiquiVestParams,
}

/// Validate a 28-byte payment or stake credential hash.
pub fn valid_credential(cred: address.Credential) -> Bool {
  when cred is {
    VerificationKey(h) -> bytearray.length(h) == 28
    Script(h) -> bytearray.length(h) == 28
  }
}

/// Validate a full Cardano address: 28-byte payment credential and optional
/// inline stake credential (pointer stake credentials are rejected).
pub fn valid_address(addr: Address) -> Bool {
  let stake_ok = when addr.stake_credential is {
    None -> True
    Some(Inline(sc)) -> valid_credential(sc)
    Some(_) -> False
  }
  valid_credential(addr.payment_credential) && stake_ok
}

/// Read and validate the protocol settings from the transaction's reference
/// input that holds the settings NFT. Fails if missing, malformed, or out of
/// safety bounds.
pub fn read(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> LiquiVestParams {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect wrapped: ProtocolSettings = datum.current
  let p = wrapped.params
  expect p.buyout_fee_bps >= 0 && p.buyout_fee_bps <= max_fee_bps
  expect valid_address(p.fee_collector)
  expect p.max_validity_ms >= min_validity_window_ms
  p
}

const test_policy: PolicyId =
  #"11111111111111111111111111111111111111111111111111111111"

const test_token: AssetName = "settings"

const test_collector_hash: ByteArray =
  #"22222222222222222222222222222222222222222222222222222222"

const test_stake_hash: ByteArray =
  #"33333333333333333333333333333333333333333333333333333333"

const test_collector_vkey: Address =
  Address {
    payment_credential: VerificationKey(test_collector_hash),
    stake_credential: None,
  }

const test_collector_vkey_staked: Address =
  Address {
    payment_credential: VerificationKey(test_collector_hash),
    stake_credential: Some(Inline(VerificationKey(test_stake_hash))),
  }

const test_collector_multisig: Address =
  Address {
    payment_credential: Script(test_collector_hash),
    stake_credential: Some(Inline(Script(test_stake_hash))),
  }

const test_collector_multisig_enterprise: Address =
  Address {
    payment_credential: Script(test_collector_hash),
    stake_credential: None,
  }

fn mk_settings_tx(params: LiquiVestParams) -> Transaction {
  let current: Data = ProtocolSettings { params }
  let ref_in = Input {
    output_reference: OutputReference {
      transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
      output_index: 9,
    },
    output: Output {
      address: address.from_script(test_policy),
      value: from_lovelace(2_000_000) |> add(test_policy, test_token, 1),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
  Transaction { ..placeholder, reference_inputs: [ref_in] }
}

test c1_read_valid_vkey_collector() {
  let tx = mk_settings_tx(
    LiquiVestParams {
      pause_protocol: False,
      buyout_fee_bps: 30,
      fee_collector: test_collector_vkey,
      max_validity_ms: 600_000,
    },
  )
  let p = read(tx, test_policy, test_token)
  p.buyout_fee_bps == 30 && !p.pause_protocol && p.fee_collector == test_collector_vkey
}

test c1_read_valid_vkey_staked_collector() {
  let tx = mk_settings_tx(
    LiquiVestParams {
      pause_protocol: False,
      buyout_fee_bps: 0,
      fee_collector: test_collector_vkey_staked,
      max_validity_ms: 60_000,
    },
  )
  let p = read(tx, test_policy, test_token)
  p.buyout_fee_bps == 0 && p.fee_collector == test_collector_vkey_staked
}

test c2_read_valid_multisig_script_collector() {
  let tx = mk_settings_tx(
    LiquiVestParams {
      pause_protocol: True,
      buyout_fee_bps: 500,
      fee_collector: test_collector_multisig,
      max_validity_ms: 600_000,
    },
  )
  let p = read(tx, test_policy, test_token)
  p.pause_protocol && p.buyout_fee_bps == 500 && p.fee_collector == test_collector_multisig
}

test c2_read_valid_multisig_enterprise_collector() {
  let tx = mk_settings_tx(
    LiquiVestParams {
      pause_protocol: False,
      buyout_fee_bps: 30,
      fee_collector: test_collector_multisig_enterprise,
      max_validity_ms: 600_000,
    },
  )
  let p = read(tx, test_policy, test_token)
  p.fee_collector == test_collector_multisig_enterprise
}

test r1_read_missing_settings_ref_input() fail {
  expect _p = read(placeholder, test_policy, test_token)
  True
}

test r2_read_excessive_fee_bps() fail {
  let tx = mk_settings_tx(
    LiquiVestParams {
      pause_protocol: False,
      buyout_fee_bps: 501,
      fee_collector: test_collector_vkey,
      max_validity_ms: 600_000,
    },
  )
  expect _p = read(tx, test_policy, test_token)
  True
}

test r2_read_sub_minute_max_validity_ms() fail {
  let tx = mk_settings_tx(
    LiquiVestParams {
      pause_protocol: False,
      buyout_fee_bps: 30,
      fee_collector: test_collector_vkey,
      max_validity_ms: 59_999,
    },
  )
  expect _p = read(tx, test_policy, test_token)
  True
}

test r2_read_pointer_stake_collector() fail {
  let pointer_addr = Address {
    payment_credential: Script(test_collector_hash),
    stake_credential: Some(
      address.Pointer {
        slot_number: 1,
        transaction_index: 0,
        certificate_index: 0,
      },
    ),
  }
  let tx = mk_settings_tx(
    LiquiVestParams {
      pause_protocol: False,
      buyout_fee_bps: 30,
      fee_collector: pointer_addr,
      max_validity_ms: 600_000,
    },
  )
  expect _p = read(tx, test_policy, test_token)
  True
}
