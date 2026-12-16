//// Unit tests for `ListForBuyout`, `CancelBuyout`, `BuyoutStream`, and
//// `MutualEarlySettle` (`spec/liquivest.md` §8–§9).

use aiken/builtin
use cardano/address.{Inline, Script, VerificationKey}
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{Output, OutputReference, Transaction}
use contracts_library/vesting/types.{VestingDatum}
use liquivest
use liquivest/fixtures.{
  ada_schedule, attacker_stake_hash, base_tx, ben_pkh, ben_stake_hash, buyer_pkh,
  buyer_stake_hash, dao_multisig_hash, default_params, end_ms,
  fee_collector_hash, finite_interval, locker_pkh, lower_only_interval,
  mk_payout_output, mk_ref, mk_settings_ref_input, mk_stream_datum,
  mk_stream_input, mk_stream_output, script_hash, settings_policy_id,
  settings_token_name, start_ms, stream_address, treasury_stake_hash,
  usdm_asset_name, usdm_policy_id, usdm_schedule, vkey_address, with_withdrawal,
}
use liquivest/types.{
  BuyoutStream, BuyoutTerms, CancelBuyout, ListForBuyout, MutualEarlySettle,
  StreamDatum, StreamRedeemer,
} as liquivest_types
use protocol_settings.{LiquiVestParams}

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

// ------------------------------------------------------------------ ListForBuyout & CancelBuyout

// C14: ListForBuyout same-asset ADA ask with deadline <= end_time.
test c14_list_for_buyout_same_asset_ada() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    Some(Inline(VerificationKey(ben_stake_hash))),
    False,
    None,
  )
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 85_000_000,
    deadline: Some(end_ms),
  }
  let next_datum = StreamDatum { ..datum, buyout: Some(terms) }
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(100_000_000), next_datum)
  let tx = Transaction {
    ..base_tx([in_utxo], [cont], finite_interval(start_ms, end_ms), [ben_pkh]),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, ListForBuyout { terms }, ref, tx)
}

// C15: ListForBuyout cross-asset native-token (USDM) ask.
test c15_list_for_buyout_cross_asset_usdm() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    False,
    None,
  )
  let terms = BuyoutTerms {
    ask_policy: usdm_policy_id,
    ask_name: usdm_asset_name,
    ask_amount: 1_000,
    deadline: None,
  }
  let next_datum = StreamDatum { ..datum, buyout: Some(terms) }
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(100_000_000), next_datum)
  let tx = Transaction {
    ..base_tx([in_utxo], [cont], finite_interval(start_ms, end_ms), [ben_pkh]),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, ListForBuyout { terms }, ref, tx)
}

// C16: CancelBuyout succeeds without Settings (immune to pause).
test c16_cancel_buyout_without_settings() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 85_000_000,
    deadline: Some(end_ms),
  }
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    False,
    Some(terms),
  )
  let next_datum = StreamDatum { ..datum, buyout: None }
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(100_000_000), next_datum)
  let tx = base_tx([in_utxo], [cont], lower_only_interval(start_ms), [ben_pkh])
  run_spend(datum, CancelBuyout, ref, tx)
}

// R15: ListForBuyout while protocol is paused fails.
test r15_list_for_buyout_paused_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    False,
    None,
  )
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 85_000_000,
    deadline: Some(end_ms),
  }
  let next_datum = StreamDatum { ..datum, buyout: Some(terms) }
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(100_000_000), next_datum)
  let tx = Transaction {
    ..base_tx([in_utxo], [cont], lower_only_interval(start_ms), [ben_pkh]),
    reference_inputs: [mk_settings_ref_input(default_params(True))],
  }
  run_spend(datum, ListForBuyout { terms }, ref, tx)
}

