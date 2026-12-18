//// Property-based transaction tests executed against `liquivest.stream.spend`
//// (`spec/liquivest.md` §10, P7–P10).

use aiken/fuzz
use cardano/address.{Inline, VerificationKey}
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{OutputReference, Transaction}
use contracts_library/vesting/types.{VestingDatum}
use liquivest
use liquivest/fixtures.{
  ada_schedule, attacker_stake_hash, base_tx, ben_pkh, ben_stake_hash, buyer_pkh,
  default_params, end_ms, fee_collector_hash, finite_interval, locker_pkh,
  lower_only_interval, mk_payout_output, mk_ref, mk_settings_ref_input,
  mk_stream_datum, mk_stream_input, mk_stream_output, settings_policy_id,
  settings_token_name, start_ms, stream_address, treasury_stake_hash,
  usdm_asset_name, usdm_policy_id, usdm_schedule, vkey_address,
}
use liquivest/rules.{compute_fee_split, min_ada_ask_lovelace}
use liquivest/types.{
  BuyoutStream, BuyoutTerms, Claim, ConfirmStream, MutualEarlySettle, Revoke,
  StreamDatum, StreamRedeemer,
} as liquivest_types
use protocol_settings.{LiquiVestParams, max_fee_bps}

fn run_spend(
  datum: StreamDatum,
  redeemer: StreamRedeemer,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  liquivest.stream.spend(
    settings_policy_id,
    settings_token_name,
    Some(datum),
    redeemer,
    own_ref,
    tx,
  )
}

// ------------------------------------------------------------------ P7

type BuyoutWindowCase {
  has_deadline: Bool,
  deadline_offset: Int,
  lb_offset: Int,
  ub_delta: Int,
}

fn buyout_valid_window_case() -> Fuzzer<BuyoutWindowCase> {
  fuzz.map4(
    fuzz.bool(),
    fuzz.int_between(100_000, 1_000_000),
    fuzz.int_between(0, 99_999),
    fuzz.int_between(0, 100_000),
    fn(has_deadline, deadline_offset, lb_offset, raw_delta) {
      let cap = if has_deadline {
        start_ms + deadline_offset
      } else {
        end_ms
      }
      let lb = start_ms + lb_offset
      let max_delta = cap - lb
      let ub_delta = if max_delta > 0 {
        raw_delta % ( max_delta + 1 )
      } else {
        0
      }
      BuyoutWindowCase { has_deadline, deadline_offset, lb_offset, ub_delta }
    },
  )
}

fn buyout_snipe_window_case() -> Fuzzer<BuyoutWindowCase> {
  fuzz.map4(
    fuzz.bool(),
    fuzz.int_between(100_000, 1_000_000),
    fuzz.int_between(0, 99_999),
    fuzz.int_between(1, 500_000),
    fn(has_deadline, deadline_offset, lb_offset, ub_delta) {
      BuyoutWindowCase { has_deadline, deadline_offset, lb_offset, ub_delta }
    },
  )
}

fn build_buyout_tx(
  c: BuyoutWindowCase,
  ub: Int,
) -> (StreamDatum, StreamRedeemer, OutputReference, Transaction) {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let deadline = if c.has_deadline {
    Some(start_ms + c.deadline_offset)
  } else {
    None
  }
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 10_000_000,
    deadline,
  }
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      20_000_000,
    ),
    None,
    False,
    Some(terms),
  )
  let new_ben = VerificationKey(buyer_pkh)
  let next_datum = StreamDatum {
    schedule: VestingDatum { ..datum.schedule, beneficiary: new_ben },
    beneficiary_stake: None,
    revocable: False,
    buyout: None,
  }
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(20_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(20_000_000), next_datum)
  let pay_ben = mk_payout_output(ben_addr, from_lovelace(8_500_000), ref)
  let pay_fee = mk_payout_output(col_addr, from_lovelace(1_500_000), ref)
  let lb = start_ms + c.lb_offset
  let tx = Transaction {
    ..base_tx([in_utxo], [cont, pay_ben, pay_fee], finite_interval(lb, ub), []),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  (
    datum,
    BuyoutStream { new_beneficiary: new_ben, new_beneficiary_stake: None },
    ref,
    tx,
  )
}

// P7 (accept): BuyoutStream succeeds whenever Finite(ub) <= min(deadline, end_time).
test p7_buyout_valid_upper_bound_accepted(c via buyout_valid_window_case()) {
  let lb = start_ms + c.lb_offset
  let ub = lb + c.ub_delta
  let (datum, redeemer, ref, tx) = build_buyout_tx(c, ub)
  run_spend(datum, redeemer, ref, tx)
}

