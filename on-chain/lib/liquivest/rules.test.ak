//// Property-based tests for pure accounting and fee-split rules
//// (`spec/liquivest.md` §10, P1–P6).

use aiken/fuzz
use cardano/address.{VerificationKey}
use cardano/assets.{ada_asset_name, ada_policy_id, add, from_lovelace}
use contracts_library/vesting/linear.{vested_quantity}
use contracts_library/vesting/types.{VestedAsset, VestingDatum}
use liquivest/fixtures.{ben_pkh, locker_pkh, usdm_asset_name, usdm_policy_id}
use liquivest/rules.{
  compute_fee_split, min_ada_ask_lovelace, owed_at_upper_bound,
}
use protocol_settings.{max_fee_bps, min_fee_utxo_lovelace}

// ------------------------------------------------------------------ P1

type FeeSplitCase {
  amount: Int,
  is_ada: Bool,
  fee_bps: Int,
}

fn fee_split_case() -> Fuzzer<FeeSplitCase> {
  fuzz.map3(
    fuzz.bool(),
    fuzz.either(fuzz.constant(0), fuzz.int_between(1, max_fee_bps)),
    fuzz.int_between(2, 10_000_000_000_000),
    fn(is_ada, fee_bps, raw_amount) {
      let amount = if is_ada {
        if raw_amount < min_ada_ask_lovelace {
          min_ada_ask_lovelace + raw_amount
        } else {
          raw_amount
        }
      } else {
        raw_amount
      }
      FeeSplitCase { amount, is_ada, fee_bps }
    },
  )
}

// P1: Fee split conservation, ceiling exactness, and floor bounds.
test p1_fee_split_conservation_and_ceiling_bounds(c via fee_split_case()) {
  let (fee, seller_net) = compute_fee_split(c.amount, c.is_ada, c.fee_bps)
  let conserved = fee + seller_net == c.amount
  if c.fee_bps == 0 {
    conserved && fee == 0 && seller_net == c.amount
  } else if c.is_ada {
    let floor_ok = fee >= min_fee_utxo_lovelace && seller_net >= min_fee_utxo_lovelace
    let ceil_ok = fee * 10_000 >= c.amount * c.fee_bps
    let tight_ok = fee == min_fee_utxo_lovelace || ( fee - 1 ) * 10_000 < c.amount * c.fee_bps
    conserved && floor_ok && ceil_ok && tight_ok
  } else {
    let floor_ok = fee >= 1 && seller_net >= 1
    let ceil_ok = fee * 10_000 >= c.amount * c.fee_bps
    let tight_ok = fee == 1 || ( fee - 1 ) * 10_000 < c.amount * c.fee_bps
    conserved && floor_ok && ceil_ok && tight_ok
  }
}

// ------------------------------------------------------------------ P2

type FeeMonotonicityCase {
  is_ada: Bool,
  amount_1: Int,
  delta_amount: Int,
  bps_1: Int,
  delta_bps: Int,
}

fn fee_monotonicity_case() -> Fuzzer<FeeMonotonicityCase> {
  fuzz.map5(
    fuzz.bool(),
    fuzz.int_between(2, 5_000_000_000_000),
    fuzz.int_between(0, 5_000_000_000_000),
    fuzz.int_between(0, max_fee_bps),
    fuzz.int_between(0, max_fee_bps),
    fn(is_ada, raw_a1, delta_amount, bps_1, raw_delta_bps) {
      let amount_1 = if is_ada && raw_a1 < min_ada_ask_lovelace {
        min_ada_ask_lovelace + raw_a1
      } else {
        raw_a1
      }
      let delta_bps = if bps_1 + raw_delta_bps > max_fee_bps {
        max_fee_bps - bps_1
      } else {
        raw_delta_bps
      }
      FeeMonotonicityCase { is_ada, amount_1, delta_amount, bps_1, delta_bps }
    },
  )
}

