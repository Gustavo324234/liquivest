# LiquiVest External Audit Package (LV-22)

This document is the hand-off brief for an independent Plutus V3 security audit
prior to the Cardano Mainnet Multisig launch ceremony.

## 1. Frozen Scope & Artifact Hashes

| Component | Identifier / Pin |
| --- | --- |
| Target branch | `mainnet-prep` |
| Validator title | `liquivest.stream.spend` (Plutus V3) |
| Validator hash | `12d05dbae5c4385ac44166e761c5888ac4edd5e6695172a95a412353` |
| Validator compiled size | `9096` bytes |
| Aiken compiler | `v1.1.24` |
| `aiken-lang/stdlib` | `v4.0.0` |
| `input-output-hk/contracts-library-aiken` | `v0.2.0` |
| `@contracts-library/meshjs` | `0.2.0` |
| `@meshsdk/core` | `2.0.1` |
| Node.js runtime | `>= 22.13` (`node:sqlite` built-in) |

## 2. Primary Audit Targets

1. **On-Chain Plutus V3 Validators (`on-chain/`)**
   - `on-chain/validators/liquivest.ak` — spend entrypoint (10 redeemers, `Constr 0..9`).
   - `on-chain/lib/liquivest/types.ak` — `StreamDatum`, `BuyoutTerms`, `StreamRedeemer`, `LiquiVestParams`.
   - `on-chain/lib/liquivest/rules.ak` — vesting math, fee ceiling, clean single-asset value checks, full `Address` payout enforcement, anti-sniping validity bounds, and `MutualEarlySettle` locker savings enforcement.
   - `on-chain/lib/liquivest/helpers.ak` — UTxO/value/datum helper functions.
2. **Off-Chain Settlement & Anti-Drain Verification (`off-chain/src/`)**
   - `verify-settlement.ts` — CBOR inspection rejecting counterparty inputs/collateral, extra script inputs, unauthorized withdrawals, mints/burns, certificates, and governance actions; verifying exact `sellerNet`, `fee`, and locker savings outputs without `txFee` allowance.
   - `strict-provider.ts` — ensures HTTP 401/403/429/5xx, network errors, and timeouts throw `ProviderError` instead of silently returning `[]`.
   - `signed-request.ts` — canonical Web Crypto CIP-8 request envelopes bound to action, network, timestamp, nonce, and `sha256(body)`.
   - `treasury.ts` — `SmartWalletTreasury` enforcing `locker == admin` with `fullRecipientAllowListScript`, `recipientDatumCheckScript`, and `feeCapScript`.
3. **Backend API & Co-Sign Hand-Off (`server/src/`)**
   - `auth/cip8.ts` — CIP-8 signature verification and SQLite single-use nonce consumption.
   - `routes/settlements.ts` — server-side `verifySettlementTx` defense-in-depth, paused-settings guard, tx-id equality check on `complete`.
   - `routes/demo.ts` & `demo.ts` — strict Preprod-only sandbox isolation (404 on Mainnet), SQLite locks, daily caps.
   - `ratelimit.ts` — separated GET/POST token buckets and strict `LIQUIVEST_TRUST_PROXY` handling.
4. **Frontend Client-Side Safety (`frontend/src/`)**
   - `independent-chain.ts` — independent Koios UTxO check before co-signing.
   - `settlement-guards.ts` — independent `assertNoOwnInputs` wallet check.
   - `live-utxos.ts` — spent UTxO & stale collateral filtering.
   - `demo.ts` & `components/TrySandboxTab.tsx` — hard Mainnet exclusion (`network !== "preprod" || !demoEnabled`).

## 3. Specifications & Invariants

- **`spec/liquivest.md`**: Core invariants `I1`–`I7`, completeness tests `C1`–`C33`, rejection tests `R1`–`R36`, and property tests `P1`–`P13`.
- **`spec/treasury.md`**: `SmartWalletTreasury` delegation model and invariants pinning `locker == admin`.

### High-Value Attack Vectors Already Tested
- **UTxO Bricking / Spam Substitution (`SplitStream`)**: Rejected via `is_clean_single_asset_value` (including `min_a == 0` edge case, `r36`).
- **Conway `reference_script` Griefing**: Payout outputs require `o.reference_script == None` and clean values (`r28`).
- **Buyout / Listing Sniping**: `ListForBuyout`, `BuyoutStream`, and `MutualEarlySettle` enforce `Finite(ub) <= min(deadline, schedule.end_time)`.
- **Fee Omission & Rounding Exploits**: Ceiling fee `(amount * fee_bps + 9_999) / 10_000` with `1.5 ADA` floor for ADA and `>= 1` unit for tokens.
- **Locker Savings Theft (`MutualEarlySettle`)**: On-chain `expect_locker_savings` requires `paid_to_credential - overlap >= locked_qty - settle_amount`; off-chain `verify-settlement.ts` enforces exact savings without `txFee` allowance.
- **Wrong Stake Credential Hijack**: `beneficiary_stake` and `fee_collector` are validated as full `Address` equality.

## 4. Deterministic Reproduction

```sh
# 1. Version pin check + Aiken format + full unit tests across all 4 packages
just test-unit

# 2. High-iteration Aiken property-based testing
cd on-chain && aiken check --max-success 1000

# 3. Live Yaci DevKit integration & attack suite (Linux/macOS or Docker)
CARDANO_INIT_REQUIRE_DEVNET=1 just test-integration
```

## 5. Known Operational Boundaries (Explicitly Out of On-Chain Scope)

- **Settlement Co-Sign Parties**: `/api/settlements/:network` supports key-credential (`kind: "key"`) lockers/beneficiaries for CIP-8 hand-off. Multisig streams settle directly via wallet/PSBT-style CBOR exchange or future extension.
- **Preprod Live State**: Public Preprod currently holds the legacy 12-redeemer deployment until `LV-21` redeployment completes.
- **Mainnet Governance**: Must use N-of-M Native Script Multisig `authCredential`, Multisig `fee_collector`, and `applyDelay >= 86_400_000` ms (enforced by `off-chain/src/deployment.test.ts`).

## 6. Pre-Mainnet Sign-Off Gate

- [ ] External audit report received with 0 open Critical or High findings.
- [ ] Live Yaci DevKit integration & attack tests recorded (`VF-13b` / `docs/lv12-evidence.txt`).
- [ ] Preprod redeployment completed with hash `12d05dba...` and recorded in `deployments/preprod.json`.
- [ ] VPS deployed with `deploy/nginx/liquivest.conf` (`$remote_addr`), `systemd` unit, and hourly `deploy/backup-sqlite.sh` cron.
- [ ] Mainnet Multisig ceremony completed, `deployments/mainnet.json` verified by `deployment.test.ts`, and smoke test confirmed on-chain.
