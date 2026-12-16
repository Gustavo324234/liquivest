# Protocol Specification

This folder holds the **formal human-readable specification** of LiquiVest: what the protocol does, its frozen CBOR ABI, why it is non-custodial and safe, and the traceable verification matrix (`I*`, `C*`, `R*`, `P*`, `CT*`, `RT*`) that every validator and off-chain builder is tested against. Nothing in this folder is executed or compiled directly.

Use these documents to design changes before writing validators or transaction builders, and to audit implementations: **if the code and the spec disagree, flag it immediately — never silently diverge.**

## Conventions

- One document per on-chain domain or custody subsystem, listed in the index below.
- Each specification defines **roles & authorization**, **state model & frozen CBOR constructor layout**, **redeemers / lifecycle rules**, **accounting formulas**, **formal invariants (`I*`)**, **threat model**, **completeness test conditions (`C*` / `CT*`)**, **adversarial rejection conditions (`R*` / `RT*`)**, and **property-based fuzzing properties (`P*`)**.
- Keep the specification synchronized with the codebase: any pull request modifying a validator or transaction rule must update its corresponding `spec/*.md` document in the same change.

## Documents

- [`liquivest.md`](liquivest.md): Core LiquiVest protocol specification (`ProtocolSettings` with full `Address` fee collector, single-asset `[VestedAsset]` `StreamDatum` with `beneficiary_stake` and multi-asset `BuyoutTerms`, frozen 10-redeemer `StreamRedeemer` ABI `Constr 0..9`, exact integer `ceil` fee formula, invariants `I1`–`I10`, threat model `T1`–`T9`, completeness matrix `C1`–`C30`, adversarial rejection matrix `R1`–`R35`, and `aiken-lang/fuzz` properties `P1`–`P10`).
- [`treasury.md`](treasury.md): Institutional DAO custody specification for `SmartWalletTreasury` built on `contracts-library` `smart_wallet` (`schedule.locker == DAO Admin` sovereign rule, mandatory 3 delegated `withdraw-0` spender guards `full_recipient_allow_list`, `recipient_datum_check`, and `fee_cap`, two-pass exact-fee ADA & native-token stream funding, trust boundaries, completeness matrix `CT1`–`CT8`, and adversarial rejection matrix `RT1`–`RT10`).
