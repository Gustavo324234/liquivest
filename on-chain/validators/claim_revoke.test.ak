//// Unit tests for `Claim`, `Cancel`, `Revoke`, `ConfirmStream`, and
//// `TransferBeneficiary` (`spec/liquivest.md` §8–§9).

use aiken/interval.{Interval, IntervalBound, NegativeInfinity, PositiveInfinity}
use cardano/address.{Inline, Script, VerificationKey}
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{DatumHash, Input, Output, OutputReference, Transaction}
use contracts_library/vesting/types.{VestedAsset, VestingDatum}
use liquivest
use liquivest/fixtures.{
  ada_schedule, attacker_stake_hash, base_tx, ben_pkh, ben_stake_hash, buyer_pkh,
  buyer_stake_hash, dao_multisig_hash, default_params, end_ms, finite_interval,
  locker_pkh, lower_only_interval, mk_payout_output, mk_ref,
  mk_settings_ref_input, mk_stream_datum, mk_stream_input, mk_stream_output,
  recovery_ms, script_hash, settings_policy_id, settings_token_name, start_ms,
  stream_address, treasury_stake_hash, usdm_asset_name, usdm_policy_id,
  usdm_schedule, vkey_address, with_withdrawal,
}
use liquivest/types.{
  BuyoutTerms, Cancel, Claim, ConfirmStream, Revoke, StreamDatum, StreamRedeemer,
  TransferBeneficiary,
} as liquivest_types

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

const spam_policy: ByteArray =
  #"99999999999999999999999999999999999999999999999999999999"

// ------------------------------------------------------------------ Claim

// C3: Pure-ADA partial Claim without Settings reference input.
test c3_claim_pure_ada_partial() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    Some(Inline(VerificationKey(ben_stake_hash))),
    True,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  // At 1_500_000 ms (50% vested), required remainder is 50_000_000 lovelace.
  let cont = mk_stream_output(addr, from_lovelace(50_000_000), datum)
  let tx = base_tx([in_utxo], [cont], lower_only_interval(1_500_000), [ben_pkh])
  run_spend(datum, Claim, ref, tx)
}

// C4: Native-token (USDM) partial Claim preserving min-ADA and unvested tokens.
test c4_claim_native_token_partial() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    usdm_schedule(VerificationKey(ben_pkh), VerificationKey(locker_pkh), 1_000),
    Some(Inline(VerificationKey(ben_stake_hash))),
    False,
    None,
  )
  let in_val = from_lovelace(2_000_000)
    |> add(usdm_policy_id, usdm_asset_name, 1_000)
  let cont_val = from_lovelace(2_000_000)
    |> add(usdm_policy_id, usdm_asset_name, 500)
  let in_utxo = mk_stream_input(ref, addr, in_val, datum)
  let cont = mk_stream_output(addr, cont_val, datum)
  let tx = base_tx([in_utxo], [cont], lower_only_interval(1_500_000), [ben_pkh])
  run_spend(datum, Claim, ref, tx)
}

// C5: Full Claim at/after maturity succeeds even when listed and Settings omitted.
test c5_claim_full_at_maturity_even_when_listed() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 80_000_000,
    deadline: Some(end_ms),
  }
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    Some(Inline(VerificationKey(ben_stake_hash))),
    False,
    Some(terms),
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let tx = base_tx([in_utxo], [], lower_only_interval(end_ms), [ben_pkh])
  run_spend(datum, Claim, ref, tx)
}

// C6: Same-instance batched partial Claim (k = 2 inputs -> >= 2 clean continuations).
test c6_claim_same_instance_batched_partial() {
  let ref0 = mk_ref(0)
  let ref1 = mk_ref(1)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    True,
    None,
  )
  let in0 = mk_stream_input(ref0, addr, from_lovelace(100_000_000), datum)
  let in1 = mk_stream_input(ref1, addr, from_lovelace(100_000_000), datum)
  let cont0 = mk_stream_output(addr, from_lovelace(50_000_000), datum)
  let cont1 = mk_stream_output(addr, from_lovelace(50_000_000), datum)
  let tx = base_tx(
    [in0, in1],
    [cont0, cont1],
    lower_only_interval(1_500_000),
    [ben_pkh],
  )
  run_spend(datum, Claim, ref0, tx) && run_spend(datum, Claim, ref1, tx)
}

