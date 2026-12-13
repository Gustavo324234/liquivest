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
  /// Optional POSIX-ms deadline: BuyoutStream must complete before it.
  buyout_deadline: Option<Int>,
}

pub type StreamRedeemer {
  Claim
  Cancel
  Revoke
  ConfirmStream
  ListForBuyout { ask_lovelace: Int, deadline: Option<Int> }
  CancelBuyout
  BuyoutStream { new_beneficiary: Credential }
  TransferBeneficiary { new_beneficiary: Credential }
  TopUp { added_lovelace: Int }
  AcceptOffer { price_lovelace: Int, buyer: Credential }
  SplitStream { split_bps: Int }
  MutualEarlySettle { settle_lovelace: Int }
}

/// Verifies stream schedule sanity, minimum trade floor, on-chain unvested
/// solvency (evaluated at `lower_bound`, which consensus guarantees `<= now`,
/// defaulting to full `start_time` funding if omitted), maturity guard, and
/// pure-ADA fair-value ceiling (`price <= locked_lovelace`).
fn expect_market_solvency_and_fair_price(
  tx: Transaction,
  own_input: Output,
  schedule: VestingDatum,
  price: Int,
) {
  expect schedule.start_time < schedule.end_time
  expect schedule.end_time < schedule.recovery_time
  expect bundle_well_formed(schedule.vesting)
  expect schedule.vesting != []
  expect price >= 5_000_000

  let eval_time =
    when tx.validity_range.lower_bound.bound_type is {
      Finite(lb) -> {
        expect lb < schedule.end_time
        lb
      }
      _ -> schedule.start_time
    }

  expect
    list.all(
      schedule.vesting,
      fn(a) {
        let vested =
          vested_quantity(
            a.total,
            schedule.start_time,
            schedule.end_time,
            eval_time,
          )
        assets.quantity_of(own_input.value, a.policy, a.name) >= a.total - vested
      },
    )

  let is_pure_ada =
    when schedule.vesting is {
      [only] -> only.policy == ada_policy_id && only.name == ada_asset_name
      _ -> False
    }
  expect !is_pure_ada || price <= assets.lovelace_of(own_input.value)
}