// P7 (reject): BuyoutStream rejects 100% of cases where ub > min(deadline, end_time).
test p7_buyout_post_cap_sniping_rejected(c via buyout_snipe_window_case()) fail {
  let cap = if c.has_deadline {
    start_ms + c.deadline_offset
  } else {
    end_ms
  }
  let ub = cap + c.ub_delta
  let (datum, redeemer, ref, tx) = build_buyout_tx(c, ub)
  run_spend(datum, redeemer, ref, tx)
}

// ------------------------------------------------------------------ P8

type PayoutMutationCase {
  mutate_stake: Bool,
  ub_offset: Int,
}

fn payout_mutation_case() -> Fuzzer<PayoutMutationCase> {
  fuzz.map2(
    fuzz.bool(),
    fuzz.int_between(100_000, 900_000),
    fn(mutate_stake, ub_offset) {
      PayoutMutationCase { mutate_stake, ub_offset }
    },
  )
}

// P8: Mutating StakeCredential or InlineDatum(own_ref) on Revoke payout always fails.
test p8_revoke_payout_address_or_tag_mutation_rejected(
  c via payout_mutation_case(),
) fail {
  let ref = mk_ref(0)
  let wrong_ref = mk_ref(1)
  let addr = stream_address(treasury_stake_hash)
  let ben_stake = Some(Inline(VerificationKey(ben_stake_hash)))
  let bad_stake = Some(Inline(VerificationKey(attacker_stake_hash)))
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    ben_stake,
    True,
    None,
  )
  let ub = start_ms + c.ub_offset
  let lb = ub - 10_000
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let target_addr = if c.mutate_stake {
    vkey_address(ben_pkh, bad_stake)
  } else {
    vkey_address(ben_pkh, ben_stake)
  }
  let tag_ref = if c.mutate_stake {
    ref
  } else {
    wrong_ref
  }
  let payout = mk_payout_output(
    target_addr,
    from_lovelace(100_000_000),
    tag_ref,
  )
  let tx = Transaction {
    ..base_tx([in_utxo], [payout], finite_interval(lb, ub), [locker_pkh]),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, Revoke, ref, tx)
}

// ------------------------------------------------------------------ P9

type SettleCase {
  is_ada: Bool,
  fee_bps: Int,
  settle_amount: Int,
  short_fee: Bool,
}

fn settle_case() -> Fuzzer<SettleCase> {
  fuzz.map4(
    fuzz.bool(),
    fuzz.int_between(0, max_fee_bps),
    fuzz.int_between(2, 500_000_000),
    fuzz.bool(),
    fn(is_ada, fee_bps, raw_amount, short_fee) {
      let settle_amount = if is_ada && raw_amount < min_ada_ask_lovelace {
        min_ada_ask_lovelace + raw_amount
      } else {
        raw_amount
      }
      SettleCase { is_ada, fee_bps, settle_amount, short_fee }
    },
  )
}

fn build_settle_tx(
  c: SettleCase,
  ben_delta: Int,
  fee_delta: Int,
  savings_delta: Int,
) -> (StreamDatum, StreamRedeemer, OutputReference, Transaction) {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let total = c.settle_amount + 10_000_000
  let (fee, seller_net) = compute_fee_split(
    c.settle_amount,
    c.is_ada,
    c.fee_bps,
  )
  let (datum, in_val, pay_ben_val, pay_fee_val) = if c.is_ada {
    (
      mk_stream_datum(
        ada_schedule(
          VerificationKey(ben_pkh),
          VerificationKey(locker_pkh),
          total,
        ),
        None,
        False,
        None,
      ),
      from_lovelace(total),
      from_lovelace(seller_net + ben_delta),
      from_lovelace(fee + fee_delta),
    )
  } else {
    (
      mk_stream_datum(
        usdm_schedule(
          VerificationKey(ben_pkh),
          VerificationKey(locker_pkh),
          total,
        ),
        None,
        False,
        None,
      ),
      from_lovelace(2_000_000) |> add(usdm_policy_id, usdm_asset_name, total),
      from_lovelace(1_500_000)
        |> add(usdm_policy_id, usdm_asset_name, seller_net + ben_delta),
      from_lovelace(1_500_000)
        |> add(usdm_policy_id, usdm_asset_name, fee + fee_delta),
    )
  }
  let in_utxo = mk_stream_input(ref, addr, in_val, datum)
  // total = settle_amount + 10_000_000, so the locker savings are 10_000_000 units.
  let savings_val = if c.is_ada {
    from_lovelace(10_000_000 + savings_delta)
  } else {
    from_lovelace(1_500_000)
      |> add(usdm_policy_id, usdm_asset_name, 10_000_000 + savings_delta)
  }
  let locker_out = mk_payout_output(
    vkey_address(locker_pkh, None),
    savings_val,
    ref,
  )
  let outputs = if fee > 0 {
    [
      locker_out,
      mk_payout_output(ben_addr, pay_ben_val, ref),
      mk_payout_output(col_addr, pay_fee_val, ref),
    ]
  } else {
    [locker_out, mk_payout_output(ben_addr, pay_ben_val, ref)]
  }
  let params = LiquiVestParams {
    ..default_params(False),
    buyout_fee_bps: c.fee_bps,
  }
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      outputs,
      finite_interval(start_ms, end_ms),
      [locker_pkh, ben_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(params)],
  }
  (datum, MutualEarlySettle { settle_amount: c.settle_amount }, ref, tx)
}