// C7: Multisig beneficiary Claim via withdraw-0.
test c7_claim_multisig_beneficiary_withdraw_zero() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_cred = Script(dao_multisig_hash)
  let datum = mk_stream_datum(
    ada_schedule(ben_cred, VerificationKey(locker_pkh), 100_000_000),
    None,
    False,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let tx = base_tx([in_utxo], [], lower_only_interval(end_ms), [])
    |> with_withdrawal(ben_cred)
  run_spend(datum, Claim, ref, tx)
}

// R3: Empty or multi-asset vesting bundle is rejected.
test r3_reject_multi_asset_vesting_bundle() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let schedule = VestingDatum {
    beneficiary: VerificationKey(ben_pkh),
    locker: VerificationKey(locker_pkh),
    vesting: [
      VestedAsset { policy: "", name: "", total: 50_000_000 },
      VestedAsset { policy: usdm_policy_id, name: usdm_asset_name, total: 100 },
    ],
    start_time: start_ms,
    end_time: end_ms,
    recovery_time: recovery_ms,
  }
  let datum = mk_stream_datum(schedule, None, False, None)
  let in_val = from_lovelace(50_000_000)
    |> add(usdm_policy_id, usdm_asset_name, 100)
  let in_utxo = mk_stream_input(ref, addr, in_val, datum)
  let tx = base_tx([in_utxo], [], lower_only_interval(end_ms), [ben_pkh])
  run_spend(datum, Claim, ref, tx)
}

// R4: Non-inline datum (DatumHash) is rejected.
test r4_reject_datum_hash_input() fail {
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
  let in_utxo = Input {
    output_reference: ref,
    output: Output {
      address: addr,
      value: from_lovelace(100_000_000),
      datum: DatumHash(script_hash),
      reference_script: None,
    },
  }
  let tx = base_tx([in_utxo], [], lower_only_interval(end_ms), [ben_pkh])
  run_spend(datum, Claim, ref, tx)
}

// R5: Claim without beneficiary authorization fails.
test r5_claim_without_beneficiary_auth_fails() fail {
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
  let tx = base_tx([in_utxo], [], lower_only_interval(end_ms), [locker_pkh])
  run_spend(datum, Claim, ref, tx)
}

// R5: Claim without Finite(lb) fails.
test r5_claim_without_finite_lb_fails() fail {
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
  let unbounded = Interval {
    lower_bound: IntervalBound {
      bound_type: NegativeInfinity,
      is_inclusive: False,
    },
    upper_bound: IntervalBound {
      bound_type: PositiveInfinity,
      is_inclusive: False,
    },
  }
  let tx = base_tx([in_utxo], [], unbounded, [ben_pkh])
  run_spend(datum, Claim, ref, tx)
}

// R6: Partial Claim under-preserving unvested remainder by 1 lovelace fails.
test r6_claim_short_by_one_lovelace_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    True,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(49_999_999), datum)
  let tx = base_tx([in_utxo], [cont], lower_only_interval(1_500_000), [ben_pkh])
  run_spend(datum, Claim, ref, tx)
}

// R7: Partial Claim while listed before maturity fails.
test r7_claim_while_listed_before_maturity_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let terms = BuyoutTerms {
    ask_policy: "",
    ask_name: "",
    ask_amount: 80_000_000,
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
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(50_000_000), datum)
  let tx = base_tx([in_utxo], [cont], lower_only_interval(1_500_000), [ben_pkh])
  run_spend(datum, Claim, ref, tx)
}

// R8: Partial Claim merging k = 2 identical inputs into 1 continuation fails.
test r8_claim_merge_two_identical_inputs_fails() fail {
  let ref0 = mk_ref(0)
  let ref1 = mk_ref(1)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    True,
    None,
  )
  let in0 = mk_stream_input(ref0, addr, from_lovelace(100_000_000), datum)
  let in1 = mk_stream_input(ref1, addr, from_lovelace(100_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(50_000_000), datum)
  let tx = base_tx(
    [in0, in1],
    [cont],
    lower_only_interval(1_500_000),
    [ben_pkh],
  )
  run_spend(datum, Claim, ref0, tx)
}