/// Enforces atomic fee split (`buyout_fee_bps` with `1.5 ADA` min-UTxO floor)
/// and anti-double-satisfaction (`InlineDatum(own_ref)`) across `beneficiary`
/// and `fee_collector`.
fn expect_fee_split_payouts(
  tx: Transaction,
  own_ref: OutputReference,
  beneficiary: Credential,
  price: Int,
  buyout_fee_bps: Int,
  fee_collector: ByteArray,
) {
  let raw_fee = price * buyout_fee_bps / 10_000
  let fee =
    if buyout_fee_bps == 0 {
      0
    } else if raw_fee < min_fee_utxo_lovelace {
      min_fee_utxo_lovelace
    } else {
      raw_fee
    }
  let seller_net = price - fee
  expect seller_net >= min_fee_utxo_lovelace

  let own_ref_data: Data = own_ref
  let paid_to =
    fn(cred: Credential) {
      list.foldl(
        tx.outputs,
        0,
        fn(o, acc) {
          if o.address.payment_credential == cred && o.datum == InlineDatum(
            own_ref_data,
          ) {
            acc + assets.lovelace_of(o.value)
          } else {
            acc
          }
        },
      )
    }
  let collector = VerificationKey(fee_collector)
  let seller_required =
    if collector == beneficiary {
      seller_net + fee
    } else {
      seller_net
    }
  expect paid_to(beneficiary) >= seller_required
  if fee > 0 {
    expect paid_to(collector) >= fee
  } else {
    Void
  }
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
        expect Finite(now) = tx.validity_range.lower_bound.bound_type
        // A listed stream can only be claimed once fully vested (no sale value left).
        expect datum.buyout_ask == None || now >= datum.schedule.end_time
        expect
          authorization.is_authorized(
            datum.schedule.beneficiary,
            tx.extra_signatories,
            tx.withdrawals,
          )
        expect datum.schedule.start_time < datum.schedule.end_time
        expect bundle_well_formed(datum.schedule.vesting)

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

          let continuations =
            list.filter(
              tx.outputs,
              fn(o) {
                o.address == own_input.address && o.datum == own_input.datum
              },
            )
          let holds_full_remainder =
            fn(o: Output) {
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
              o.reference_script == None && no_extra_tokens && preserves_unvested
            }
          list.length(continuations) >= k && list.all(
            continuations,
            holds_full_remainder,
          )
        }
      }

      Cancel -> {
        // Post-recovery reclaim. The locker may only recover what is not owed
        // to the beneficiary at the validity upper bound. Since end_time <
        // recovery_time, fully-vested unclaimed funds are owed to the beneficiary.
        expect
          authorization.is_authorized(
            datum.schedule.locker,
            tx.extra_signatories,
            tx.withdrawals,
          )
        expect datum.schedule.start_time < datum.schedule.end_time
        expect datum.schedule.end_time < datum.schedule.recovery_time
        expect bundle_well_formed(datum.schedule.vesting)
        expect Finite(lb) = tx.validity_range.lower_bound.bound_type
        expect Finite(ub) = tx.validity_range.upper_bound.bound_type
        expect ub >= lb
        expect interval.is_entirely_after(tx.validity_range, datum.schedule.recovery_time)

        let owed_assets =
          list.filter_map(
            datum.schedule.vesting,
            fn(asset) {
              let vested =
                vested_quantity(
                  asset.total,
                  datum.schedule.start_time,
                  datum.schedule.end_time,
                  ub,
                )
              let unvested = asset.total - vested
              let in_utxo =
                assets.quantity_of(own_input.value, asset.policy, asset.name)
              let raw_owed =
                if in_utxo > unvested {
                  in_utxo - unvested
                } else {
                  0
                }
              let owed =
                if raw_owed > vested {
                  vested
                } else {
                  raw_owed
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
              let vested =
                vested_quantity(
                  asset.total,
                  datum.schedule.start_time,
                  datum.schedule.end_time,
                  ub,
                )
              let unvested = asset.total - vested
              let in_utxo =
                assets.quantity_of(own_input.value, asset.policy, asset.name)
              let raw_owed =
                if in_utxo > unvested {
                  in_utxo - unvested
                } else {
                  0
                }
              let owed =
                if raw_owed > vested {
                  vested
                } else {
                  raw_owed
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
          StreamDatum {
            ..datum,
            revocable: False,
            buyout_ask: None,
            buyout_deadline: None,
          },
        )
        True
      }

      ListForBuyout { ask_lovelace, deadline } -> {
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        expect !params.pause_protocol
        expect !datum.revocable
        expect_market_solvency_and_fair_price(
          tx,
          own_input,
          datum.schedule,
          ask_lovelace,
        )
        expect
          when deadline is {
            None -> True
            Some(d) -> d > 0
          }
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
          StreamDatum {
            ..datum,
            buyout_ask: Some(ask_lovelace),
            buyout_deadline: deadline,
          },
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
          StreamDatum { ..datum, buyout_ask: None, buyout_deadline: None },
        )
        True
      }

      TransferBeneficiary { new_beneficiary } -> {
        // Free transfer of an irrevocable stream to another beneficiary (no sale).
        // Not blocked by pause_protocol; not allowed while listed or revocable.
        expect !datum.revocable
        expect datum.buyout_ask == None
        expect datum.schedule.start_time < datum.schedule.end_time
        expect datum.schedule.end_time < datum.schedule.recovery_time
        expect bundle_well_formed(datum.schedule.vesting)
        expect datum.schedule.vesting != []
        expect new_beneficiary != datum.schedule.beneficiary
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
          StreamDatum {
            ..datum,
            schedule: VestingDatum {
              ..datum.schedule,
              beneficiary: new_beneficiary,
            },
          },
        )
        True
      }

      TopUp { added_lovelace } -> {
        // Locker adds ADA to the stream before it starts, so already-vested
        // amounts can never jump retroactively (including in-course revocable streams).
        expect added_lovelace > 0
        expect datum.buyout_ask == None
        expect datum.schedule.start_time < datum.schedule.end_time
        expect bundle_well_formed(datum.schedule.vesting)
        expect
          authorization.is_authorized(
            datum.schedule.locker,
            tx.extra_signatories,
            tx.withdrawals,
          )
        expect Finite(ub) = tx.validity_range.upper_bound.bound_type
        expect ub < datum.schedule.start_time
        expect
          list.any(
            datum.schedule.vesting,
            fn(a) { a.policy == ada_policy_id && a.name == ada_asset_name },
          )
        let topped_up =
          list.map(
            datum.schedule.vesting,
            fn(a) {
              if a.policy == ada_policy_id && a.name == ada_asset_name {
                VestedAsset { ..a, total: a.total + added_lovelace }
              } else {
                a
              }
            },
          )
        expect_single_continuation(
          tx,
          own_ref,
          own_input,
          StreamDatum {
            ..datum,
            schedule: VestingDatum { ..datum.schedule, vesting: topped_up },
          },
        )
        expect [cont] =
          list.filter(
            tx.outputs,
            fn(o) {
              o.address.payment_credential == own_input.address.payment_credential
            },
          )
        assets.lovelace_of(cont.value) >= assets.lovelace_of(own_input.value) + added_lovelace
      }

      BuyoutStream { new_beneficiary } -> {
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        expect !params.pause_protocol
        expect !datum.revocable
        expect Some(price) = datum.buyout_ask
        expect_market_solvency_and_fair_price(
          tx,
          own_input,
          datum.schedule,
          price,
        )
        // Offer expiry: the whole validity window must end by the deadline.
        expect
          when datum.buyout_deadline is {
            None -> True
            Some(d) -> {
              expect Finite(ub) = tx.validity_range.upper_bound.bound_type
              ub <= d
            }
          }
        expect new_beneficiary != datum.schedule.beneficiary

        expect_fee_split_payouts(
          tx,
          own_ref,
          datum.schedule.beneficiary,
          price,
          params.buyout_fee_bps,
          params.fee_collector,
        )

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
            buyout_deadline: None,
          },
        )
        True
      }

      AcceptOffer { price_lovelace, buyer } -> {
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        expect !params.pause_protocol
        expect !datum.revocable
        expect_market_solvency_and_fair_price(
          tx,
          own_input,
          datum.schedule,
          price_lovelace,
        )
        expect
          authorization.is_authorized(
            datum.schedule.beneficiary,
            tx.extra_signatories,
            tx.withdrawals,
          )
        expect
          authorization.is_authorized(
            buyer,
            tx.extra_signatories,
            tx.withdrawals,
          )
        expect buyer != datum.schedule.beneficiary

        expect_fee_split_payouts(
          tx,
          own_ref,
          datum.schedule.beneficiary,
          price_lovelace,
          params.buyout_fee_bps,
          params.fee_collector,
        )

        let next_schedule =
          VestingDatum { ..datum.schedule, beneficiary: buyer }
        expect_single_continuation(
          tx,
          own_ref,
          own_input,
          StreamDatum {
            schedule: next_schedule,
            revocable: False,
            buyout_ask: None,
            buyout_deadline: None,
          },
        )
        True
      }

      SplitStream { split_bps } -> {
        expect split_bps >= 1_000 && split_bps <= 9_000
        expect datum.buyout_ask == None
        let authorized =
          if datum.revocable {
            authorization.is_authorized(
              datum.schedule.locker,
              tx.extra_signatories,
              tx.withdrawals,
            ) || authorization.is_authorized(
              datum.schedule.beneficiary,
              tx.extra_signatories,
              tx.withdrawals,
            )
          } else {
            authorization.is_authorized(
              datum.schedule.beneficiary,
              tx.extra_signatories,
              tx.withdrawals,
            )
          }
        expect authorized
        expect datum.schedule.start_time < datum.schedule.end_time
        expect bundle_well_formed(datum.schedule.vesting)
        expect datum.schedule.vesting != []

        expect [only_script_in] =
          list.filter(
            tx.inputs,
            fn(i) {
              i.output.address.payment_credential == own_input.address.payment_credential
            },
          )
        expect only_script_in.output_reference == own_ref

        expect [out_a, out_b] =
          list.filter(
            tx.outputs,
            fn(o) {
              o.address.payment_credential == own_input.address.payment_credential
            },
          )
        expect
          out_a.address == own_input.address && out_b.address == own_input.address
        expect out_a.reference_script == None && out_b.reference_script == None

        let vesting_a =
          list.map(
            datum.schedule.vesting,
            fn(a) { VestedAsset { ..a, total: a.total * split_bps / 10_000 } },
          )
        let vesting_b =
          list.map(
            datum.schedule.vesting,
            fn(a) {
              let ta = a.total * split_bps / 10_000
              VestedAsset { ..a, total: a.total - ta }
            },
          )
        expect list.all(vesting_a, fn(a) { a.total > 0 })
        expect list.all(vesting_b, fn(a) { a.total > 0 })

        let datum_a: Data =
          StreamDatum {
            schedule: VestingDatum { ..datum.schedule, vesting: vesting_a },
            revocable: datum.revocable,
            buyout_ask: None,
            buyout_deadline: None,
          }
        let datum_b: Data =
          StreamDatum {
            schedule: VestingDatum { ..datum.schedule, vesting: vesting_b },
            revocable: datum.revocable,
            buyout_ask: None,
            buyout_deadline: None,
          }
        expect out_a.datum == InlineDatum(datum_a)
        expect out_b.datum == InlineDatum(datum_b)

        let in_flat = assets.flatten(own_input.value)
        expect list.length(assets.flatten(out_a.value)) == list.length(in_flat)
        expect list.length(assets.flatten(out_b.value)) == list.length(in_flat)
        expect assets.lovelace_of(out_a.value) >= min_fee_utxo_lovelace
        expect assets.lovelace_of(out_b.value) >= min_fee_utxo_lovelace
        expect
          list.all(
            in_flat,
            fn(item) {
              let (p, n, in_qty) = item
              let min_a = in_qty * split_bps / 10_000
              let min_b = in_qty - min_a
              assets.quantity_of(out_a.value, p, n) >= min_a && assets.quantity_of(
                out_b.value,
                p,
                n,
              ) >= min_b
            },
          )
        True
      }

      MutualEarlySettle { settle_lovelace } -> {
        // True Dynamic Discounting: dual-signed early settlement by Treasury (locker)
        // and Holder (beneficiary) on an irrevocable stream. Consumes and closes the
        // locked stream UTxO directly (zero double-capital lockup), pays beneficiary
        // `settle_lovelace - fee`, collects the protocol fee (`30 bps` / `1.5 ADA`),
        // and releases the discount savings immediately back to the Treasury.
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        expect !params.pause_protocol
        expect !datum.revocable
        expect datum.schedule.locker != datum.schedule.beneficiary
        expect_market_solvency_and_fair_price(
          tx,
          own_input,
          datum.schedule,
          settle_lovelace,
        )
        expect
          authorization.is_authorized(
            datum.schedule.locker,
            tx.extra_signatories,
            tx.withdrawals,
          )
        expect
          authorization.is_authorized(
            datum.schedule.beneficiary,
            tx.extra_signatories,
            tx.withdrawals,
          )
        expect_fee_split_payouts(
          tx,
          own_ref,
          datum.schedule.beneficiary,
          settle_lovelace,
          params.buyout_fee_bps,
          params.fee_collector,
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
      buyout_deadline: None,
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
      buyout_deadline: None,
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
      buyout_deadline: None,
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
      buyout_deadline: None,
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
      buyout_deadline: None,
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
      buyout_deadline: None,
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
      ListForBuyout { ask_lovelace: 90_000_000, deadline: None },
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
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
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
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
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
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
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
      buyout_deadline: None,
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
    ListForBuyout { ask_lovelace: 90_000_000, deadline: None },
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
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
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
      buyout_deadline: None,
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
    ListForBuyout { ask_lovelace: 90_000_000, deadline: None },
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
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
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
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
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
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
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
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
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
      buyout_deadline: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [],
      extra_signatories: [ben_pkh],
      validity_range: finite_range(1_500, 1_600),
    }
  stream.spend(test_settings_policy, test_settings_token_name, Some(datum), Claim, ref, tx)
}

