use aiken/collection/list
use aiken/interval.{Finite, Interval, IntervalBound, PositiveInfinity}
use cardano/address.{Address, Credential, Inline, Script, VerificationKey}
use cardano/assets.{AssetName, PolicyId, ada_asset_name, ada_policy_id, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/authorization
use contracts_library/vesting/linear.{bundle_well_formed, vested_quantity}
use contracts_library/vesting/types.{VestedAsset, VestingDatum}
use helpers.{
  mock_output_reference, test_fee_collector, test_settings_policy,
  test_settings_token_name, with_settings,
}
use protocol_settings.{min_fee_utxo_lovelace}

pub type StreamDatum {
  schedule: VestingDatum,
  revocable: Bool,
  buyout_ask: Option<Int>,
}

pub type StreamRedeemer {
  Claim
  Cancel
  Revoke
  ConfirmStream
  ListForBuyout { ask_lovelace: Int }
  CancelBuyout
  BuyoutStream { new_beneficiary: Credential }
}

/// Ensures exactly one input from this script (own_ref) is spent and
/// exactly one continuing output goes back to the exact same address
/// (preserving StakeCredential), with no reference_script, exact expected_datum,
/// and exact value preservation (no drain, no token spam).
fn expect_single_continuation(
  tx: Transaction,
  own_ref: OutputReference,
  own_input: Output,
  expected_datum: StreamDatum,
) {
  expect [only_script_in] =
    list.filter(
      tx.inputs,
      fn(i) { i.output.address.payment_credential == own_input.address.payment_credential },
    )
  expect only_script_in.output_reference == own_ref

  expect [cont] =
    list.filter(
      tx.outputs,
      fn(o) { o.address.payment_credential == own_input.address.payment_credential },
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

validator stream(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  spend(
    datum_opt: Option<StreamDatum>,
    redeemer: StreamRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum_opt
    expect Some(spent_input) = transaction.find_input(tx.inputs, own_ref)
    let own_input = spent_input.output
    expect InlineDatum(_) = own_input.datum

    when redeemer is {
      Claim -> {
        expect datum.buyout_ask == None
        expect
          authorization.is_authorized(
            datum.schedule.beneficiary,
            tx.extra_signatories,
            tx.withdrawals,
          )
        expect datum.schedule.start_time < datum.schedule.end_time
        expect bundle_well_formed(datum.schedule.vesting)
        expect Finite(now) = tx.validity_range.lower_bound.bound_type

        if now >= datum.schedule.end_time {
          True
        } else {
          let matching_inputs =
            list.filter(
              tx.inputs,
              fn(i) {
                i.output.address == own_input.address && i.output.datum == own_input.datum
              },
            )
          let k = list.length(matching_inputs)

          let valid_continuations =
            list.filter(
              tx.outputs,
              fn(o) {
                let no_extra_tokens =
                  list.all(
                    assets.flatten(o.value),
                    fn(item) {
                      let (p, n, _) = item
                      p == ada_policy_id || list.any(
                        datum.schedule.vesting,
                        fn(a) { a.policy == p && a.name == n },
                      )
                    },
                  )
                let preserves_unvested =
                  list.all(
                    datum.schedule.vesting,
                    fn(a) {
                      let vested =
                        vested_quantity(
                          a.total,
                          datum.schedule.start_time,
                          datum.schedule.end_time,
                          now,
                        )
                      assets.quantity_of(o.value, a.policy, a.name) >= a.total - vested
                    },
                  )
                o.address == own_input.address && o.datum == own_input.datum && o.reference_script == None && no_extra_tokens && preserves_unvested
              },
            )
          list.length(valid_continuations) >= k
        }
      }

      Cancel -> {
        expect
          authorization.is_authorized(
            datum.schedule.locker,
            tx.extra_signatories,
            tx.withdrawals,
          )
        expect datum.schedule.start_time < datum.schedule.end_time
        expect datum.schedule.end_time < datum.schedule.recovery_time
        interval.is_entirely_after(
          tx.validity_range,
          datum.schedule.recovery_time,
        )
      }

      Revoke -> {
        expect datum.revocable
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        expect
          authorization.is_authorized(
            datum.schedule.locker,
            tx.extra_signatories,
            tx.withdrawals,
          )
        expect datum.schedule.start_time < datum.schedule.end_time
        expect bundle_well_formed(datum.schedule.vesting)
        expect Finite(lb) = tx.validity_range.lower_bound.bound_type
        expect Finite(ub) = tx.validity_range.upper_bound.bound_type
        expect ub >= lb && ub - lb <= params.max_validity_ms

        let owed_assets =
          list.filter_map(
            datum.schedule.vesting,
            fn(asset) {
              let unvested =
                asset.total - vested_quantity(
                  asset.total,
                  datum.schedule.start_time,
                  datum.schedule.end_time,
                  ub,
                )
              let in_utxo =
                assets.quantity_of(own_input.value, asset.policy, asset.name)
              let owed =
                if in_utxo > unvested {
                  in_utxo - unvested
                } else {
                  0
                }
              if owed > 0 {
                Some((asset.policy, asset.name, owed))
              } else {
                None
              }
            },
          )

        when owed_assets is {
          [] -> True
          _ -> {
            let own_ref_data: Data = own_ref
            list.any(
              tx.outputs,
              fn(ben_out) {
                ben_out.address.payment_credential == datum.schedule.beneficiary && ben_out.datum == InlineDatum(
                  own_ref_data,
                ) && list.all(
                  owed_assets,
                  fn(item) {
                    let (p, n, owed) = item
                    assets.quantity_of(ben_out.value, p, n) >= owed
                  },
                )
              },
            )
          }
        }
      }

      ConfirmStream -> {
        expect datum.revocable
        expect
          authorization.is_authorized(
            datum.schedule.locker,
            tx.extra_signatories,
            tx.withdrawals,
          )
        expect_single_continuation(
          tx,
          own_ref,
          own_input,
          StreamDatum { ..datum, revocable: False, buyout_ask: None },
        )
        True
      }

      ListForBuyout { ask_lovelace } -> {
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        expect !params.pause_protocol
        expect !datum.revocable
        expect ask_lovelace >= 5_000_000
        expect
          authorization.is_authorized(
            datum.schedule.beneficiary,
            tx.extra_signatories,
            tx.withdrawals,
          )
        expect_single_continuation(
          tx,
          own_ref,
          own_input,
          StreamDatum { ..datum, buyout_ask: Some(ask_lovelace) },
        )
        True
      }

      CancelBuyout -> {
        expect datum.buyout_ask != None
        expect
          authorization.is_authorized(
            datum.schedule.beneficiary,
            tx.extra_signatories,
            tx.withdrawals,
          )
        expect_single_continuation(
          tx,
          own_ref,
          own_input,
          StreamDatum { ..datum, buyout_ask: None },
        )
        True
      }

      BuyoutStream { new_beneficiary } -> {
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        expect !params.pause_protocol
        expect !datum.revocable
        expect Some(price) = datum.buyout_ask
        expect price >= 5_000_000
        expect new_beneficiary != datum.schedule.beneficiary

        let raw_fee = price * params.buyout_fee_bps / 10_000
        let fee =
          if params.buyout_fee_bps == 0 {
            0
          } else if raw_fee < min_fee_utxo_lovelace {
            min_fee_utxo_lovelace
          } else {
            raw_fee
          }
        let seller_net = price - fee
        expect seller_net >= min_fee_utxo_lovelace

        let own_ref_data: Data = own_ref
        expect
          list.any(
            tx.outputs,
            fn(o) {
              o.address.payment_credential == datum.schedule.beneficiary && o.datum == InlineDatum(
                own_ref_data,
              ) && assets.lovelace_of(o.value) >= seller_net
            },
          )
        if fee > 0 {
          expect
            list.any(
              tx.outputs,
              fn(o) {
                o.address.payment_credential == VerificationKey(
                  params.fee_collector,
                ) && o.datum == InlineDatum(own_ref_data) && assets.lovelace_of(
                  o.value,
                ) >= fee
              },
            )
        } else {
          Void
        }

        let next_schedule =
          VestingDatum { ..datum.schedule, beneficiary: new_beneficiary }
        expect_single_continuation(
          tx,
          own_ref,
          own_input,
          StreamDatum {
            schedule: next_schedule,
            revocable: False,
            buyout_ask: None,
          },
        )
        True
      }
    }
  }

  else(_) {
    fail
  }
}

const script_hash =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const treasury_stake_hash =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const attacker_stake_hash =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const locker_pkh =
  #"10101010101010101010101010101010101010101010101010101010"

const ben_pkh =
  #"20202020202020202020202020202020202020202020202020202020"

const buyer_pkh =
  #"30303030303030303030303030303030303030303030303030303030"

fn stream_addr(stake_hash: ByteArray) -> Address {
  Address {
    payment_credential: Script(script_hash),
    stake_credential: Some(Inline(VerificationKey(stake_hash))),
  }
}

fn base_schedule(total: Int) -> VestingDatum {
  VestingDatum {
    beneficiary: VerificationKey(ben_pkh),
    locker: VerificationKey(locker_pkh),
    vesting: [
      VestedAsset { policy: ada_policy_id, name: ada_asset_name, total },
    ],
    start_time: 1_000,
    end_time: 2_000,
    recovery_time: 3_000,
  }
}

fn mk_stream_input(
  ref: OutputReference,
  lovelace: Int,
  datum: StreamDatum,
) -> Input {
  let d: Data = datum
  Input {
    output_reference: ref,
    output: Output {
      address: stream_addr(treasury_stake_hash),
      value: from_lovelace(lovelace),
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

fn mk_stream_output(
  addr: Address,
  lovelace: Int,
  datum: StreamDatum,
) -> Output {
  let d: Data = datum
  Output {
    address: addr,
    value: from_lovelace(lovelace),
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn mk_payout(pkh: ByteArray, lovelace: Int, ref: OutputReference) -> Output {
  let ref_data: Data = ref
  Output {
    address: address.from_verification_key(pkh),
    value: from_lovelace(lovelace),
    datum: InlineDatum(ref_data),
    reference_script: None,
  }
}

fn finite_range(lb: Int, ub: Int) -> Interval {
  Interval {
    lower_bound: IntervalBound { bound_type: Finite(lb), is_inclusive: True },
    upper_bound: IntervalBound { bound_type: Finite(ub), is_inclusive: True },
  }
}

// ============================================================================
// Positive Tests (8 required)
// ============================================================================

test success_partial_claim_preserves_stake_credential() {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: True,
      buyout_ask: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [
        mk_stream_output(stream_addr(treasury_stake_hash), 50_000_000, datum),
      ],
      extra_signatories: [ben_pkh],
      validity_range: finite_range(1_500, 1_600),
    }
  stream.spend(test_settings_policy, test_settings_token_name, Some(datum), Claim, ref, tx)
}

test success_full_claim_after_end_time() {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [],
      extra_signatories: [ben_pkh],
      validity_range: finite_range(2_000, 2_100),
    }
  stream.spend(test_settings_policy, test_settings_token_name, Some(datum), Claim, ref, tx)
}

test success_claim_even_when_protocol_paused() {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [
        mk_stream_output(stream_addr(treasury_stake_hash), 50_000_000, datum),
      ],
      extra_signatories: [ben_pkh],
      validity_range: finite_range(1_500, 1_600),
    }
      |> with_settings(True)
  stream.spend(test_settings_policy, test_settings_token_name, Some(datum), Claim, ref, tx)
}

test success_revoke_fair_clawback_even_when_paused() {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: True,
      buyout_ask: None,
    }
  // At ub = 1_500 (50% vested), owed = 50_000_000 lovelace
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [mk_payout(ben_pkh, 50_000_000, ref)],
      extra_signatories: [locker_pkh],
      validity_range: finite_range(1_400, 1_500),
    }
      |> with_settings(True)
  stream.spend(test_settings_policy, test_settings_token_name, Some(datum), Revoke, ref, tx)
}

test success_confirm_stream_locks_irrevocable() {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: True,
      buyout_ask: None,
    }
  let next_datum = StreamDatum { ..datum, revocable: False, buyout_ask: None }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [
        mk_stream_output(stream_addr(treasury_stake_hash), 100_000_000, next_datum),
      ],
      extra_signatories: [locker_pkh],
    }
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    ConfirmStream,
    ref,
    tx,
  )
}