// R8: Partial Claim attaching reference_script or spam token fails.
test r8_claim_continuation_spam_token_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    True,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let spam_val = from_lovelace(50_000_000) |> add(spam_policy, "SPAM", 1)
  let cont = mk_stream_output(addr, spam_val, datum)
  let tx = base_tx([in_utxo], [cont], lower_only_interval(1_500_000), [ben_pkh])
  run_spend(datum, Claim, ref, tx)
}

// ------------------------------------------------------------------ Cancel

// C8: Cancel post-recovery with push settlement to exact beneficiary_address.
test c8_cancel_post_recovery_pushes_owed() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_stake = Some(Inline(VerificationKey(ben_stake_hash)))
  let ben_addr = vkey_address(ben_pkh, ben_stake)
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
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(102_000_000), datum)
  let payout = mk_payout_output(ben_addr, from_lovelace(100_000_000), ref)
  let tx = base_tx(
    [in_utxo],
    [payout],
    finite_interval(recovery_ms + 1, recovery_ms + 10_000),
    [locker_pkh],
  )
  run_spend(datum, Cancel, ref, tx)
}

// C9: Cancel post-recovery when zero owed (only companion min-ADA left).
test c9_cancel_post_recovery_zero_owed() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    usdm_schedule(VerificationKey(ben_pkh), VerificationKey(locker_pkh), 1_000),
    None,
    False,
    None,
  )
  // Beneficiary already claimed all 1_000 USDM; only 2 ADA min-UTxO remains.
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(2_000_000), datum)
  let tx = base_tx(
    [in_utxo],
    [],
    finite_interval(recovery_ms + 1, recovery_ms + 10_000),
    [locker_pkh],
  )
  run_spend(datum, Cancel, ref, tx)
}

// R9: Cancel straddling recovery_time (inclusive lb == recovery_time) fails.
test r9_cancel_at_exact_recovery_time_inclusive_fails() fail {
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
  let payout = mk_payout_output(ben_addr, from_lovelace(100_000_000), ref)
  let tx = base_tx(
    [in_utxo],
    [payout],
    finite_interval(recovery_ms, recovery_ms + 10_000),
    [locker_pkh],
  )
  run_spend(datum, Cancel, ref, tx)
}

// R10: Cancel missing InlineDatum(own_ref) or wrong stake credential fails.
test r10_cancel_wrong_stake_credential_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_stake = Some(Inline(VerificationKey(ben_stake_hash)))
  let bad_addr = vkey_address(
    ben_pkh,
    Some(Inline(VerificationKey(attacker_stake_hash))),
  )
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
  let payout = mk_payout_output(bad_addr, from_lovelace(100_000_000), ref)
  let tx = base_tx(
    [in_utxo],
    [payout],
    finite_interval(recovery_ms + 1, recovery_ms + 10_000),
    [locker_pkh],
  )
  run_spend(datum, Cancel, ref, tx)
}

// ------------------------------------------------------------------ Revoke

// C10: Revoke pre-start (zero accrued) needs no payout output.
test c10_revoke_pre_start_zero_accrued() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    True,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [],
      finite_interval(start_ms - 10_000, start_ms),
      [locker_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, Revoke, ref, tx)
}

// C11: Revoke mid-stream fair clawback on USDM stream.
test c11_revoke_mid_stream_usdm() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_stake = Some(Inline(VerificationKey(ben_stake_hash)))
  let ben_addr = vkey_address(ben_pkh, ben_stake)
  let datum = mk_stream_datum(
    usdm_schedule(VerificationKey(ben_pkh), VerificationKey(locker_pkh), 1_000),
    ben_stake,
    True,
    None,
  )
  let in_val = from_lovelace(2_000_000)
    |> add(usdm_policy_id, usdm_asset_name, 1_000)
  let in_utxo = mk_stream_input(ref, addr, in_val, datum)
  // At ub = 1_500_000 (50% vested), owed = 500 USDM.
  let pay_val = from_lovelace(1_500_000)
    |> add(usdm_policy_id, usdm_asset_name, 500)
  let payout = mk_payout_output(ben_addr, pay_val, ref)
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [payout],
      finite_interval(1_400_000, 1_500_000),
      [locker_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, Revoke, ref, tx)
}