test success_claim_listed_stream_after_end_time() {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: Some(90_000_000),
      buyout_deadline: None,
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
      buyout_deadline: None,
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


// ============================================================================
// Additional coverage (phase 1)
// ============================================================================

fn collector_stream(price: Int) -> StreamDatum {
  StreamDatum {
    schedule: VestingDatum {
      ..base_schedule(120_000_000),
      beneficiary: VerificationKey(test_fee_collector),
    },
    revocable: False,
    buyout_ask: Some(price),
    buyout_deadline: None,
  }
}

fn collector_next(datum: StreamDatum) -> StreamDatum {
  StreamDatum {
    schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
    revocable: False,
    buyout_ask: None,
    buyout_deadline: None,
  }
}

test success_cancel_after_recovery_time() {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  // After end_time the full remaining balance is vested and owed to beneficiary.
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [mk_payout(ben_pkh, 100_000_000, ref)],
      extra_signatories: [locker_pkh],
      validity_range: finite_range(3_500, 3_600),
    }
  stream.spend(test_settings_policy, test_settings_token_name, Some(datum), Cancel, ref, tx)
}

test fail_cancel_after_recovery_without_beneficiary_payout() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      extra_signatories: [locker_pkh],
      validity_range: finite_range(3_500, 3_600),
    }
  stream.spend(test_settings_policy, test_settings_token_name, Some(datum), Cancel, ref, tx)
}