// R16: ListForBuyout over-ceiling same-asset ask fails.
test r16_list_for_buyout_over_ceiling_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    False,
    None,
  )
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 100_000_001,
    deadline: Some(end_ms),
  }
  let next_datum = StreamDatum { ..datum, buyout: Some(terms) }
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(100_000_000), next_datum)
  let tx = Transaction {
    ..base_tx([in_utxo], [cont], finite_interval(start_ms, end_ms), [ben_pkh]),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, ListForBuyout { terms }, ref, tx)
}

// R16: ListForBuyout with deadline > end_time fails.
test r16_list_for_buyout_deadline_after_end_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    False,
    None,
  )
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 80_000_000,
    deadline: Some(end_ms + 1),
  }
  let next_datum = StreamDatum { ..datum, buyout: Some(terms) }
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(100_000_000), next_datum)
  let tx = Transaction {
    ..base_tx([in_utxo], [cont], finite_interval(start_ms, end_ms), [ben_pkh]),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, ListForBuyout { terms }, ref, tx)
}

// R17: CancelBuyout when unlisted fails.
test r17_cancel_buyout_unlisted_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    False,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(100_000_000), datum)
  let tx = base_tx([in_utxo], [cont], lower_only_interval(start_ms), [ben_pkh])
  run_spend(datum, CancelBuyout, ref, tx)
}

// ------------------------------------------------------------------ BuyoutStream

// C17: BuyoutStream in ADA with 1.5 ADA min-fee floor.
test c17_buyout_ada_min_fee_floor() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_stake = Some(Inline(VerificationKey(ben_stake_hash)))
  let ben_addr = vkey_address(ben_pkh, ben_stake)
  let col_addr = vkey_address(fee_collector_hash, None)
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 10_000_000,
    deadline: Some(end_ms),
  }
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      20_000_000,
    ),
    ben_stake,
    False,
    Some(terms),
  )
  let new_ben = VerificationKey(buyer_pkh)
  let new_stake = Some(Inline(VerificationKey(buyer_stake_hash)))
  let next_datum = StreamDatum {
    schedule: VestingDatum { ..datum.schedule, beneficiary: new_ben },
    beneficiary_stake: new_stake,
    revocable: False,
    buyout: None,
  }
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(20_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(20_000_000), next_datum)
  // 10_000_000 * 30 / 10_000 = 30_000 -> floor 1_500_000, seller_net = 8_500_000.
  let pay_ben = mk_payout_output(ben_addr, from_lovelace(8_500_000), ref)
  let pay_fee = mk_payout_output(col_addr, from_lovelace(1_500_000), ref)
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [cont, pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(
    datum,
    BuyoutStream { new_beneficiary: new_ben, new_beneficiary_stake: new_stake },
    ref,
    tx,
  )
}

// C18: BuyoutStream in ADA above floor with exact ceiling rounding.
test c18_buyout_ada_ceiling_rounding() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let ask = 1_000_000_001
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: ask,
    deadline: None,
  }
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      2_000_000_000,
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
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(2_000_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(2_000_000_000), next_datum)
  // ceil(1_000_000_001 * 30 / 10_000) = 3_000_001; seller_net = 997_000_000.
  let pay_ben = mk_payout_output(ben_addr, from_lovelace(997_000_000), ref)
  let pay_fee = mk_payout_output(col_addr, from_lovelace(3_000_001), ref)
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [cont, pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(
    datum,
    BuyoutStream { new_beneficiary: new_ben, new_beneficiary_stake: None },
    ref,
    tx,
  )
}

// C19: BuyoutStream in USDM with ceiling fee (1_001 * 30 bps -> ceil = 4, net = 997).
test c19_buyout_usdm_ceiling_fee() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let terms = BuyoutTerms {
    ask_policy: usdm_policy_id,
    ask_name: usdm_asset_name,
    ask_amount: 1_001,
    deadline: Some(end_ms),
  }
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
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
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(100_000_000), next_datum)
  let pay_ben = mk_payout_output(
    ben_addr,
    from_lovelace(1_500_000) |> add(usdm_policy_id, usdm_asset_name, 997),
    ref,
  )
  let pay_fee = mk_payout_output(
    col_addr,
    from_lovelace(1_500_000) |> add(usdm_policy_id, usdm_asset_name, 4),
    ref,
  )
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [cont, pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(
    datum,
    BuyoutStream { new_beneficiary: new_ben, new_beneficiary_stake: None },
    ref,
    tx,
  )
}

