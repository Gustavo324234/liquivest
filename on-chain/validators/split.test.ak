//// Unit tests for `SplitStream` (`spec/liquivest.md` §8–§9, C22–C24, R26–R28).

use cardano/address.{Inline, VerificationKey}
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{Output, OutputReference, Transaction}
use contracts_library/vesting/types.{VestedAsset, VestingDatum}
use liquivest
use liquivest/fixtures.{
  ada_schedule, base_tx, ben_pkh, ben_stake_hash, end_ms, locker_pkh,
  lower_only_interval, mk_ref, mk_stream_datum, mk_stream_input,
  mk_stream_output, script_hash, settings_policy_id, settings_token_name,
  start_ms, stream_address, treasury_stake_hash, usdm_asset_name, usdm_policy_id,
  usdm_schedule,
}
use liquivest/types.{BuyoutTerms,
  SplitStream, StreamDatum, StreamRedeemer} as liquivest_types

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

// C22: SplitStream on irrevocable pure-ADA stream (25% / 75%).
test c22_split_stream_irrevocable_ada() {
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
  let datum_a = StreamDatum {
    ..datum,
    schedule: VestingDatum {
      ..datum.schedule,
      vesting: [VestedAsset { policy: "", name: "", total: 25_000_000 }],
    },
  }
  let datum_b = StreamDatum {
    ..datum,
    schedule: VestingDatum {
      ..datum.schedule,
      vesting: [VestedAsset { policy: "", name: "", total: 75_000_000 }],
    },
  }
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let out_a = mk_stream_output(addr, from_lovelace(25_000_000), datum_a)
  let out_b = mk_stream_output(addr, from_lovelace(75_000_000), datum_b)
  let tx = base_tx(
    [in_utxo],
    [out_a, out_b],
    lower_only_interval(start_ms),
    [ben_pkh],
  )
  run_spend(datum, SplitStream { split_bps: 2_500 }, ref, tx)
}

// C23: SplitStream on native-token (USDM) stream with exact 333 + 667 == 1_000 conservation.
test c23_split_stream_usdm() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    usdm_schedule(VerificationKey(ben_pkh), VerificationKey(locker_pkh), 1_000),
    None,
    False,
    None,
  )
  let datum_a = StreamDatum {
    ..datum,
    schedule: VestingDatum {
      ..datum.schedule,
      vesting: [
        VestedAsset {
          policy: usdm_policy_id,
          name: usdm_asset_name,
          total: 333,
        },
      ],
    },
  }
  let datum_b = StreamDatum {
    ..datum,
    schedule: VestingDatum {
      ..datum.schedule,
      vesting: [
        VestedAsset {
          policy: usdm_policy_id,
          name: usdm_asset_name,
          total: 667,
        },
      ],
    },
  }
  let in_val = from_lovelace(4_000_000)
    |> add(usdm_policy_id, usdm_asset_name, 1_000)
  let val_a = from_lovelace(1_500_000)
    |> add(usdm_policy_id, usdm_asset_name, 333)
  let val_b = from_lovelace(2_666_800)
    |> add(usdm_policy_id, usdm_asset_name, 667)
  let in_utxo = mk_stream_input(ref, addr, in_val, datum)
  let out_a = mk_stream_output(addr, val_a, datum_a)
  let out_b = mk_stream_output(addr, val_b, datum_b)
  let tx = base_tx(
    [in_utxo],
    [out_a, out_b],
    lower_only_interval(start_ms),
    [ben_pkh],
  )
  run_spend(datum, SplitStream { split_bps: 3_333 }, ref, tx)
}

// C24: SplitStream by locker on revocable stream preserves revocable = True.
test c24_split_stream_by_locker_revocable() {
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
  let datum_a = StreamDatum {
    ..datum,
    schedule: VestingDatum {
      ..datum.schedule,
      vesting: [VestedAsset { policy: "", name: "", total: 50_000_000 }],
    },
  }
  let datum_b = StreamDatum {
    ..datum,
    schedule: VestingDatum {
      ..datum.schedule,
      vesting: [VestedAsset { policy: "", name: "", total: 50_000_000 }],
    },
  }
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let out_a = mk_stream_output(addr, from_lovelace(50_000_000), datum_a)
  let out_b = mk_stream_output(addr, from_lovelace(50_000_000), datum_b)
  let tx = base_tx(
    [in_utxo],
    [out_a, out_b],
    lower_only_interval(start_ms),
    [locker_pkh],
  )
  run_spend(datum, SplitStream { split_bps: 5_000 }, ref, tx)
}

// R26: SplitStream out-of-bounds split_bps (< 1_000) fails.
test r26_split_stream_below_min_bps_fails() fail {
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
  let tx = base_tx([in_utxo], [], lower_only_interval(start_ms), [ben_pkh])
  run_spend(datum, SplitStream { split_bps: 999 }, ref, tx)
}

// R26: SplitStream on listed stream fails.
test r26_split_stream_listed_fails() fail {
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
  let tx = base_tx([in_utxo], [], lower_only_interval(start_ms), [ben_pkh])
  run_spend(datum, SplitStream { split_bps: 5_000 }, ref, tx)
}

// R27: SplitStream by locker on irrevocable stream fails.
test r27_split_stream_locker_on_irrevocable_fails() fail {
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
  let datum_a = StreamDatum {
    ..datum,
    schedule: VestingDatum {
      ..datum.schedule,
      vesting: [VestedAsset { policy: "", name: "", total: 50_000_000 }],
    },
  }
  let datum_b = datum_a
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let out_a = mk_stream_output(addr, from_lovelace(50_000_000), datum_a)
  let out_b = mk_stream_output(addr, from_lovelace(50_000_000), datum_b)
  let tx = base_tx(
    [in_utxo],
    [out_a, out_b],
    lower_only_interval(start_ms),
    [locker_pkh],
  )
  run_spend(datum, SplitStream { split_bps: 5_000 }, ref, tx)
}