test fail_cancel_before_recovery_time() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      extra_signatories: [locker_pkh],
      validity_range: finite_range(2_500, 2_600),
    }
  stream.spend(test_settings_policy, test_settings_token_name, Some(datum), Cancel, ref, tx)
}

test fail_revoke_window_exceeds_max_validity() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: True,
      buyout_ask: None,
      buyout_deadline: None,
    }
  // test settings use max_validity_ms = 600_000
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [mk_payout(ben_pkh, 100_000_000, ref)],
      extra_signatories: [locker_pkh],
      validity_range: finite_range(1_000, 601_001),
    }
      |> with_settings(False)
  stream.spend(test_settings_policy, test_settings_token_name, Some(datum), Revoke, ref, tx)
}

test fail_claim_continuation_with_other_stake_credential() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: True,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [
        mk_stream_output(stream_addr(attacker_stake_hash), 50_000_000, datum),
      ],
      extra_signatories: [ben_pkh],
      validity_range: finite_range(1_500, 1_600),
    }
  stream.spend(test_settings_policy, test_settings_token_name, Some(datum), Claim, ref, tx)
}

test success_buyout_when_beneficiary_is_fee_collector() {
  let ref = mock_output_reference(0)
  let datum = collector_stream(100_000_000)
  // seller_net (98.5M) + fee (1.5M) must both reach the same credential
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 120_000_000, datum)],
      outputs: [
        mk_payout(test_fee_collector, 100_000_000, ref),
        mk_stream_output(
          stream_addr(treasury_stake_hash),
          120_000_000,
          collector_next(datum),
        ),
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

test fail_buyout_single_output_double_satisfies_seller_and_fee() fail {
  let ref = mock_output_reference(0)
  let datum = collector_stream(100_000_000)
  // Only seller_net is paid: the same output must not count as the fee too.
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 120_000_000, datum)],
      outputs: [
        mk_payout(test_fee_collector, 98_500_000, ref),
        mk_stream_output(
          stream_addr(treasury_stake_hash),
          120_000_000,
          collector_next(datum),
        ),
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


fn deadline_buyout_tx(ref: OutputReference, datum: StreamDatum, ub: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mk_stream_input(ref, 120_000_000, datum)],
    outputs: [
      mk_payout(ben_pkh, 98_500_000, ref),
      mk_payout(test_fee_collector, 1_500_000, ref),
      mk_stream_output(
        stream_addr(treasury_stake_hash),
        120_000_000,
        collector_next(datum),
      ),
    ],
    validity_range: finite_range(100, ub),
  }
    |> with_settings(False)
}

fn deadline_datum() -> StreamDatum {
  StreamDatum {
    schedule: base_schedule(120_000_000),
    revocable: False,
    buyout_ask: Some(100_000_000),
    buyout_deadline: Some(1_000),
  }
}

test success_buyout_before_deadline() {
  let ref = mock_output_reference(0)
  let datum = deadline_datum()
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    BuyoutStream { new_beneficiary: VerificationKey(buyer_pkh) },
    ref,
    deadline_buyout_tx(ref, datum, 1_000),
  )
}

test fail_buyout_after_deadline() fail {
  let ref = mock_output_reference(0)
  let datum = deadline_datum()
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    BuyoutStream { new_beneficiary: VerificationKey(buyer_pkh) },
    ref,
    deadline_buyout_tx(ref, datum, 1_001),
  )
}

test success_list_with_deadline_sets_datum() {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let listed =
    StreamDatum { ..datum, buyout_ask: Some(90_000_000), buyout_deadline: Some(5_000) }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [mk_stream_output(stream_addr(treasury_stake_hash), 100_000_000, listed)],
      extra_signatories: [ben_pkh],
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    ListForBuyout { ask_lovelace: 90_000_000, deadline: Some(5_000) },
    ref,
    tx,
  )
}


fn transfer_datum(ask: Option<Int>) -> StreamDatum {
  StreamDatum {
    schedule: base_schedule(100_000_000),
    revocable: False,
    buyout_ask: ask,
    buyout_deadline: None,
  }
}

fn transfer_tx(
  ref: OutputReference,
  datum: StreamDatum,
  next: StreamDatum,
  signer: ByteArray,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mk_stream_input(ref, 100_000_000, datum)],
    outputs: [mk_stream_output(stream_addr(treasury_stake_hash), 100_000_000, next)],
    extra_signatories: [signer],
  }
}

fn transferred(datum: StreamDatum, to: ByteArray) -> StreamDatum {
  StreamDatum {
    ..datum,
    schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(to) },
  }
}