// C20: BuyoutStream with buyout_fee_bps == 0 needs no fee_collector output.
test c20_buyout_zero_fee_bps() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 10_000_000,
    deadline: None,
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
  let pay_ben = mk_payout_output(ben_addr, from_lovelace(10_000_000), ref)
  let zero_fee_params = LiquiVestParams {
    ..default_params(False),
    buyout_fee_bps: 0,
  }
  let tx = Transaction {
    ..base_tx([in_utxo], [cont, pay_ben], finite_interval(start_ms, end_ms), []),
    reference_inputs: [mk_settings_ref_input(zero_fee_params)],
  }
  run_spend(
    datum,
    BuyoutStream { new_beneficiary: new_ben, new_beneficiary_stake: None },
    ref,
    tx,
  )
}

// R19: BuyoutStream post-maturity sniping with retroactive lb and PositiveInfinity ub fails.
test r19_buyout_sniping_unbounded_ub_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 10_000_000,
    deadline: None,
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
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [cont, pay_ben, pay_fee],
      lower_only_interval(start_ms),
      [],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(
    datum,
    BuyoutStream { new_beneficiary: new_ben, new_beneficiary_stake: None },
    ref,
    tx,
  )
}

// R19: BuyoutStream post-maturity sniping with ub > end_time (even when lb < end_time) fails.
test r19_buyout_sniping_ub_after_end_time_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 10_000_000,
    deadline: None,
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
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [cont, pay_ben, pay_fee],
      finite_interval(start_ms, end_ms + 1),
      [],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(
    datum,
    BuyoutStream { new_beneficiary: new_ben, new_beneficiary_stake: None },
    ref,
    tx,
  )
}

// R20: BuyoutStream post-deadline execution (ub > deadline) fails.
test r20_buyout_post_deadline_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let deadline = start_ms + 500_000
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 10_000_000,
    deadline: Some(deadline),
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
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [cont, pay_ben, pay_fee],
      finite_interval(start_ms, deadline + 1),
      [],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(
    datum,
    BuyoutStream { new_beneficiary: new_ben, new_beneficiary_stake: None },
    ref,
    tx,
  )
}

// R21: BuyoutStream self-buyout fails.
test r21_buyout_self_buyout_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 10_000_000,
    deadline: None,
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
  let next_datum = StreamDatum { ..datum, buyout: None }
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(20_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(20_000_000), next_datum)
  let pay_ben = mk_payout_output(ben_addr, from_lovelace(8_500_000), ref)
  let pay_fee = mk_payout_output(col_addr, from_lovelace(1_500_000), ref)
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [cont, pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(
    datum,
    BuyoutStream {
      new_beneficiary: VerificationKey(ben_pkh),
      new_beneficiary_stake: None,
    },
    ref,
    tx,
  )
}

// R22: BuyoutStream short by 1 unit on ceiling fee (floor instead of ceil) fails.
test r22_buyout_short_by_one_ceiling_fee_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let terms = BuyoutTerms {
    ask_policy: usdm_policy_id,
    ask_name: usdm_asset_name,
    ask_amount: 1_001,
    deadline: None,
  }
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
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
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(100_000_000), next_datum)
  // Using floor (3) instead of ceil (4) must fail.
  let pay_ben = mk_payout_output(
    ben_addr,
    from_lovelace(1_500_000) |> add(usdm_policy_id, usdm_asset_name, 998),
    ref,
  )
  let pay_fee = mk_payout_output(
    col_addr,
    from_lovelace(1_500_000) |> add(usdm_policy_id, usdm_asset_name, 3),
    ref,
  )
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [cont, pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(
    datum,
    BuyoutStream { new_beneficiary: new_ben, new_beneficiary_stake: None },
    ref,
    tx,
  )
}