// P2: Fee monotonicity in amount and fee_bps.
test p2_fee_monotonicity_in_amount_and_bps(c via fee_monotonicity_case()) {
  let amount_2 = c.amount_1 + c.delta_amount
  let bps_2 = c.bps_1 + c.delta_bps
  let (fee_1, _) = compute_fee_split(c.amount_1, c.is_ada, c.bps_1)
  let (fee_2, _) = compute_fee_split(amount_2, c.is_ada, bps_2)
  fee_1 <= fee_2
}

// ------------------------------------------------------------------ P3

type VestingMonoCase {
  total: Int,
  start_time: Int,
  duration: Int,
  t_1: Int,
  delta_t: Int,
}

fn vesting_mono_case() -> Fuzzer<VestingMonoCase> {
  fuzz.map5(
    fuzz.int_between(1, 10_000_000_000_000),
    fuzz.int_between(1_000, 10_000_000),
    fuzz.int_between(1, 10_000_000),
    fuzz.int_between(0, 25_000_000),
    fuzz.int_between(0, 10_000_000),
    fn(total, start_time, duration, t_1, delta_t) {
      VestingMonoCase { total, start_time, duration, t_1, delta_t }
    },
  )
}

// P3: Linear vesting monotonicity and boundary exactness.
test p3_linear_vesting_monotonicity_and_boundaries(c via vesting_mono_case()) {
  let end_time = c.start_time + c.duration
  let t_2 = c.t_1 + c.delta_t
  let v1 = vested_quantity(c.total, c.start_time, end_time, c.t_1)
  let v2 = vested_quantity(c.total, c.start_time, end_time, t_2)
  let v_before = vested_quantity(c.total, c.start_time, end_time, c.start_time)
  let v_after = vested_quantity(c.total, c.start_time, end_time, end_time)
  and {
    0 <= v1,
    v1 <= v2,
    v2 <= c.total,
    v_before == 0,
    v_after == c.total,
  }
}

// ------------------------------------------------------------------ P4

type SequentialClaimCase {
  total: Int,
  start_time: Int,
  duration: Int,
  offset_1: Int,
  offset_2: Int,
}

fn sequential_claim_case() -> Fuzzer<SequentialClaimCase> {
  fuzz.map5(
    fuzz.int_between(1, 10_000_000_000_000),
    fuzz.int_between(1_000, 10_000_000),
    fuzz.int_between(3, 10_000_000),
    fuzz.int_between(1, 9_999_998),
    fuzz.int_between(1, 9_999_999),
    fn(total, start_time, duration, raw_o1, raw_o2) {
      let o1 = raw_o1 % ( duration - 2 ) + 1
      let o2 = o1 + raw_o2 % ( duration - 1 - o1 ) + 1
      SequentialClaimCase {
        total,
        start_time,
        duration,
        offset_1: o1,
        offset_2: o2,
      }
    },
  )
}

// P4: Sequential partial claims invariance and non-inflation.
test p4_sequential_partial_claims_non_inflation(c via sequential_claim_case()) {
  let end_time = c.start_time + c.duration
  let t_1 = c.start_time + c.offset_1
  let t_2 = c.start_time + c.offset_2
  let v1 = vested_quantity(c.total, c.start_time, end_time, t_1)
  let v2 = vested_quantity(c.total, c.start_time, end_time, t_2)
  let rem_1 = c.total - v1
  let rem_2 = c.total - v2
  let claimed_1 = c.total - rem_1
  let claimed_2 = rem_1 - rem_2
  claimed_1 + claimed_2 == v2 && claimed_1 >= 0 && claimed_2 >= 0
}

// ------------------------------------------------------------------ P5

type OwedCase {
  total: Int,
  start_time: Int,
  duration: Int,
  t_claim: Int,
  ub: Int,
  surplus: Int,
  is_ada: Bool,
}

