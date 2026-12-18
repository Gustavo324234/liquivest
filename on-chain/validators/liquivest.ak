use aiken/collection/list
use aiken/interval.{Finite}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{InlineDatum, Output, OutputReference, Transaction}
use contracts_library/authorization
use contracts_library/vesting/linear.{vested_quantity}
use contracts_library/vesting/types.{VestedAsset, VestingDatum}
use liquivest/rules.{
  beneficiary_address, expect_fee_split_payouts, expect_locker_savings,
  expect_single_continuation, expect_single_script_input,
  expect_single_vesting_asset, expect_unvested_solvency,
  is_clean_single_asset_value, owed_at_upper_bound, paid_to_address,
  validate_ask_terms,
}
use liquivest/types.{
  BuyoutStream, Cancel, CancelBuyout, Claim, ConfirmStream, ListForBuyout,
  MutualEarlySettle, Revoke, SplitStream, StreamDatum, StreamRedeemer,
  TransferBeneficiary,
} as liquivest_types
use protocol_settings.{min_fee_utxo_lovelace}

validator stream(settings_policy: PolicyId, settings_token_name: AssetName) {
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

    let asset = expect_single_vesting_asset(
      datum.schedule.vesting,
      own_input.value,
    )
    let ben_addr = beneficiary_address(
      datum.schedule.beneficiary,
      datum.beneficiary_stake,
    )

    when redeemer is {
      Claim -> {
        expect Finite(lb) = tx.validity_range.lower_bound.bound_type
        // Listed streams can only be claimed once fully vested.
        expect datum.buyout == None || lb >= datum.schedule.end_time
        expect
          authorization.is_authorized(
            datum.schedule.beneficiary,
            tx.extra_signatories,
            tx.withdrawals,
          )
        expect datum.schedule.start_time < datum.schedule.end_time

        if lb >= datum.schedule.end_time {
          True
        } else {
          let k = list.count(
            tx.inputs,
            fn(i) {
              i.output.address == own_input.address && i.output.datum == own_input.datum
            },
          )
          let continuations = list.filter(
            tx.outputs,
            fn(o) {
              o.address == own_input.address && o.datum == own_input.datum
            },
          )
          let required_rem = asset.total - vested_quantity(
            asset.total,
            datum.schedule.start_time,
            datum.schedule.end_time,
            lb,
          )
          let holds_full_remainder = fn(o: Output) {
            o.reference_script == None && is_clean_single_asset_value(
              o.value,
              asset,
            ) && assets.quantity_of(o.value, asset.policy, asset.name) >= required_rem
          }
          list.length(continuations) >= k && list.all(
            continuations,
            holds_full_remainder,
          )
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
        expect Finite(lb) = tx.validity_range.lower_bound.bound_type
        expect Finite(ub) = tx.validity_range.upper_bound.bound_type
        expect ub >= lb
        expect
          interval.is_entirely_after(
            tx.validity_range,
            datum.schedule.recovery_time,
          )

        let owed = owed_at_upper_bound(
          own_input.value,
          asset,
          datum.schedule,
          ub,
        )
        if owed > 0 {
          paid_to_address(
            tx.outputs,
            ben_addr,
            asset.policy,
            asset.name,
            own_ref,
          ) >= owed
        } else {
          True
        }
      }

      Revoke -> {
        expect datum.revocable
        let params = protocol_settings.read(
          tx,
          settings_policy,
          settings_token_name,
        )
        expect
          authorization.is_authorized(
            datum.schedule.locker,
            tx.extra_signatories,
            tx.withdrawals,
          )
        expect datum.schedule.start_time < datum.schedule.end_time
        expect Finite(lb) = tx.validity_range.lower_bound.bound_type
        expect Finite(ub) = tx.validity_range.upper_bound.bound_type
        expect ub >= lb && ub - lb <= params.max_validity_ms

        let owed = owed_at_upper_bound(
          own_input.value,
          asset,
          datum.schedule,
          ub,
        )
        if owed > 0 {
          paid_to_address(
            tx.outputs,
            ben_addr,
            asset.policy,
            asset.name,
            own_ref,
          ) >= owed
        } else {
          True
        }
      }

      ConfirmStream -> {
        expect datum.revocable
        expect datum.schedule.start_time < datum.schedule.end_time
        expect datum.schedule.end_time < datum.schedule.recovery_time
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
          StreamDatum { ..datum, revocable: False, buyout: None },
        )
        True
      }

      ListForBuyout { terms } -> {
        let params = protocol_settings.read(
          tx,
          settings_policy,
          settings_token_name,
        )
        expect !params.pause_protocol
        expect !datum.revocable
        expect datum.schedule.start_time < datum.schedule.end_time
        expect datum.schedule.end_time < datum.schedule.recovery_time
        expect
          authorization.is_authorized(
            datum.schedule.beneficiary,
            tx.extra_signatories,
            tx.withdrawals,
          )
        validate_ask_terms(
          terms.ask_policy,
          terms.ask_name,
          terms.ask_amount,
          params.buyout_fee_bps,
        )
        expect Finite(ub) = tx.validity_range.upper_bound.bound_type
        when tx.validity_range.lower_bound.bound_type is {
          Finite(lb) -> {
            expect lb <= ub
          }
          _ -> Void
        }
        expect ub <= datum.schedule.end_time
        when terms.deadline is {
          None -> Void
          Some(d) -> {
            expect d > 0 && d <= datum.schedule.end_time && ub <= d
            when tx.validity_range.lower_bound.bound_type is {
              Finite(lb) -> {
                expect lb < d
              }
              _ -> Void
            }
          }
        }
        let locked_qty = expect_unvested_solvency(
          tx,
          own_input,
          asset,
          datum.schedule,
        )
        if terms.ask_policy == asset.policy && terms.ask_name == asset.name {
          expect terms.ask_amount <= locked_qty
        } else {
          Void
        }
        expect_single_continuation(
          tx,
          own_ref,
          own_input,
          StreamDatum { ..datum, buyout: Some(terms) },
        )
        True
      }

      CancelBuyout -> {
        expect datum.buyout != None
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
          StreamDatum { ..datum, buyout: None },
        )
        True
      }

      BuyoutStream { new_beneficiary, new_beneficiary_stake } -> {
        let params = protocol_settings.read(
          tx,
          settings_policy,
          settings_token_name,
        )
        expect !params.pause_protocol
        expect !datum.revocable
        expect Some(terms) = datum.buyout
        expect datum.schedule.start_time < datum.schedule.end_time
        expect datum.schedule.end_time < datum.schedule.recovery_time
        expect _new_ben_addr = beneficiary_address(
          new_beneficiary,
          new_beneficiary_stake,
        )
        expect new_beneficiary != datum.schedule.beneficiary

        // Anti-sniping: upper bound must be finite and <= min(deadline, end_time).
        expect Finite(ub) = tx.validity_range.upper_bound.bound_type
        when tx.validity_range.lower_bound.bound_type is {
          Finite(lb) -> {
            expect lb <= ub
          }
          _ -> Void
        }
        expect ub <= datum.schedule.end_time
        when terms.deadline is {
          None -> Void
          Some(d) -> {
            expect d <= datum.schedule.end_time && ub <= d
          }
        }

        validate_ask_terms(
          terms.ask_policy,
          terms.ask_name,
          terms.ask_amount,
          params.buyout_fee_bps,
        )
        let locked_qty = expect_unvested_solvency(
          tx,
          own_input,
          asset,
          datum.schedule,
        )
        if terms.ask_policy == asset.policy && terms.ask_name == asset.name {
          expect terms.ask_amount <= locked_qty
        } else {
          Void
        }

        expect_fee_split_payouts(
          tx.outputs,
          own_ref,
          ben_addr,
          params.fee_collector,
          terms.ask_policy,
          terms.ask_name,
          terms.ask_amount,
          params.buyout_fee_bps,
        )

        expect_single_continuation(
          tx,
          own_ref,
          own_input,
          StreamDatum {
            schedule: VestingDatum {
              ..datum.schedule,
              beneficiary: new_beneficiary,
            },
            beneficiary_stake: new_beneficiary_stake,
            revocable: False,
            buyout: None,
          },
        )
        True
      }

      TransferBeneficiary { new_beneficiary, new_beneficiary_stake } -> {
        expect !datum.revocable
        expect datum.buyout == None
        expect datum.schedule.start_time < datum.schedule.end_time
        expect datum.schedule.end_time < datum.schedule.recovery_time
        expect _new_ben_addr = beneficiary_address(
          new_beneficiary,
          new_beneficiary_stake,
        )
        expect
          (new_beneficiary, new_beneficiary_stake) != (
            datum.schedule.beneficiary,
            datum.beneficiary_stake,
          )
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
            beneficiary_stake: new_beneficiary_stake,
          },
        )
        True
      }

      SplitStream { split_bps } -> {
        expect split_bps >= 1_000 && split_bps <= 9_000
        expect datum.buyout == None
        expect datum.schedule.start_time < datum.schedule.end_time
        expect datum.schedule.end_time < datum.schedule.recovery_time
        let authorized = if datum.revocable {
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

        expect_single_script_input(tx, own_ref, own_input)

        expect [out_a,
              out_b] = list.filter(
          tx.outputs,
          fn(o) {
            o.address.payment_credential == own_input.address.payment_credential
          },
        )
        expect
          out_a.address == own_input.address && out_b.address == own_input.address
        expect out_a.reference_script == None && out_b.reference_script == None

        let total_a = asset.total * split_bps / 10_000
        let total_b = asset.total - total_a
        expect total_a > 0 && total_b > 0

        let datum_a: Data = StreamDatum {
          schedule: VestingDatum {
            ..datum.schedule,
            vesting: [VestedAsset { ..asset, total: total_a }],
          },
          beneficiary_stake: datum.beneficiary_stake,
          revocable: datum.revocable,
          buyout: None,
        }
        let datum_b: Data = StreamDatum {
          schedule: VestingDatum {
            ..datum.schedule,
            vesting: [VestedAsset { ..asset, total: total_b }],
          },
          beneficiary_stake: datum.beneficiary_stake,
          revocable: datum.revocable,
          buyout: None,
        }
        expect out_a.datum == InlineDatum(datum_a)
        expect out_b.datum == InlineDatum(datum_b)

        let in_flat = assets.flatten(own_input.value)
        expect is_clean_single_asset_value(out_a.value, asset)
        expect is_clean_single_asset_value(out_b.value, asset)
        expect assets.lovelace_of(out_a.value) >= min_fee_utxo_lovelace
        expect assets.lovelace_of(out_b.value) >= min_fee_utxo_lovelace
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
      }

      MutualEarlySettle { settle_amount } -> {
        let params = protocol_settings.read(
          tx,
          settings_policy,
          settings_token_name,
        )
        expect !params.pause_protocol
        expect !datum.revocable
        expect datum.schedule.locker != datum.schedule.beneficiary
        expect datum.schedule.start_time < datum.schedule.end_time
        expect datum.schedule.end_time < datum.schedule.recovery_time

        expect_single_script_input(tx, own_ref, own_input)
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

        expect Finite(ub) = tx.validity_range.upper_bound.bound_type
        when tx.validity_range.lower_bound.bound_type is {
          Finite(lb) -> {
            expect lb <= ub
          }
          _ -> Void
        }
        expect ub <= datum.schedule.end_time

        validate_ask_terms(
          asset.policy,
          asset.name,
          settle_amount,
          params.buyout_fee_bps,
        )
        let locked_qty = expect_unvested_solvency(
          tx,
          own_input,
          asset,
          datum.schedule,
        )
        expect settle_amount <= locked_qty

        expect_fee_split_payouts(
          tx.outputs,
          own_ref,
          ben_addr,
          params.fee_collector,
          asset.policy,
          asset.name,
          settle_amount,
          params.buyout_fee_bps,
        )
        expect_locker_savings(
          tx.outputs,
          own_ref,
          datum.schedule.locker,
          params.fee_collector,
          asset.policy,
          asset.name,
          settle_amount,
          locked_qty,
          params.buyout_fee_bps,
        )
        True
      }
    }
  }

  else(_) {
    fail
  }
}