// P9 (accept): Properly balanced MutualEarlySettle succeeds for all ADA and USDM cases.
test p9_mutual_early_settle_balanced_accepted(c via settle_case()) {
  let (datum, redeemer, ref, tx) = build_settle_tx(c, 0, 0, 0)
  run_spend(datum, redeemer, ref, tx)
}

// P9 (reject): Subtracting 1 unit from seller_net or fee fails 100% of the time.
test p9_mutual_early_settle_short_by_one_rejected(c via settle_case()) fail {
  let (fee, _) = compute_fee_split(c.settle_amount, c.is_ada, c.fee_bps)
  let (ben_delta, fee_delta) = if c.short_fee && fee > 0 {
    (0, -1)
  } else {
    (-1, 0)
  }
  let (datum, redeemer, ref, tx) = build_settle_tx(c, ben_delta, fee_delta, 0)
  run_spend(datum, redeemer, ref, tx)
}

// P11 (reject): Paying the locker one unit less than the unclaimed remainder always fails.
test p11_mutual_early_settle_locker_savings_short_by_one_rejected(
  c via settle_case(),
) fail {
  let (datum, redeemer, ref, tx) = build_settle_tx(c, 0, 0, -1)
  run_spend(datum, redeemer, ref, tx)
}

// ------------------------------------------------------------------ P10

type PauseImmunityCase {
  pause_protocol: Bool,
  total: Int,
}

fn pause_immunity_case() -> Fuzzer<PauseImmunityCase> {
  fuzz.map2(
    fuzz.bool(),
    fuzz.int_between(5_000_000, 1_000_000_000),
    fn(pause_protocol, total) { PauseImmunityCase { pause_protocol, total } },
  )
}

// P10: Core non-custodial operations (Claim, ConfirmStream, Revoke) are immune to pause_protocol.
test p10_core_operations_immune_to_pause(c via pause_immunity_case()) {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(VerificationKey(ben_pkh), VerificationKey(locker_pkh), c.total),
    None,
    True,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(c.total), datum)
  let settings_ref = mk_settings_ref_input(default_params(c.pause_protocol))

  // 1. Full Claim at end_ms (even with paused Settings ref attached).
  let claim_tx = Transaction {
    ..base_tx([in_utxo], [], lower_only_interval(end_ms), [ben_pkh]),
    reference_inputs: [settings_ref],
  }
  // 2. ConfirmStream (even with paused Settings ref attached).
  let confirmed_datum = StreamDatum { ..datum, revocable: False, buyout: None }
  let confirm_tx = Transaction {
    ..base_tx(
      [in_utxo],
      [mk_stream_output(addr, from_lovelace(c.total), confirmed_datum)],
      lower_only_interval(start_ms),
      [locker_pkh],
    ),
    reference_inputs: [settings_ref],
  }
  // 3. Pre-start Revoke (reads Settings for max_validity_ms, ignores pause_protocol).
  let revoke_tx = Transaction {
    ..base_tx(
      [in_utxo],
      [],
      finite_interval(start_ms - 10_000, start_ms),
      [locker_pkh],
    ),
    reference_inputs: [settings_ref],
  }
  and {
    run_spend(datum, Claim, ref, claim_tx),
    run_spend(datum, ConfirmStream, ref, confirm_tx),
    run_spend(datum, Revoke, ref, revoke_tx),
  }
}