test success_list_and_cancel_buyout() {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
    }
  let listed_datum = StreamDatum { ..datum, buyout_ask: Some(90_000_000) }
  let list_tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [
        mk_stream_output(stream_addr(treasury_stake_hash), 100_000_000, listed_datum),
      ],
      extra_signatories: [ben_pkh],
    }
      |> with_settings(False)
  let listed_ok =
    stream.spend(
      test_settings_policy,
      test_settings_token_name,
      Some(datum),
      ListForBuyout { ask_lovelace: 90_000_000 },
      ref,
      list_tx,
    )

  let cancel_tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, listed_datum)],
      outputs: [
        mk_stream_output(stream_addr(treasury_stake_hash), 100_000_000, datum),
      ],
      extra_signatories: [ben_pkh],
    }
  let cancelled_ok =
    stream.spend(
      test_settings_policy,
      test_settings_token_name,
      Some(listed_datum),
      CancelBuyout,
      ref,
      cancel_tx,
    )
  listed_ok && cancelled_ok
}

test success_buyout_large_stream_collects_30_bps_fee() {
  let ref = mock_output_reference(0)
  let price = 1_000_000_000
  let fee = 3_000_000
  let seller_net = 997_000_000
  let datum =
    StreamDatum {
      schedule: base_schedule(1_200_000_000),
      revocable: False,
      buyout_ask: Some(price),
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 1_200_000_000, datum)],
      outputs: [
        mk_payout(ben_pkh, seller_net, ref),
        mk_payout(test_fee_collector, fee, ref),
        mk_stream_output(stream_addr(treasury_stake_hash), 1_200_000_000, next_datum),
      ],
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    BuyoutStream { new_beneficiary: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test success_buyout_small_stream_applies_min_utxo_fee_floor() {
  let ref = mock_output_reference(0)
  let price = 100_000_000
  let fee = 1_500_000
  let seller_net = 98_500_000
  let datum =
    StreamDatum {
      schedule: base_schedule(120_000_000),
      revocable: False,
      buyout_ask: Some(price),
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 120_000_000, datum)],
      outputs: [
        mk_payout(ben_pkh, seller_net, ref),
        mk_payout(test_fee_collector, fee, ref),
        mk_stream_output(stream_addr(treasury_stake_hash), 120_000_000, next_datum),
      ],
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    BuyoutStream { new_beneficiary: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

// ============================================================================
// Negative Tests (10 required)
// ============================================================================

test fail_buyout_when_paused() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(120_000_000),
      revocable: False,
      buyout_ask: Some(100_000_000),
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 120_000_000, datum)],
      outputs: [
        mk_payout(ben_pkh, 98_500_000, ref),
        mk_payout(test_fee_collector, 1_500_000, ref),
        mk_stream_output(stream_addr(treasury_stake_hash), 120_000_000, next_datum),
      ],
    }
      |> with_settings(True)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    BuyoutStream { new_beneficiary: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test fail_list_for_buyout_when_paused() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
    }
  let listed_datum = StreamDatum { ..datum, buyout_ask: Some(90_000_000) }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [
        mk_stream_output(stream_addr(treasury_stake_hash), 100_000_000, listed_datum),
      ],
      extra_signatories: [ben_pkh],
    }
      |> with_settings(True)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    ListForBuyout { ask_lovelace: 90_000_000 },
    ref,
    tx,
  )
}