fn owed_case() -> Fuzzer<OwedCase> {
  fuzz.map6(
    fuzz.int_between(1, 10_000_000_000),
    fuzz.int_between(1_000, 1_000_000),
    fuzz.int_between(10, 1_000_000),
    fuzz.int_between(0, 1_500_000),
    fuzz.int_between(0, 500_000),
    fuzz.bool(),
    fn(total, start_time, duration, raw_t_claim, delta_ub, is_ada) {
      let t_claim = start_time + raw_t_claim % ( duration + 100 )
      let ub = t_claim + delta_ub
      OwedCase {
        total,
        start_time,
        duration,
        t_claim,
        ub,
        surplus: 2_000_000,
        is_ada,
      }
    },
  )
}

// P5: owed_at_upper_bound accounting identity after arbitrary partial claims.
test p5_owed_at_upper_bound_after_partial_claims(c via owed_case()) {
  let end_time = c.start_time + c.duration
  let v_claim = vested_quantity(c.total, c.start_time, end_time, c.t_claim)
  let v_ub = vested_quantity(c.total, c.start_time, end_time, c.ub)
  let in_qty = c.total - v_claim + c.surplus
  let (asset, utxo_value) = if c.is_ada {
    (
      VestedAsset {
        policy: ada_policy_id,
        name: ada_asset_name,
        total: c.total,
      },
      from_lovelace(in_qty),
    )
  } else {
    (
      VestedAsset {
        policy: usdm_policy_id,
        name: usdm_asset_name,
        total: c.total,
      },
      from_lovelace(2_000_000)
        |> add(usdm_policy_id, usdm_asset_name, in_qty),
    )
  }
  let schedule = VestingDatum {
    beneficiary: VerificationKey(ben_pkh),
    locker: VerificationKey(locker_pkh),
    vesting: [asset],
    start_time: c.start_time,
    end_time,
    recovery_time: end_time + 1_000_000,
  }
  let owed = owed_at_upper_bound(utxo_value, asset, schedule, c.ub)
  // Because surplus is capped at vested(ub), owed never exceeds vested(ub)
  // and when surplus == 0 it equals exact incremental unpaid vesting.
  let utxo_exact = if c.is_ada {
    from_lovelace(c.total - v_claim)
  } else {
    from_lovelace(2_000_000)
      |> add(usdm_policy_id, usdm_asset_name, c.total - v_claim)
  }
  let owed_exact = owed_at_upper_bound(utxo_exact, asset, schedule, c.ub)
  and {
    owed_exact == v_ub - v_claim,
    owed <= v_ub,
    owed >= owed_exact,
  }
}

// ------------------------------------------------------------------ P6

type SplitMathCase {
  total: Int,
  extra_qty: Int,
  split_bps: Int,
  start_time: Int,
  duration: Int,
  t: Int,
}

fn split_math_case() -> Fuzzer<SplitMathCase> {
  fuzz.map6(
    fuzz.int_between(10, 10_000_000_000_000),
    fuzz.int_between(0, 1_000_000_000),
    fuzz.int_between(1_000, 9_000),
    fuzz.int_between(1_000, 1_000_000),
    fuzz.int_between(1, 1_000_000),
    fuzz.int_between(0, 2_500_000),
    fn(total, extra_qty, split_bps, start_time, duration, t) {
      SplitMathCase { total, extra_qty, split_bps, start_time, duration, t }
    },
  )
}

// P6: SplitStream exact additive total, locked balance conservation, and <= 1 unit vesting drift.
test p6_split_additive_conservation_and_vesting_drift(c via split_math_case()) {
  let end_time = c.start_time + c.duration
  let in_qty = c.total + c.extra_qty
  let total_a = c.total * c.split_bps / 10_000
  let total_b = c.total - total_a
  let min_a = in_qty * c.split_bps / 10_000
  let min_b = in_qty - min_a
  let v_parent = vested_quantity(c.total, c.start_time, end_time, c.t)
  let v_a = vested_quantity(total_a, c.start_time, end_time, c.t)
  let v_b = vested_quantity(total_b, c.start_time, end_time, c.t)
  let drift = v_parent - ( v_a + v_b )
  and {
    total_a > 0,
    total_b > 0,
    total_a + total_b == c.total,
    min_a + min_b == in_qty,
    drift == 0 || drift == 1,
  }
}