test success_transfer_beneficiary_even_when_paused() {
  let ref = mock_output_reference(0)
  let datum = transfer_datum(None)
  let tx =
    transfer_tx(ref, datum, transferred(datum, buyer_pkh), ben_pkh)
      |> with_settings(True)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    TransferBeneficiary { new_beneficiary: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test fail_transfer_beneficiary_without_signature() fail {
  let ref = mock_output_reference(0)
  let datum = transfer_datum(None)
  let tx = transfer_tx(ref, datum, transferred(datum, buyer_pkh), buyer_pkh)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    TransferBeneficiary { new_beneficiary: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test fail_transfer_beneficiary_while_listed() fail {
  let ref = mock_output_reference(0)
  let datum = transfer_datum(Some(90_000_000))
  let tx = transfer_tx(ref, datum, transferred(datum, buyer_pkh), ben_pkh)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    TransferBeneficiary { new_beneficiary: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test fail_transfer_beneficiary_datum_mismatch() fail {
  let ref = mock_output_reference(0)
  let datum = transfer_datum(None)
  // continuation names a different beneficiary than the redeemer
  let tx = transfer_tx(ref, datum, transferred(datum, locker_pkh), ben_pkh)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    TransferBeneficiary { new_beneficiary: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test fail_transfer_beneficiary_to_same_credential() fail {
  let ref = mock_output_reference(0)
  let datum = transfer_datum(None)
  let tx = transfer_tx(ref, datum, datum, ben_pkh)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    TransferBeneficiary { new_beneficiary: VerificationKey(ben_pkh) },
    ref,
    tx,
  )
}


fn topup_datum(revocable: Bool, total: Int) -> StreamDatum {
  StreamDatum {
    schedule: base_schedule(total),
    revocable,
    buyout_ask: None,
    buyout_deadline: None,
  }
}

fn topup_tx(
  ref: OutputReference,
  datum: StreamDatum,
  out_lovelace: Int,
  added: Int,
  signer: ByteArray,
  lb: Int,
) -> Transaction {
  let next =
    StreamDatum {
      ..datum,
      schedule: VestingDatum {
        ..datum.schedule,
        vesting: [
          VestedAsset {
            policy: ada_policy_id,
            name: ada_asset_name,
            total: 100_000_000 + added,
          },
        ],
      },
    }
  Transaction {
    ..placeholder,
    inputs: [mk_stream_input(ref, 100_000_000, datum)],
    outputs: [
      mk_stream_output(stream_addr(treasury_stake_hash), out_lovelace, next),
    ],
    extra_signatories: [signer],
    validity_range: finite_range(lb, lb + 100),
  }
}

test success_topup_revocable_before_start() {
  let ref = mock_output_reference(0)
  let datum = topup_datum(True, 100_000_000)
  let tx = topup_tx(ref, datum, 130_000_000, 30_000_000, locker_pkh, 500)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    TopUp { added_lovelace: 30_000_000 },
    ref,
    tx,
  )
}

test fail_topup_revocable_after_start() fail {
  let ref = mock_output_reference(0)
  let datum = topup_datum(True, 100_000_000)
  let tx = topup_tx(ref, datum, 130_000_000, 30_000_000, locker_pkh, 1_500)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    TopUp { added_lovelace: 30_000_000 },
    ref,
    tx,
  )
}

test success_topup_irrevocable_before_start() {
  let ref = mock_output_reference(0)
  let datum = topup_datum(False, 100_000_000)
  let tx = topup_tx(ref, datum, 130_000_000, 30_000_000, locker_pkh, 500)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    TopUp { added_lovelace: 30_000_000 },
    ref,
    tx,
  )
}

test fail_topup_irrevocable_after_start() fail {
  let ref = mock_output_reference(0)
  let datum = topup_datum(False, 100_000_000)
  let tx = topup_tx(ref, datum, 130_000_000, 30_000_000, locker_pkh, 1_500)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    TopUp { added_lovelace: 30_000_000 },
    ref,
    tx,
  )
}

test fail_topup_underfunded_continuation() fail {
  let ref = mock_output_reference(0)
  let datum = topup_datum(True, 100_000_000)
  let tx = topup_tx(ref, datum, 110_000_000, 30_000_000, locker_pkh, 500)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    TopUp { added_lovelace: 30_000_000 },
    ref,
    tx,
  )
}

test fail_topup_without_locker_signature() fail {
  let ref = mock_output_reference(0)
  let datum = topup_datum(True, 100_000_000)
  let tx = topup_tx(ref, datum, 130_000_000, 30_000_000, ben_pkh, 500)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    TopUp { added_lovelace: 30_000_000 },
    ref,
    tx,
  )
}

test fail_topup_when_upper_bound_reaches_start() fail {
  let ref = mock_output_reference(0)
  let datum = topup_datum(True, 100_000_000)
  let tx = topup_tx(ref, datum, 130_000_000, 30_000_000, locker_pkh, 900)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    TopUp { added_lovelace: 30_000_000 },
    ref,
    tx,
  )
}

fn split_tx(
  ref: OutputReference,
  datum: StreamDatum,
  in_lovelace: Int,
  split_bps: Int,
  out_a_lovelace: Int,
  out_b_lovelace: Int,
) -> Transaction {
  let total = 100_000_000
  let ta = total * split_bps / 10_000
  let tb = total - ta
  let datum_a =
    StreamDatum {
      schedule: VestingDatum {
        ..datum.schedule,
        vesting: [
          VestedAsset {
            policy: ada_policy_id,
            name: ada_asset_name,
            total: ta,
          },
        ],
      },
      revocable: datum.revocable,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let datum_b =
    StreamDatum {
      schedule: VestingDatum {
        ..datum.schedule,
        vesting: [
          VestedAsset {
            policy: ada_policy_id,
            name: ada_asset_name,
            total: tb,
          },
        ],
      },
      revocable: datum.revocable,
      buyout_ask: None,
      buyout_deadline: None,
    }
  Transaction {
    ..placeholder,
    inputs: [mk_stream_input(ref, in_lovelace, datum)],
    outputs: [
      mk_stream_output(
        stream_addr(treasury_stake_hash),
        out_a_lovelace,
        datum_a,
      ),
      mk_stream_output(
        stream_addr(treasury_stake_hash),
        out_b_lovelace,
        datum_b,
      ),
    ],
    extra_signatories: [ben_pkh],
  }
}

test success_split_stream_25_75_preserves_stake_and_totals() {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx = split_tx(ref, datum, 80_000_000, 2_500, 20_000_000, 60_000_000)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    SplitStream { split_bps: 2_500 },
    ref,
    tx,
  )
}

test fail_split_stream_while_listed_for_buyout() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: Some(80_000_000),
      buyout_deadline: None,
    }
  let tx = split_tx(ref, datum, 100_000_000, 2_500, 25_000_000, 75_000_000)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    SplitStream { split_bps: 2_500 },
    ref,
    tx,
  )
}

test fail_split_stream_invalid_bps_bounds() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx = split_tx(ref, datum, 100_000_000, 500, 5_000_000, 95_000_000)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    SplitStream { split_bps: 500 },
    ref,
    tx,
  )
}

test fail_split_stream_underfunded_child() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx = split_tx(ref, datum, 100_000_000, 2_500, 25_000_000, 74_999_999)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    SplitStream { split_bps: 2_500 },
    ref,
    tx,
  )
}