// C12: Revoke succeeds even while pause_protocol == True.
test c12_revoke_succeeds_while_protocol_paused() {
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
    True,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let payout = mk_payout_output(ben_addr, from_lovelace(50_000_000), ref)
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [payout],
      finite_interval(1_400_000, 1_500_000),
      [locker_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(True))],
  }
  run_spend(datum, Revoke, ref, tx)
}

// C29: Partial Claim (40%) followed by Revoke at 60% pushes only incremental 20%.
test c29_revoke_after_partial_claim_pushes_incremental() {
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
    True,
    None,
  )
  // 40% already claimed -> 60_000_000 lovelace left in UTxO.
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(60_000_000), datum)
  // At ub = 1_600_000 (60% vested), unvested = 40_000_000, owed = 60M - 40M = 20M.
  let payout = mk_payout_output(ben_addr, from_lovelace(20_000_000), ref)
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [payout],
      finite_interval(1_550_000, 1_600_000),
      [locker_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, Revoke, ref, tx)
}

// R1: Revoke without Settings reference input fails.
test r1_revoke_missing_settings_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    True,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let tx = base_tx(
    [in_utxo],
    [],
    finite_interval(start_ms - 10_000, start_ms),
    [locker_pkh],
  )
  run_spend(datum, Revoke, ref, tx)
}

// R11: Revoke on irrevocable stream fails.
test r11_revoke_irrevocable_stream_fails() fail {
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
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [],
      finite_interval(start_ms - 10_000, start_ms),
      [locker_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, Revoke, ref, tx)
}

// R12: Revoke with validity window exceeding max_validity_ms fails.
test r12_revoke_wide_validity_window_fails() fail {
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
    True,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let payout = mk_payout_output(ben_addr, from_lovelace(70_000_000), ref)
  // Window is 600_001 ms > 600_000 max_validity_ms.
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [payout],
      finite_interval(1_099_999, 1_700_000),
      [locker_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, Revoke, ref, tx)
}

// R13: Revoke with foreign stake-key injection fails.
test r13_revoke_foreign_stake_key_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_stake = Some(Inline(VerificationKey(ben_stake_hash)))
  let bad_addr = vkey_address(
    ben_pkh,
    Some(Inline(VerificationKey(attacker_stake_hash))),
  )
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
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let payout = mk_payout_output(bad_addr, from_lovelace(50_000_000), ref)
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [payout],
      finite_interval(1_400_000, 1_500_000),
      [locker_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, Revoke, ref, tx)
}

// R13: Revoke with wrong InlineDatum tag (double-satisfaction attempt) fails.
test r13_revoke_wrong_inline_datum_tag_fails() fail {
  let ref = mk_ref(0)
  let other_ref = mk_ref(1)
  let addr = stream_address(treasury_stake_hash)
  let ben_addr = vkey_address(ben_pkh, None)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    True,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let payout = mk_payout_output(ben_addr, from_lovelace(50_000_000), other_ref)
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [payout],
      finite_interval(1_400_000, 1_500_000),
      [locker_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, Revoke, ref, tx)
}

// ------------------------------------------------------------------ ConfirmStream

// C13: ConfirmStream transitions revocable True -> False without Settings.
test c13_confirm_stream_succeeds() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    Some(Inline(VerificationKey(ben_stake_hash))),
    True,
    None,
  )
  let next_datum = StreamDatum { ..datum, revocable: False, buyout: None }
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(100_000_000), next_datum)
  let tx = base_tx(
    [in_utxo],
    [cont],
    lower_only_interval(start_ms),
    [locker_pkh],
  )
  run_spend(datum, ConfirmStream, ref, tx)
}

