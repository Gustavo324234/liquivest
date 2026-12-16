use cardano/address.{Credential, StakeCredential}
use cardano/assets.{AssetName, PolicyId}
use contracts_library/vesting/types.{VestingDatum}

/// Secondary-market ask terms for an irrevocable LiquiVest stream.
/// Encodes as `Constr 0 [ask_policy, ask_name, ask_amount, deadline]`.
pub type BuyoutTerms {
  ask_policy: PolicyId,
  ask_name: AssetName,
  ask_amount: Int,
  deadline: Option<Int>,
}

/// Inline datum locked with every LiquiVest stream UTxO.
/// Encodes as `Constr 0 [schedule, beneficiary_stake, revocable, buyout]`.
pub type StreamDatum {
  schedule: VestingDatum,
  beneficiary_stake: Option<StakeCredential>,
  revocable: Bool,
  buyout: Option<BuyoutTerms>,
}

/// Frozen 10-variant Plutus V3 redeemer ABI (`Constr 0..9`).
/// Legacy `TopUp` and `AcceptOffer` are permanently removed.
pub type StreamRedeemer {
  Claim
  Cancel
  Revoke
  ConfirmStream
  ListForBuyout { terms: BuyoutTerms }
  CancelBuyout
  BuyoutStream {
    new_beneficiary: Credential,
    new_beneficiary_stake: Option<StakeCredential>,
  }
  TransferBeneficiary {
    new_beneficiary: Credential,
    new_beneficiary_stake: Option<StakeCredential>,
  }
  SplitStream { split_bps: Int }
  MutualEarlySettle { settle_amount: Int }
}