// R23: BuyoutStream paying to foreign stake key on beneficiary fails.
test r23_buyout_foreign_stake_key_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_stake = Some(Inline(VerificationKey(ben_stake_hash)))
  let bad_ben_addr = vkey_address(
    ben_pkh,
    Some(Inline(VerificationKey(attacker_stake_hash))),
  )
  let col_addr = vkey_address(fee_collector_hash, None)
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 10_000_000,
    deadline: Some(end_ms),
  }
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      20_000_000,
    ),
    ben_stake,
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
  let pay_ben = mk_payout_output(bad_ben_addr, from_lovelace(8_500_000), ref)
  let pay_fee = mk_payout_output(col_addr, from_lovelace(1_500_000), ref)
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [cont, pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(
    datum,
    BuyoutStream { new_beneficiary: new_ben, new_beneficiary_stake: None },
    ref,
    tx,
  )
}

// ------------------------------------------------------------------ MutualEarlySettle

// C25: MutualEarlySettle on pure-ADA stream.
test c25_mutual_early_settle_ada() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_stake = Some(Inline(VerificationKey(ben_stake_hash)))
  let ben_addr = vkey_address(ben_pkh, ben_stake)
  let col_addr = vkey_address(fee_collector_hash, None)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    ben_stake,
    False,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  // settle_amount = 80_000_000 -> raw_fee = 240_000 -> floor 1_500_000, seller_net = 78_500_000.
  let pay_ben = mk_payout_output(ben_addr, from_lovelace(78_500_000), ref)
  let pay_fee = mk_payout_output(col_addr, from_lovelace(1_500_000), ref)
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [locker_pkh, ben_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, MutualEarlySettle { settle_amount: 80_000_000 }, ref, tx)
}

// C26: MutualEarlySettle on USDM stream in same asset (8_500 USDM -> fee 26, net 8_474).
test c26_mutual_early_settle_usdm() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let datum = mk_stream_datum(
    usdm_schedule(VerificationKey(ben_pkh), VerificationKey(locker_pkh), 10_000),
    None,
    False,
    None,
  )
  let in_val = from_lovelace(2_000_000)
    |> add(usdm_policy_id, usdm_asset_name, 10_000)
  let in_utxo = mk_stream_input(ref, addr, in_val, datum)
  let pay_ben = mk_payout_output(
    ben_addr,
    from_lovelace(1_500_000) |> add(usdm_policy_id, usdm_asset_name, 8_474),
    ref,
  )
  let pay_fee = mk_payout_output(
    col_addr,
    from_lovelace(1_500_000) |> add(usdm_policy_id, usdm_asset_name, 26),
    ref,
  )
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [locker_pkh, ben_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, MutualEarlySettle { settle_amount: 8_500 }, ref, tx)
}

// C27: MutualEarlySettle with Native Multisig locker (withdraw-0) and key beneficiary.
test c27_mutual_early_settle_multisig_locker() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let locker_cred = Script(dao_multisig_hash)
  let datum = mk_stream_datum(
    ada_schedule(VerificationKey(ben_pkh), locker_cred, 100_000_000),
    None,
    False,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let pay_ben = mk_payout_output(ben_addr, from_lovelace(78_500_000), ref)
  let pay_fee = mk_payout_output(col_addr, from_lovelace(1_500_000), ref)
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [ben_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
    |> with_withdrawal(locker_cred)
  run_spend(datum, MutualEarlySettle { settle_amount: 80_000_000 }, ref, tx)
}

// C28: Self-collector coalesced payout in MutualEarlySettle.
test c28_mutual_early_settle_self_collector_coalesced() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    False,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let pay_both = mk_payout_output(ben_addr, from_lovelace(80_000_000), ref)
  let self_col_params = LiquiVestParams {
    ..default_params(False),
    fee_collector: ben_addr,
  }
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [pay_both],
      finite_interval(start_ms, end_ms),
      [locker_pkh, ben_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(self_col_params)],
  }
  run_spend(datum, MutualEarlySettle { settle_amount: 80_000_000 }, ref, tx)
}