fn accept_offer_tx(
  ref: OutputReference,
  datum: StreamDatum,
  next_datum: StreamDatum,
  seller_net: Int,
  fee: Int,
  signatories: List<ByteArray>,
  paused: Bool,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mk_stream_input(ref, 1_200_000_000, datum)],
    outputs: [
      mk_payout(ben_pkh, seller_net, ref),
      mk_payout(test_fee_collector, fee, ref),
      mk_stream_output(stream_addr(treasury_stake_hash), 1_200_000_000, next_datum),
    ],
    extra_signatories: signatories,
  }
    |> with_settings(paused)
}

test success_accept_offer_unlisted_stream() {
  let ref = mock_output_reference(0)
  let price = 1_000_000_000
  let fee = 3_000_000
  let seller_net = 997_000_000
  let datum =
    StreamDatum {
      schedule: base_schedule(1_200_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    accept_offer_tx(
      ref,
      datum,
      next_datum,
      seller_net,
      fee,
      [ben_pkh, buyer_pkh],
      False,
    )
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    AcceptOffer { price_lovelace: price, buyer: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test fail_accept_offer_without_buyer_signature() fail {
  let ref = mock_output_reference(0)
  let price = 1_000_000_000
  let datum =
    StreamDatum {
      schedule: base_schedule(1_200_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    accept_offer_tx(ref, datum, next_datum, 997_000_000, 3_000_000, [ben_pkh], False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    AcceptOffer { price_lovelace: price, buyer: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test fail_accept_offer_without_beneficiary_signature() fail {
  let ref = mock_output_reference(0)
  let price = 1_000_000_000
  let datum =
    StreamDatum {
      schedule: base_schedule(1_200_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    accept_offer_tx(ref, datum, next_datum, 997_000_000, 3_000_000, [buyer_pkh], False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    AcceptOffer { price_lovelace: price, buyer: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test fail_accept_offer_when_paused() fail {
  let ref = mock_output_reference(0)
  let price = 1_000_000_000
  let datum =
    StreamDatum {
      schedule: base_schedule(1_200_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    accept_offer_tx(
      ref,
      datum,
      next_datum,
      997_000_000,
      3_000_000,
      [ben_pkh, buyer_pkh],
      True,
    )
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    AcceptOffer { price_lovelace: price, buyer: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test fail_accept_offer_on_revocable_stream() fail {
  let ref = mock_output_reference(0)
  let price = 1_000_000_000
  let datum =
    StreamDatum {
      schedule: base_schedule(1_200_000_000),
      revocable: True,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..datum.schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: True,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    accept_offer_tx(
      ref,
      datum,
      next_datum,
      997_000_000,
      3_000_000,
      [ben_pkh, buyer_pkh],
      False,
    )
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    AcceptOffer { price_lovelace: price, buyer: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test fail_buyout_on_invalid_chronology_stream() fail {
  let ref = mock_output_reference(0)
  let base = base_schedule(1_200_000_000)
  let bad_schedule = VestingDatum { ..base, start_time: base.end_time }
  let datum =
    StreamDatum {
      schedule: bad_schedule,
      revocable: False,
      buyout_ask: Some(1_000_000_000),
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum { ..bad_schedule, beneficiary: VerificationKey(buyer_pkh) },
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    accept_offer_tx(ref, datum, next_datum, 997_000_000, 3_000_000, [], False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    BuyoutStream { new_beneficiary: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test fail_list_buyout_on_invalid_chronology_stream() fail {
  let ref = mock_output_reference(0)
  let base = base_schedule(1_200_000_000)
  let bad_schedule = VestingDatum { ..base, start_time: base.end_time }
  let datum =
    StreamDatum {
      schedule: bad_schedule,
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      ..datum,
      buyout_ask: Some(1_000_000_000),
      buyout_deadline: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 1_200_000_000, datum)],
      outputs: [
        mk_stream_output(stream_addr(treasury_stake_hash), 1_200_000_000, next_datum),
      ],
      extra_signatories: [ben_pkh],
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    ListForBuyout { ask_lovelace: 1_000_000_000, deadline: None },
    ref,
    tx,
  )
}


// ============================================================================
// Security Audit Hardening Tests (negative + edge cases)
// ============================================================================

test success_split_revocable_stream_for_milestone_confirmation() {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: True,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let base_tx = split_tx(ref, datum, 100_000_000, 2_500, 25_000_000, 75_000_000)
  let locker_split_tx = Transaction { ..base_tx, extra_signatories: [locker_pkh] }
  let split_ok =
    stream.spend(
      test_settings_policy,
      test_settings_token_name,
      Some(datum),
      SplitStream { split_bps: 2_500 },
      ref,
      locker_split_tx,
    )

  // Locker confirms only the 25% milestone child; 75% sibling stays revocable.
  let child_a_datum =
    StreamDatum {
      schedule: VestingDatum {
        ..datum.schedule,
        vesting: [
          VestedAsset {
            policy: ada_policy_id,
            name: ada_asset_name,
            total: 25_000_000,
          },
        ],
      },
      revocable: True,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let confirmed_a = StreamDatum { ..child_a_datum, revocable: False }
  let ref_a = mock_output_reference(10)
  let confirm_tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref_a, 25_000_000, child_a_datum)],
      outputs: [
        mk_stream_output(stream_addr(treasury_stake_hash), 25_000_000, confirmed_a),
      ],
      extra_signatories: [locker_pkh],
    }
  let confirm_ok =
    stream.spend(
      test_settings_policy,
      test_settings_token_name,
      Some(child_a_datum),
      ConfirmStream,
      ref_a,
      confirm_tx,
    )
  split_ok && confirm_ok
}

test fail_split_irrevocable_stream_by_locker_only() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let base_tx = split_tx(ref, datum, 100_000_000, 2_500, 25_000_000, 75_000_000)
  let tx = Transaction { ..base_tx, extra_signatories: [locker_pkh] }
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    SplitStream { split_bps: 2_500 },
    ref,
    tx,
  )
}

test fail_split_revocable_stream_by_outsider() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: True,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let base_tx = split_tx(ref, datum, 100_000_000, 2_500, 25_000_000, 75_000_000)
  let tx = Transaction { ..base_tx, extra_signatories: [buyer_pkh] }
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    SplitStream { split_bps: 2_500 },
    ref,
    tx,
  )
}

test fail_transfer_beneficiary_on_revocable_stream() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: True,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx = transfer_tx(ref, datum, transferred(datum, buyer_pkh), ben_pkh)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    TransferBeneficiary { new_beneficiary: VerificationKey(buyer_pkh) },
    ref,
    tx,
  )
}

test fail_revoke_on_irrevocable_stream() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [mk_payout(ben_pkh, 50_000_000, ref)],
      extra_signatories: [locker_pkh],
      validity_range: finite_range(1_400, 1_500),
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Revoke,
    ref,
    tx,
  )
}

test fail_revoke_underpaying_beneficiary() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: True,
      buyout_ask: None,
      buyout_deadline: None,
    }
  // At ub = 1_500 (50% vested), owed = 50_000_000 lovelace; paying 49_999_999 must fail.
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [mk_payout(ben_pkh, 49_999_999, ref)],
      extra_signatories: [locker_pkh],
      validity_range: finite_range(1_400, 1_500),
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Revoke,
    ref,
    tx,
  )
}

test success_revoke_overfunded_returns_excess_to_locker() {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: True,
      buyout_ask: None,
      buyout_deadline: None,
    }
  // UTxO holds 120M (> 100M total). At 50% vested, owed is capped at vested (50M),
  // so the 20M overfunding excess returns to the locker.
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 120_000_000, datum)],
      outputs: [mk_payout(ben_pkh, 50_000_000, ref)],
      extra_signatories: [locker_pkh],
      validity_range: finite_range(1_400, 1_500),
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Revoke,
    ref,
    tx,
  )
}

test success_cancel_overfunded_returns_excess_to_locker() {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  // UTxO holds 102M (> 100M total). Post-recovery, beneficiary gets 100M total
  // and locker recovers the 2M surplus.
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 102_000_000, datum)],
      outputs: [mk_payout(ben_pkh, 100_000_000, ref)],
      extra_signatories: [locker_pkh],
      validity_range: finite_range(3_500, 3_600),
    }
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Cancel,
    ref,
    tx,
  )
}

test fail_claim_without_beneficiary_signature() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [
        mk_stream_output(stream_addr(treasury_stake_hash), 50_000_000, datum),
      ],
      extra_signatories: [locker_pkh],
      validity_range: finite_range(1_500, 1_600),
    }
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Claim,
    ref,
    tx,
  )
}

