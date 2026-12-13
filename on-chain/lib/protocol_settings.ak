use aiken/primitive/bytearray
use cardano/address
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
  fee_collector: ByteArray,
  max_validity_ms: Int,
}

/// Wrapped in a single-field record so it encodes as `Constr(0, [_])`,
/// matching `@contracts-library/meshjs` precompiled `settings_typed` validator.
pub type ProtocolSettings {
  params: LiquiVestParams,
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
  expect bytearray.length(p.fee_collector) == 28
  expect p.max_validity_ms >= min_validity_window_ms
  p
}

const test_policy: PolicyId =
  #"11111111111111111111111111111111111111111111111111111111"

const test_token: AssetName = "settings"

const test_collector: ByteArray =
  #"22222222222222222222222222222222222222222222222222222222"

fn mk_settings_tx(params: LiquiVestParams) -> Transaction {
  let current: Data = ProtocolSettings { params }
  let ref_in =
    Input {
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

test success_read_valid_30_bps_settings() {
  let tx =
    mk_settings_tx(
      LiquiVestParams {
        pause_protocol: False,
        buyout_fee_bps: 30,
        fee_collector: test_collector,
        max_validity_ms: 600_000,
      },
    )
  let p = read(tx, test_policy, test_token)
  p.buyout_fee_bps == 30 && !p.pause_protocol
}

test fail_read_missing_settings_ref_input() fail {
  expect _p = read(placeholder, test_policy, test_token)
  True
}

test fail_read_excessive_fee_bps() fail {
  let tx =
    mk_settings_tx(
      LiquiVestParams {
        pause_protocol: False,
        buyout_fee_bps: 501,
        fee_collector: test_collector,
        max_validity_ms: 600_000,
      },
    )
  expect _p = read(tx, test_policy, test_token)
  True
}

test fail_read_sub_minute_max_validity_ms() fail {
  let tx =
    mk_settings_tx(
      LiquiVestParams {
        pause_protocol: False,
        buyout_fee_bps: 30,
        fee_collector: test_collector,
        max_validity_ms: 59_999,
      },
    )
  expect _p = read(tx, test_policy, test_token)
  True
}
