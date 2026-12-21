# LiquiVest Deployment Runbook (LV-21)

This document describes the repeatable deployment procedure for **Cardano Preprod**
and the **Cardano Mainnet** Multisig launch ceremony.

## Frozen Validator Artifact

| Field | Value |
| --- | --- |
| Validator title | `liquivest.stream.spend` |
| Plutus version | V3 |
| Script hash | `12d05dbae5c4385ac44166e761c5888ac4edd5e6695172a95a412353` |
| Compiled code size | `9096` bytes |
| Aiken compiler | `v1.1.24` |
| `aiken-lang/stdlib` | `v4.0.0` |
| `contracts-library-aiken` / `@contracts-library/meshjs` | `v0.2.0` / `0.2.0` |
| `@meshsdk/core` | `2.0.1` |

> **Note:** Never edit `deployments/*.json` with guessed hashes or placeholder
> transaction IDs. Always record real confirmed on-chain outputs and immediately
> verify them with `off-chain/src/deployment.test.ts`.

---

## 1. Pre-Flight Checklist

1. Confirm working tree is clean on the release commit.
2. Run the full offline gate:
   ```sh
   just test-unit
   ```
   This runs:
   - `node scripts/check-versions.mjs`
   - `aiken fmt --check`
   - `aiken build` (updates `blueprint/plutus.json`)
   - `aiken check`
   - `off-chain` `tsc --noEmit` + `npm test` (including `deployment.test.ts`)
   - `server` `tsc --noEmit` + `npm test`
   - `frontend` `tsc --noEmit` + `npm test`
3. Verify the bundled blueprint hash matches:
   `12d05dbae5c4385ac44166e761c5888ac4edd5e6695172a95a412353`.

---

## 2. Preprod Redeployment (Replaces Legacy 12-Redeemer Deployment)

The public Preprod deployment still runs the legacy 12-redeemer schema. Perform
these steps with a funded Preprod deployer wallet:

1. **Deploy `ProtocolSettings` NFT (`Settings`)**
   - Record `seedUtxo` (`txHash`, `outputIndex`), `authCredential` (Native Script
     Multisig recommended for rehearsal), `applyDelay` (e.g. `600000` ms on Preprod
     or `86400000` ms to rehearse Mainnet timing), `policyId`, `tokenName`, `address`,
     and `deployTxHash`.
   - Use a full bech32 `feeCollector` address (payment + optional stake credential).
   - Set `buyoutFeeBps = 30` (0.30%), `paused = false`, `maxValidityMs = 600000`.
2. **Publish the CIP-33 Reference Script UTxO**
   - Send a pure-ADA min-UTxO holding `scriptRef` for the parameterized
     `liquivest.stream.spend` script (bound to `settings.policyId` and
     `settings.tokenName`) to a dedicated reference address.
   - Record `referenceScriptUtxo` (`txHash`, `outputIndex`, `address`).
3. **Deploy `SmartWalletTreasury` (optional B2B treasury rehearsal)**
   - Initialize wallet config Settings NFT and mint the treasury token with:
     - `fullRecipientAllowListScript` pinned to the exact LiquiVest stream address.
     - `recipientDatumCheckScript` enforcing `schedule.locker == admin` and `buyout == None`.
     - `feeCapScript` bounding operator transaction fees.
   - Record all hashes in `deployments/preprod.json`.
4. **Update `deployments/preprod.json` and Verify Anti-Drift**
   - Set `"status": "live"` and fill in `settings`, `referenceScriptUtxo`, and `treasury`.
   - Run:
     ```sh
     cd off-chain && npm test -- src/deployment.test.ts
     ```
5. **Run Preprod E2E Smoke Matrix**
   - Verify with real CIP-30 wallets (Lace, Eternl):
     - `CreateStream` (ADA and `tUSDM`) -> `ConfirmStream` -> `SplitStream` -> `Claim`.
     - `ListForBuyout` -> `BuyoutStream` (verify exact `sellerNet` and `fee`).
     - Two-party `MutualEarlySettle` via VPS hand-off (`/api/settlements/preprod`).
     - `/try` sandbox guide (`fund` -> `stream` -> `settle`).

---

## 3. Mainnet Multisig Launch Ceremony

**Hard gate:** Do NOT execute Mainnet ceremony until the external Plutus V3
audit (`docs/audit-package.md`) is completed with zero open Critical/High findings.

1. **Multisig Governance Setup**
   - Create an N-of-M Native Script Multisig for governance (`authCredential.kind === "script"`).
   - Create an N-of-M Multisig full bech32 address for `fee_collector`.
   - Enforce `applyDelay >= 86400000` (24 hours; recommended 48–72 hours for production).
2. **Deploy `ProtocolSettings` NFT**
   - Mint with the Multisig `authCredential` and `applyDelay >= 86400000`.
   - Verify on Cardanoscan that the inline datum matches `buyoutFeeBps`, `feeCollector`,
     `maxValidityMs`, and `paused = false`.
3. **Publish CIP-33 Reference Script UTxO**
   - Lock the parameterized `liquivest.stream.spend` script as a CIP-33 reference
     output at an unspendable / multisig-controlled address.
4. **Update `deployments/mainnet.json` and Verify**
   - Record every confirmed parameter, hash, and `txHash`.
   - Run `cd off-chain && npm test -- src/deployment.test.ts`.
   - Confirm `deployment.test.ts` enforces:
     - exact `stream.spend` hash and byte size,
     - `authCredential.kind === "script"`,
     - `applyDelay >= 86400000`,
     - bit-for-bit derived `policyId`, `tokenName`, and `address`.
5. **Production Smoke Test**
   - Execute a small real Mainnet `CreateStream` -> `Claim` round-trip and confirm
     the stream appears in `https://liquivest.orioncrea.com` with independent
     Koios verification passing.

---

## 4. Measured Transactions & CIP-33 Cost Table

Populate this table after Preprod redeployment and Mainnet ceremony:

| Network | Action | TxHash | ExUnits (mem) | ExUnits (cpu) | Fee (lovelace) | Notes |
| --- | --- | --- | ---: | ---: | ---: | --- |
| preprod | Launch `Settings` | _pending_ | _pending_ | _pending_ | _pending_ | |
| preprod | Publish CIP-33 ref script | _pending_ | _pending_ | _pending_ | _pending_ | 9,096-byte validator |
| preprod | `CreateStream` (ADA) | _pending_ | _pending_ | _pending_ | _pending_ | |
| preprod | `SplitStream` | _pending_ | _pending_ | _pending_ | _pending_ | |
| preprod | `Claim` | _pending_ | _pending_ | _pending_ | _pending_ | |
| preprod | `BuyoutStream` | _pending_ | _pending_ | _pending_ | _pending_ | |
| preprod | `MutualEarlySettle` | _pending_ | _pending_ | _pending_ | _pending_ | Includes locker savings |
| mainnet | Launch `Settings` | _pending_ | _pending_ | _pending_ | _pending_ | Multisig, `>= 24h` delay |
| mainnet | Publish CIP-33 ref script | _pending_ | _pending_ | _pending_ | _pending_ | |
| mainnet | Smoke `CreateStream -> Claim` | _pending_ | _pending_ | _pending_ | _pending_ | |