test fail_double_satisfaction_buyout() fail {
  let ref = mock_output_reference(0)
  let other_ref = mock_output_reference(1)
  let datum =
    StreamDatum {
      schedule: base_schedule(120_000_000),
      revocable: False,
      buyout_ask: Some(100_000_000),
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
    }
  // Payout datum points to other_ref instead of own_ref
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 120_000_000, datum)],
      outputs: [
        mk_payout(ben_pkh, 98_500_000, other_ref),
        mk_payout(test_fee_collector, 1_500_000, ref),
        mk_stream_output(stream_addr(treasury_stake_hash), 120_000_000, next_datum),
      ],
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    BuyoutStream { new_beneficiary: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test fail_list_buyout_on_revocable_stream() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: True,
      buyout_ask: None,
    }
  let listed_datum = StreamDatum { ..datum, buyout_ask: Some(90_000_000) }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [
        mk_stream_output(stream_addr(treasury_stake_hash), 100_000_000, listed_datum),
      ],
      extra_signatories: [ben_pkh],
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    ListForBuyout { ask_lovelace: 90_000_000 },
    ref,
    tx,
  )
}

test fail_buyout_on_revocable_stream() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(120_000_000),
      revocable: True,
      buyout_ask: Some(100_000_000),
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 120_000_000, datum)],
      outputs: [
        mk_payout(ben_pkh, 98_500_000, ref),
        mk_payout(test_fee_collector, 1_500_000, ref),
        mk_stream_output(stream_addr(treasury_stake_hash), 120_000_000, next_datum),
      ],
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    BuyoutStream { new_beneficiary: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test fail_buyout_without_authentic_settings_nft() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(120_000_000),
      revocable: False,
      buyout_ask: Some(100_000_000),
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
    }
  // Missing settings reference input
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 120_000_000, datum)],
      outputs: [
        mk_payout(ben_pkh, 100_000_000, ref),
        mk_stream_output(stream_addr(treasury_stake_hash), 120_000_000, next_datum),
      ],
    }
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    BuyoutStream { new_beneficiary: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test fail_steal_stake_credential_on_continuation() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(120_000_000),
      revocable: False,
      buyout_ask: Some(100_000_000),
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 120_000_000, datum)],
      outputs: [
        mk_payout(ben_pkh, 98_500_000, ref),
        mk_payout(test_fee_collector, 1_500_000, ref),
        mk_stream_output(stream_addr(attacker_stake_hash), 120_000_000, next_datum),
      ],
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    BuyoutStream { new_beneficiary: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test fail_drain_value_on_buyout_continuation() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(120_000_000),
      revocable: False,
      buyout_ask: Some(100_000_000),
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 120_000_000, datum)],
      outputs: [
        mk_payout(ben_pkh, 98_500_000, ref),
        mk_payout(test_fee_collector, 1_500_000, ref),
        mk_stream_output(stream_addr(treasury_stake_hash), 119_999_999, next_datum),
      ],
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    BuyoutStream { new_beneficiary: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test fail_claim_while_listed_for_buyout() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: Some(90_000_000),
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [],
      extra_signatories: [ben_pkh],
      validity_range: finite_range(2_000, 2_100),
    }
  stream.spend(test_settings_policy, test_settings_token_name, Some(datum), Claim, ref, tx)
}

test fail_revoke_with_posinf_or_underpaying_beneficiary() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: True,
      buyout_ask: None,
    }
  let pos_inf_range =
    Interval {
      lower_bound: IntervalBound { bound_type: Finite(1_400), is_inclusive: True },
      upper_bound: IntervalBound { bound_type: PositiveInfinity, is_inclusive: True },
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [mk_payout(ben_pkh, 50_000_000, ref)],
      extra_signatories: [locker_pkh],
      validity_range: pos_inf_range,
    }
      |> with_settings(True)
  stream.spend(test_settings_policy, test_settings_token_name, Some(datum), Revoke, ref, tx)
}