// R29: MutualEarlySettle missing beneficiary signature fails.
test r29_mutual_early_settle_missing_beneficiary_sig_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    False,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let pay_ben = mk_payout_output(ben_addr, from_lovelace(78_500_000), ref)
  let pay_fee = mk_payout_output(col_addr, from_lovelace(1_500_000), ref)
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [locker_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, MutualEarlySettle { settle_amount: 80_000_000 }, ref, tx)
}

// R30: MutualEarlySettle cross-asset ADA fee-bypass on USDM stream fails.
test r30_mutual_early_settle_usdm_ada_bypass_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let datum = mk_stream_datum(
    usdm_schedule(VerificationKey(ben_pkh), VerificationKey(locker_pkh), 10_000),
    None,
    False,
    None,
  )
  let in_val = from_lovelace(10_000_000)
    |> add(usdm_policy_id, usdm_asset_name, 10_000)
  let in_utxo = mk_stream_input(ref, addr, in_val, datum)
  // Attacker tries to pay ADA instead of USDM.
  let pay_ben = mk_payout_output(ben_addr, from_lovelace(3_500_000), ref)
  let pay_fee = mk_payout_output(col_addr, from_lovelace(1_500_000), ref)
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [locker_pkh, ben_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, MutualEarlySettle { settle_amount: 8_500 }, ref, tx)
}

// R32: MutualEarlySettle with two script inputs in tx.inputs fails.
test r32_mutual_early_settle_double_script_input_fails() fail {
  let ref0 = mk_ref(0)
  let ref1 = mk_ref(1)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    False,
    None,
  )
  let in0 = mk_stream_input(ref0, addr, from_lovelace(100_000_000), datum)
  let in1 = mk_stream_input(ref1, addr, from_lovelace(100_000_000), datum)
  let pay_ben = mk_payout_output(ben_addr, from_lovelace(78_500_000), ref0)
  let pay_fee = mk_payout_output(col_addr, from_lovelace(1_500_000), ref0)
  let tx = Transaction {
    ..base_tx(
      [in0, in1],
      [pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [locker_pkh, ben_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, MutualEarlySettle { settle_amount: 80_000_000 }, ref0, tx)
}

// R33: MutualEarlySettle short by 1 unit on ceiling fee (USDM) fails.
test r33_mutual_early_settle_usdm_short_by_one_fee_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let datum = mk_stream_datum(
    usdm_schedule(VerificationKey(ben_pkh), VerificationKey(locker_pkh), 10_000),
    None,
    False,
    None,
  )
  let in_val = from_lovelace(2_000_000)
    |> add(usdm_policy_id, usdm_asset_name, 10_000)
  let in_utxo = mk_stream_input(ref, addr, in_val, datum)
  // ceil(8_500 * 30 / 10_000) = 26; paying 25 must fail.
  let pay_ben = mk_payout_output(
    ben_addr,
    from_lovelace(1_500_000) |> add(usdm_policy_id, usdm_asset_name, 8_475),
    ref,
  )
  let pay_fee = mk_payout_output(
    col_addr,
    from_lovelace(1_500_000) |> add(usdm_policy_id, usdm_asset_name, 25),
    ref,
  )
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [locker_pkh, ben_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, MutualEarlySettle { settle_amount: 8_500 }, ref, tx)
}

const spam_policy: ByteArray =
  #"99999999999999999999999999999999999999999999999999999999"

// R15b: ListForBuyout with unbounded upper_bound (or ub > end_time) fails.
test r15b_list_for_buyout_unbounded_or_past_end_ub_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    False,
    None,
  )
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 85_000_000,
    deadline: Some(end_ms),
  }
  let next_datum = StreamDatum { ..datum, buyout: Some(terms) }
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(100_000_000), next_datum)
  let tx = Transaction {
    ..base_tx([in_utxo], [cont], lower_only_interval(start_ms), [ben_pkh]),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, ListForBuyout { terms }, ref, tx)
}