test fail_claim_partial_draining_unvested() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  // At now = 1_500 (50% vested), 50_000_000 must remain; leaving 49_999_999 must fail.
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [
        mk_stream_output(stream_addr(treasury_stake_hash), 49_999_999, datum),
      ],
      extra_signatories: [ben_pkh],
      validity_range: finite_range(1_500, 1_600),
    }
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Claim,
    ref,
    tx,
  )
}

test fail_claim_multi_input_double_satisfaction() fail {
  let ref0 = mock_output_reference(0)
  let ref1 = mock_output_reference(1)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  // Two identical stream inputs (k = 2) with only 1 continuing output must fail.
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        mk_stream_input(ref0, 100_000_000, datum),
        mk_stream_input(ref1, 100_000_000, datum),
      ],
      outputs: [
        mk_stream_output(stream_addr(treasury_stake_hash), 50_000_000, datum),
      ],
      extra_signatories: [ben_pkh],
      validity_range: finite_range(1_500, 1_600),
    }
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Claim,
    ref0,
    tx,
  )
}

test fail_revoke_without_locker_signature() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: True,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [mk_payout(ben_pkh, 50_000_000, ref)],
      extra_signatories: [ben_pkh],
      validity_range: finite_range(1_400, 1_500),
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Revoke,
    ref,
    tx,
  )
}

test fail_revoke_multi_input_double_satisfaction() fail {
  let ref0 = mock_output_reference(0)
  let ref1 = mock_output_reference(1)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: True,
      buyout_ask: None,
      buyout_deadline: None,
    }
  // Only one payout tagged with ref0; validating ref1 must fail.
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        mk_stream_input(ref0, 100_000_000, datum),
        mk_stream_input(ref1, 100_000_000, datum),
      ],
      outputs: [mk_payout(ben_pkh, 50_000_000, ref0)],
      extra_signatories: [locker_pkh],
      validity_range: finite_range(1_400, 1_500),
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Revoke,
    ref1,
    tx,
  )
}

test fail_buyout_underpaying_fee_collector() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(1_200_000_000),
      revocable: False,
      buyout_ask: Some(1_000_000_000),
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum {
        ..datum.schedule,
        beneficiary: VerificationKey(buyer_pkh),
      },
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  // Required fee is 3_000_000; paying 2_999_999 must fail.
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 1_200_000_000, datum)],
      outputs: [
        mk_payout(ben_pkh, 997_000_000, ref),
        mk_payout(test_fee_collector, 2_999_999, ref),
        mk_stream_output(
          stream_addr(treasury_stake_hash),
          1_200_000_000,
          next_datum,
        ),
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

test fail_list_for_buyout_below_min_ask() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let listed = StreamDatum { ..datum, buyout_ask: Some(4_999_999) }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [
        mk_stream_output(stream_addr(treasury_stake_hash), 100_000_000, listed),
      ],
      extra_signatories: [ben_pkh],
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    ListForBuyout { ask_lovelace: 4_999_999, deadline: None },
    ref,
    tx,
  )
}

test fail_confirm_stream_without_locker_signature() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: True,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      ..datum,
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [
        mk_stream_output(
          stream_addr(treasury_stake_hash),
          100_000_000,
          next_datum,
        ),
      ],
      extra_signatories: [ben_pkh],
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