// R28: SplitStream injecting spam token into child output fails.
test r28_split_stream_token_spam_fails() fail {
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
  let datum_a = StreamDatum {
    ..datum,
    schedule: VestingDatum {
      ..datum.schedule,
      vesting: [VestedAsset { policy: "", name: "", total: 50_000_000 }],
    },
  }
  let datum_b = datum_a
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let out_a = mk_stream_output(
    addr,
    from_lovelace(50_000_000) |> add(spam_policy, "SPAM", 1),
    datum_a,
  )
  let out_b = mk_stream_output(addr, from_lovelace(50_000_000), datum_b)
  let tx = base_tx(
    [in_utxo],
    [out_a, out_b],
    lower_only_interval(start_ms),
    [ben_pkh],
  )
  run_spend(datum, SplitStream { split_bps: 5_000 }, ref, tx)
}

// R28: SplitStream attaching reference_script to child output fails.
test r28_split_stream_reference_script_bloat_fails() fail {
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
  let datum_a = StreamDatum {
    ..datum,
    schedule: VestingDatum {
      ..datum.schedule,
      vesting: [VestedAsset { policy: "", name: "", total: 50_000_000 }],
    },
  }
  let datum_b = datum_a
  let in_utxo = mk_stream_input(ref, addr, from_lovelace(100_000_000), datum)
  let out_a = Output {
    ..mk_stream_output(addr, from_lovelace(50_000_000), datum_a),
    reference_script: Some(script_hash),
  }
  let out_b = mk_stream_output(addr, from_lovelace(50_000_000), datum_b)
  let tx = base_tx(
    [in_utxo],
    [out_a, out_b],
    lower_only_interval(start_ms),
    [ben_pkh],
  )
  run_spend(datum, SplitStream { split_bps: 5_000 }, ref, tx)
}

// C23b: SplitStream on small remaining token balance where min_a == 0 succeeds cleanly.
test c23b_split_stream_small_token_remainder_zero_min_a_succeeds() {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    usdm_schedule(VerificationKey(ben_pkh), VerificationKey(locker_pkh), 100),
    None,
    False,
    None,
  )
  let datum_a = StreamDatum {
    ..datum,
    schedule: VestingDatum {
      ..datum.schedule,
      vesting: [
        VestedAsset { policy: usdm_policy_id, name: usdm_asset_name, total: 10 },
      ],
    },
  }
  let datum_b = StreamDatum {
    ..datum,
    schedule: VestingDatum {
      ..datum.schedule,
      vesting: [
        VestedAsset { policy: usdm_policy_id, name: usdm_asset_name, total: 90 },
      ],
    },
  }
  // 5 USDM remaining after partial claims; split_bps = 1_000 -> min_a = 0, min_b = 5.
  let in_val = from_lovelace(4_000_000)
    |> add(usdm_policy_id, usdm_asset_name, 5)
  let val_a = from_lovelace(1_500_000)
  let val_b = from_lovelace(3_600_000)
    |> add(usdm_policy_id, usdm_asset_name, 5)
  let in_utxo = mk_stream_input(ref, addr, in_val, datum)
  let out_a = mk_stream_output(addr, val_a, datum_a)
  let out_b = mk_stream_output(addr, val_b, datum_b)
  let tx = base_tx(
    [in_utxo],
    [out_a, out_b],
    lower_only_interval(start_ms),
    [ben_pkh],
  )
  run_spend(datum, SplitStream { split_bps: 1_000 }, ref, tx)
}

// R36: SplitStream when min_a == 0 rejects substituting a foreign spam token.
test r36_split_stream_zero_min_a_spam_substitution_fails() fail {
  let ref = mk_ref(0)
  let addr = stream_address(treasury_stake_hash)
  let datum = mk_stream_datum(
    usdm_schedule(VerificationKey(ben_pkh), VerificationKey(locker_pkh), 100),
    None,
    False,
    None,
  )
  let datum_a = StreamDatum {
    ..datum,
    schedule: VestingDatum {
      ..datum.schedule,
      vesting: [
        VestedAsset { policy: usdm_policy_id, name: usdm_asset_name, total: 10 },
      ],
    },
  }
  let datum_b = StreamDatum {
    ..datum,
    schedule: VestingDatum {
      ..datum.schedule,
      vesting: [
        VestedAsset { policy: usdm_policy_id, name: usdm_asset_name, total: 90 },
      ],
    },
  }
  let in_val = from_lovelace(4_000_000)
    |> add(usdm_policy_id, usdm_asset_name, 5)
  // Attacker injects a foreign SPAM token into out_a while keeping flatten length == 2.
  let val_a = from_lovelace(1_500_000) |> add(spam_policy, "SPAM", 1)
  let val_b = from_lovelace(3_600_000)
    |> add(usdm_policy_id, usdm_asset_name, 5)
  let in_utxo = mk_stream_input(ref, addr, in_val, datum)
  let out_a = mk_stream_output(addr, val_a, datum_a)
  let out_b = mk_stream_output(addr, val_b, datum_b)
  let tx = base_tx(
    [in_utxo],
    [out_a, out_b],
    lower_only_interval(start_ms),
    [ben_pkh],
  )
  run_spend(datum, SplitStream { split_bps: 1_000 }, ref, tx)
}