// R18: BuyoutStream while protocol is paused fails.
test r18_buyout_while_paused_or_unlisted_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 10_000_000,
    deadline: Some(end_ms),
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
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [cont, pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(True))],
  }
  run_spend(
    datum,
    BuyoutStream { new_beneficiary: new_ben, new_beneficiary_stake: None },
    ref,
    tx,
  )
}

// R24: BuyoutStream with two script inputs in tx.inputs fails.
test r24_buyout_double_script_input_fails() fail {
  let ref0 = mk_ref(0)
  let ref1 = mk_ref(1)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 10_000_000,
    deadline: Some(end_ms),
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
  let in0 = mk_stream_input(ref0, addr, from_lovelace(20_000_000), datum)
  let in1 = mk_stream_input(ref1, addr, from_lovelace(20_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(20_000_000), next_datum)
  let pay_ben = mk_payout_output(ben_addr, from_lovelace(8_500_000), ref0)
  let pay_fee = mk_payout_output(col_addr, from_lovelace(1_500_000), ref0)
  let tx = Transaction {
    ..base_tx(
      [in0, in1],
      [cont, pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(
    datum,
    BuyoutStream { new_beneficiary: new_ben, new_beneficiary_stake: None },
    ref0,
    tx,
  )
}

// R31: MutualEarlySettle with settle_amount > locked_qty (or ub > end_time) fails.
test r31_mutual_early_settle_over_locked_or_past_end_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    False,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let pay_ben = mk_payout_output(ben_addr, from_lovelace(98_500_001), ref)
  let pay_fee = mk_payout_output(col_addr, from_lovelace(1_500_000), ref)
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [locker_pkh, ben_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, MutualEarlySettle { settle_amount: 100_000_001 }, ref, tx)
}

// R35: Legacy redeemer tag Constr 10 [] fails StreamRedeemer deserialization.
test r35_legacy_redeemer_tag_out_of_range_fails() fail {
  let legacy_data: Data = builtin.constr_data(10, [])
  expect _r: StreamRedeemer = legacy_data
  True
}

// R37: BuyoutStream payout with reference_script griefing fails.
test r37_payout_with_reference_script_griefing_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 10_000_000,
    deadline: Some(end_ms),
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
  let pay_ben = Output {
    ..mk_payout_output(ben_addr, from_lovelace(8_500_000), ref),
    reference_script: Some(script_hash),
  }
  let pay_fee = mk_payout_output(col_addr, from_lovelace(1_500_000), ref)
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [cont, pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(
    datum,
    BuyoutStream { new_beneficiary: new_ben, new_beneficiary_stake: None },
    ref,
    tx,
  )
}

// R37: BuyoutStream payout with attached spam token griefing fails.
test r37_payout_with_spam_token_griefing_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let col_addr = vkey_address(fee_collector_hash, None)
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 10_000_000,
    deadline: Some(end_ms),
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
  let pay_ben = mk_payout_output(
    ben_addr,
    from_lovelace(8_500_000) |> add(spam_policy, "SPAM", 1),
    ref,
  )
  let pay_fee = mk_payout_output(col_addr, from_lovelace(1_500_000), ref)
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [cont, pay_ben, pay_fee],
      finite_interval(start_ms, end_ms),
      [],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(
    datum,
    BuyoutStream { new_beneficiary: new_ben, new_beneficiary_stake: None },
    ref,
    tx,
  )
}