// ============================================================================
// Solvency, Fair-Value Ceiling & MutualEarlySettle (Dynamic Discounting) Tests
// ============================================================================

test fail_list_underfunded_fake_stream_on_chain() fail {
  let ref = mock_output_reference(0)
  // Schedule promises 100 ADA, but attacker only funded 10 ADA in the UTxO.
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let listed = StreamDatum { ..datum, buyout_ask: Some(8_000_000) }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 10_000_000, datum)],
      outputs: [
        mk_stream_output(stream_addr(treasury_stake_hash), 10_000_000, listed),
      ],
      extra_signatories: [ben_pkh],
      validity_range: finite_range(1_100, 1_200),
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    ListForBuyout { ask_lovelace: 8_000_000, deadline: None },
    ref,
    tx,
  )
}

test fail_buyout_underfunded_fake_stream_on_chain() fail {
  let ref = mock_output_reference(0)
  // Attacker crafted an already-listed datum claiming 100 ADA with only 10 ADA inside.
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: Some(8_000_000),
      buyout_deadline: None,
    }
  let next_datum =
    StreamDatum {
      schedule: VestingDatum {
        ..datum.schedule,
        beneficiary: VerificationKey(buyer_pkh),
      },
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 10_000_000, datum)],
      outputs: [
        mk_payout(ben_pkh, 6_500_000, ref),
        mk_payout(test_fee_collector, 1_500_000, ref),
        mk_stream_output(stream_addr(treasury_stake_hash), 10_000_000, next_datum),
      ],
      validity_range: finite_range(1_100, 1_200),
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

test fail_list_pure_ada_stream_above_locked_balance() fail {
  let ref = mock_output_reference(0)
  // After 50% claim at t=1500, UTxO holds 50 ADA; trying to ask 60 ADA must fail.
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let listed = StreamDatum { ..datum, buyout_ask: Some(60_000_000) }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 50_000_000, datum)],
      outputs: [
        mk_stream_output(stream_addr(treasury_stake_hash), 50_000_000, listed),
      ],
      extra_signatories: [ben_pkh],
      validity_range: finite_range(1_500, 1_600),
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    ListForBuyout { ask_lovelace: 60_000_000, deadline: None },
    ref,
    tx,
  )
}

test success_list_after_partial_claim_when_solvent_at_lower_bound() {
  let ref = mock_output_reference(0)
  // 100 ADA total; 50% claimed at t=1500 so 50 ADA remains; listed for 45 ADA at t=1500.
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let listed = StreamDatum { ..datum, buyout_ask: Some(45_000_000) }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 50_000_000, datum)],
      outputs: [
        mk_stream_output(stream_addr(treasury_stake_hash), 50_000_000, listed),
      ],
      extra_signatories: [ben_pkh],
      validity_range: finite_range(1_500, 1_600),
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    ListForBuyout { ask_lovelace: 45_000_000, deadline: None },
    ref,
    tx,
  )
}

test fail_list_already_matured_stream() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(100_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let listed = StreamDatum { ..datum, buyout_ask: Some(90_000_000) }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 100_000_000, datum)],
      outputs: [
        mk_stream_output(stream_addr(treasury_stake_hash), 100_000_000, listed),
      ],
      extra_signatories: [ben_pkh],
      validity_range: finite_range(2_000, 2_100),
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    ListForBuyout { ask_lovelace: 90_000_000, deadline: None },
    ref,
    tx,
  )
}

test success_mutual_early_settle_closes_utxo_and_collects_30_bps() {
  let ref = mock_output_reference(0)
  // 1,200 ADA locked confirmed stream settled early at 1,000 ADA:
  // Beneficiary receives 997 ADA, protocol receives 3 ADA (30 bps),
  // and Treasury unlocks 200 ADA discount directly without double capital!
  let datum =
    StreamDatum {
      schedule: base_schedule(1_200_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 1_200_000_000, datum)],
      outputs: [
        mk_payout(ben_pkh, 997_000_000, ref),
        mk_payout(test_fee_collector, 3_000_000, ref),
      ],
      extra_signatories: [locker_pkh, ben_pkh],
      validity_range: finite_range(1_200, 1_300),
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    MutualEarlySettle { settle_lovelace: 1_000_000_000 },
    ref,
    tx,
  )
}

test fail_mutual_early_settle_without_locker_signature() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(1_200_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 1_200_000_000, datum)],
      outputs: [
        mk_payout(ben_pkh, 997_000_000, ref),
        mk_payout(test_fee_collector, 3_000_000, ref),
      ],
      extra_signatories: [ben_pkh],
      validity_range: finite_range(1_200, 1_300),
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    MutualEarlySettle { settle_lovelace: 1_000_000_000 },
    ref,
    tx,
  )
}

test fail_mutual_early_settle_without_beneficiary_signature() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(1_200_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 1_200_000_000, datum)],
      outputs: [
        mk_payout(ben_pkh, 997_000_000, ref),
        mk_payout(test_fee_collector, 3_000_000, ref),
      ],
      extra_signatories: [locker_pkh],
      validity_range: finite_range(1_200, 1_300),
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    MutualEarlySettle { settle_lovelace: 1_000_000_000 },
    ref,
    tx,
  )
}

test fail_mutual_early_settle_skipping_protocol_fee() fail {
  let ref = mock_output_reference(0)
  let datum =
    StreamDatum {
      schedule: base_schedule(1_200_000_000),
      revocable: False,
      buyout_ask: None,
      buyout_deadline: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mk_stream_input(ref, 1_200_000_000, datum)],
      outputs: [mk_payout(ben_pkh, 1_000_000_000, ref)],
      extra_signatories: [locker_pkh, ben_pkh],
      validity_range: finite_range(1_200, 1_300),
    }
      |> with_settings(False)
  stream.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    MutualEarlySettle { settle_lovelace: 1_000_000_000 },
    ref,
    tx,
  )
}