// R14: ConfirmStream on already irrevocable stream fails.
test r14_confirm_already_irrevocable_fails() fail {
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
  let tx = base_tx(
    [in_utxo],
    [cont],
    lower_only_interval(start_ms),
    [locker_pkh],
  )
  run_spend(datum, ConfirmStream, ref, tx)
}

// R34: ConfirmStream draining 1 lovelace from continuation fails.
test r34_confirm_stream_value_drain_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    True,
    None,
  )
  let next_datum = StreamDatum { ..datum, revocable: False, buyout: None }
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(99_999_999), next_datum)
  let tx = base_tx(
    [in_utxo],
    [cont],
    lower_only_interval(start_ms),
    [locker_pkh],
  )
  run_spend(datum, ConfirmStream, ref, tx)
}

// ------------------------------------------------------------------ TransferBeneficiary

// C21: TransferBeneficiary rotates payment and stake credential without Settings.
test c21_transfer_beneficiary_with_stake_rotation() {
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
  let new_ben = VerificationKey(buyer_pkh)
  let new_stake = Some(Inline(VerificationKey(buyer_stake_hash)))
  let next_datum = StreamDatum {
    ..datum,
    schedule: VestingDatum { ..datum.schedule, beneficiary: new_ben },
    beneficiary_stake: new_stake,
  }
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(100_000_000), next_datum)
  let tx = base_tx([in_utxo], [cont], lower_only_interval(start_ms), [ben_pkh])
  run_spend(
    datum,
    TransferBeneficiary {
      new_beneficiary: new_ben,
      new_beneficiary_stake: new_stake,
    },
    ref,
    tx,
  )
}

// R25: TransferBeneficiary to identical (beneficiary, stake) fails.
test r25_transfer_beneficiary_noop_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let ben_stake = Some(Inline(VerificationKey(ben_stake_hash)))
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
  let cont = mk_stream_output(addr, from_lovelace(100_000_000), datum)
  let tx = base_tx([in_utxo], [cont], lower_only_interval(start_ms), [ben_pkh])
  run_spend(
    datum,
    TransferBeneficiary {
      new_beneficiary: VerificationKey(ben_pkh),
      new_beneficiary_stake: ben_stake,
    },
    ref,
    tx,
  )
}

// R25: TransferBeneficiary on revocable stream fails.
test r25_transfer_beneficiary_revocable_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    ada_schedule(
      VerificationKey(ben_pkh),
      VerificationKey(locker_pkh),
      100_000_000,
    ),
    None,
    True,
    None,
  )
  let new_ben = VerificationKey(buyer_pkh)
  let next_datum = StreamDatum {
    ..datum,
    schedule: VestingDatum { ..datum.schedule, beneficiary: new_ben },
  }
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let cont = mk_stream_output(addr, from_lovelace(100_000_000), next_datum)
  let tx = base_tx([in_utxo], [cont], lower_only_interval(start_ms), [ben_pkh])
  run_spend(
    datum,
    TransferBeneficiary {
      new_beneficiary: new_ben,
      new_beneficiary_stake: None,
    },
    ref,
    tx,
  )
}

// R37: Revoke payout with reference_script griefing fails.
test r37_payout_with_reference_script_griefing_fails() fail {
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
    True,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let payout = Output {
    ..mk_payout_output(ben_addr, from_lovelace(50_000_000), ref),
    reference_script: Some(script_hash),
  }
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [payout],
      finite_interval(1_400_000, 1_500_000),
      [locker_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, Revoke, ref, tx)
}

// R37: Revoke payout with attached spam token griefing fails.
test r37_payout_with_spam_token_griefing_fails() fail {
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
    True,
    None,
  )
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let payout = mk_payout_output(
    ben_addr,
    from_lovelace(50_000_000) |> add(spam_policy, "SPAM", 1),
    ref,
  )
  let tx = Transaction {
    ..base_tx(
      [in_utxo],
      [payout],
      finite_interval(1_400_000, 1_500_000),
      [locker_pkh],
    ),
    reference_inputs: [mk_settings_ref_input(default_params(False))],
  }
  run_spend(datum, Revoke, ref, tx)
}
