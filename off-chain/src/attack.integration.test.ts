import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  deserializeAddress,
  guard,
  MeshWallet,
  mOutputReference,
  output,
  type PartEntry,
  pubKeyAddress,
  referenceInput,
  serializeAddressObj,
  spend,
  TxBuilder,
  validity,
  YaciProvider,
} from "@meshsdk/core";
import { slotStart, vestedQuantity } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  computeFeeSplit,
  findSettingsUtxo,
  LiquiVestContract,
  MIN_FEE_UTXO_LOVELACE,
  type StreamDatum,
  streamDatumToData,
  streamRedeemer,
  unitOf,
} from "./contract.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";

// Real Cardano node attack suite (LV-12):
// Builds forged transactions WITHOUT any local evaluator (`evaluator: null`)
// using fixed `exUnits` (`withBudget`), signs them, and submits them directly
// to the Yaci DevKit node to prove the ledger itself rejects each attack:
//   1. Omitting protocol fee in `MutualEarlySettle` on a `tUSDM` stream.
//   2. Executing `BuyoutStream` after `end_time` with a retroactive `lb`.
//   3. Paying `Revoke` owed amount to a foreign stake key.
//   4. Omitting the tagged locker savings output in `MutualEarlySettle` and
//      keeping the remainder in the builder's change.
// Honest control transactions are built the exact same way (fixed budget, no
// evaluator) to prove the budget is sufficient and every refusal was the
// Plutus V3 validator's verdict.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "";

type Part = Exclude<PartEntry, false | null | undefined | readonly PartEntry[]>;

function flatParts(entry: PartEntry): Part[] {
  if (entry === false || entry === null || entry === undefined) return [];
  if (Array.isArray(entry)) return entry.flatMap((e: PartEntry) => flatParts(e));
  return [entry as Part];
}

/**
 * Stamps a fixed Plutus execution budget on every script redeemer so a
 * `TxBuilder` with `evaluator: null` can build the tx without local evaluation.
 */
function withBudget(parts: Part[], budget: { mem: string; steps: string }): Part[] {
  return parts.map((part) => {
    const witness = (part as { witness?: { type: string; redeemer?: object } }).witness;
    if (witness?.type !== "plutus") return part;
    return {
      ...part,
      witness: { ...witness, redeemer: { ...witness.redeemer, exUnits: budget } },
    } as Part;
  });
}

function errorText(error: unknown): string {
  const seen = new Set<unknown>();
  const parts: string[] = [];
  let e: unknown = error;
  while (e !== undefined && e !== null && !seen.has(e)) {
    seen.add(e);
    if (e instanceof Error) {
      parts.push(e.message);
      e = (e as { cause?: unknown }).cause;
    } else {
      parts.push(typeof e === "string" ? e : JSON.stringify(e));
      break;
    }
  }
  return parts.join(" <- ");
}

async function makeFundedWallet(
  provider: YaciProvider,
  adaAmount = "2000",
): Promise<{ wallet: MeshWallet; address: string }> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await provider.addressTopup(address, adaAmount);
  for (let i = 0; i < 45; i++) {
    if ((await wallet.getUtxos()).length > 0) return { wallet, address };
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Wallet ${address} was not funded in time`);
}

describe.skipIf(!canRun)("LiquiVest Node Attack Tests (Yaci DevKit, LV-12)", () => {
  it(
    "the node rejects all 4 forged attacks (no local evaluator) and accepts the honest control txs",
    async () => {
      const provider = new YaciProvider(indexerUrl, adminUrl);
      const network = await resolveNetwork(
        {
          network: "preprod",
          networkId: 0,
          provider: { kind: "yaci", url: indexerUrl, adminUrl },
          mnemonic: [],
        },
        provider,
      );

      const treasury = await makeFundedWallet(provider, "5000");
      const contractor = await makeFundedWallet(provider, "1000");
      const buyer = await makeFundedWallet(provider, "5000");
      const attacker = await makeFundedWallet(provider, "500");

      const { pubKeyHash: treasuryPkh, stakeCredentialHash: treasuryStake } =
        deserializeAddress(treasury.address);
      const { pubKeyHash: contractorPkh } = deserializeAddress(contractor.address);
      const { stakeCredentialHash: attackerStake } = deserializeAddress(attacker.address);

      const send = async (
        built: BuiltTx | Promise<BuiltTx>,
        address: string,
        signers?: MeshWallet[],
      ) => {
        const tx = await built;
        if (signers) {
          await tx.sign({ signers });
        } else {
          await tx.sign();
        }
        await tx.submit();
        await waitForTx(provider, tx.txHash, address);
        return tx.txHash;
      };

      const { built: settingsTx, deployment } = await launchSettings({
        provider,
        wallet: treasury.wallet,
        network,
        applyDelay: 0,
        buyoutFeeBps: 30,
      });
      await send(settingsTx, treasury.address);

      const settings = new ProtocolSettings({
        provider,
        wallet: treasury.wallet,
        network,
        deployment,
      });
      const settingsUtxo = (await findSettingsUtxo(provider, settings.ref))!;
      expect(settingsUtxo).toBeDefined();

      const treasuryContract = new LiquiVestContract({
        provider,
        network,
        wallet: treasury.wallet,
        settings: settings.ref,
      });
      const contractorContract = new LiquiVestContract({
        provider,
        network,
        wallet: contractor.wallet,
        settings: settings.ref,
      });

      const pp = await provider.fetchProtocolParameters();
      const budget = {
        mem: String(Math.floor(Number(pp.maxTxExMem) / 3)),
        steps: String(Math.floor(Number(pp.maxTxExSteps) / 3)),
      };
      const unevaluated = new TxBuilder({ network, provider, evaluator: null });

      const expectNodeRejects = async (
        parts: PartEntry[],
        payer: MeshWallet,
        signers?: MeshWallet[],
      ) => {
        const built = await unevaluated.build(
          withBudget(flatParts(parts), budget),
          { payer },
        );
        if (signers) {
          await built.sign({ signers });
        } else {
          await built.sign();
        }
        const err = await provider.submitTx(built.signedTx!).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(err).toBeDefined();
        const text = errorText(err);
        console.log(`[attack] rejected: ${text}`);
        expect(text).toMatch(
          /PlutusFailure|ValidationTagMismatch|FailedUnexpectedly|ScriptFailures|Plutus script failed/i,
        );
        return text;
      };

      // ---- Honest control 1: fully paid MutualEarlySettle on a second tUSDM stream ----
      const honestMinted = await treasuryContract.mintDemoToken({
        assetName: "tUSDM",
        quantity: 10_000n,
      });
      await send(honestMinted.tx, treasury.address);

      const nowHonest1 = await chainTime(provider);
      const honestTokenCreateHash = await send(
        treasuryContract.createStream({
          beneficiaryAddress: contractor.address,
          asset: {
            policyId: honestMinted.policyId,
            assetName: honestMinted.assetNameHex,
            quantity: 5_000n,
          },
          startTimeMs: nowHonest1 - 5_000,
          endTimeMs: nowHonest1 + 120_000,
          revocable: false,
          preserveCallerStake: true,
        }),
        treasury.address,
      );
      const honestTokenStream = (
        await treasuryContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === honestTokenCreateHash)!;
      expect(honestTokenStream).toBeDefined();

      const honestSettleAmount = 4_000n;
      const { fee: honestFee, sellerNet: honestNet } = computeFeeSplit(
        honestSettleAmount,
        false,
        30,
      );
      const honestOwnRef = mOutputReference(
        honestTokenStream.utxo.input.txHash,
        honestTokenStream.utxo.input.outputIndex,
      );
      const honestFrom1 = slotStart(unevaluated, await chainTime(provider));
      const honestTokenUnit = unitOf(honestMinted.policyId, honestMinted.assetNameHex);
      const honestControl1 = await unevaluated.build(
        withBudget(
          flatParts([
            referenceInput({ utxo: settingsUtxo }),
            spend.plutus({
              utxo: honestTokenStream.utxo,
              script: { code: treasuryContract.streamScript, version: "V3" },
              redeemer: {
                data: streamRedeemer.mutualEarlySettle(honestSettleAmount),
              },
            }),
            guard.pubKey({ keyHash: treasuryPkh }),
            guard.pubKey({ keyHash: contractorPkh }),
            validity({ from: honestFrom1, until: honestFrom1 + 60_000 }),
            output({
              address: contractor.address,
              value: [
                { unit: "lovelace", quantity: MIN_FEE_UTXO_LOVELACE.toString() },
                { unit: honestTokenUnit, quantity: honestNet.toString() },
              ],
              datum: { type: "inline", data: honestOwnRef },
            }),
            output({
              address: treasury.address,
              value: [
                { unit: "lovelace", quantity: MIN_FEE_UTXO_LOVELACE.toString() },
                { unit: honestTokenUnit, quantity: honestFee.toString() },
              ],
              datum: { type: "inline", data: honestOwnRef },
            }),
            // Locker discount savings (5_000 locked - 4_000 settled = 1_000 tUSDM),
            // returned to the locker's exact address with the stream OutputReference.
            output({
              address: treasury.address,
              value: [
                { unit: "lovelace", quantity: MIN_FEE_UTXO_LOVELACE.toString() },
                { unit: honestTokenUnit, quantity: (5_000n - honestSettleAmount).toString() },
              ],
              datum: { type: "inline", data: honestOwnRef },
            }),
          ]),
          budget,
        ),
        { payer: treasury.wallet },
      );
      await send(honestControl1, treasury.address, [treasury.wallet, contractor.wallet]);

      // ---- Attack 4: omit tagged locker savings and keep the remainder ----
      // Preceded by honest control 1 above with the same fixed-budget format.
      const savingsAttackMinted = honestMinted; // 10_000 minted; 5_000 left after honest control 1.
      const nowSavingsAttack = await chainTime(provider);
      const savingsAttackCreateHash = await send(
        treasuryContract.createStream({
          beneficiaryAddress: contractor.address,
          asset: {
            policyId: savingsAttackMinted.policyId,
            assetName: savingsAttackMinted.assetNameHex,
            quantity: 5_000n,
          },
          startTimeMs: nowSavingsAttack - 5_000,
          endTimeMs: nowSavingsAttack + 120_000,
          revocable: false,
          preserveCallerStake: true,
        }),
        treasury.address,
      );
      const savingsAttackStream = (
        await treasuryContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === savingsAttackCreateHash)!;
      expect(savingsAttackStream).toBeDefined();

      const savingsAttackAmount = 4_000n;
      const { fee: savingsAttackFee, sellerNet: savingsAttackNet } = computeFeeSplit(
        savingsAttackAmount,
        false,
        30,
      );
      const savingsAttackOwnRef = mOutputReference(
        savingsAttackStream.utxo.input.txHash,
        savingsAttackStream.utxo.input.outputIndex,
      );
      const savingsAttackFrom = slotStart(unevaluated, await chainTime(provider));

      // Forged tx: pays sellerNet and fee, but OMITS the tagged savings output.
      // The 1_000 tUSDM remainder stays in the payer's implicit change output.
      await expectNodeRejects(
        [
          referenceInput({ utxo: settingsUtxo }),
          spend.plutus({
            utxo: savingsAttackStream.utxo,
            script: { code: treasuryContract.streamScript, version: "V3" },
            redeemer: { data: streamRedeemer.mutualEarlySettle(savingsAttackAmount) },
          }),
          guard.pubKey({ keyHash: treasuryPkh }),
          guard.pubKey({ keyHash: contractorPkh }),
          validity({ from: savingsAttackFrom, until: savingsAttackFrom + 60_000 }),
          output({
            address: contractor.address,
            value: [
              { unit: "lovelace", quantity: MIN_FEE_UTXO_LOVELACE.toString() },
              { unit: honestTokenUnit, quantity: savingsAttackNet.toString() },
            ],
            datum: { type: "inline", data: savingsAttackOwnRef },
          }),
          output({
            address: treasury.address,
            value: [
              { unit: "lovelace", quantity: MIN_FEE_UTXO_LOVELACE.toString() },
              { unit: honestTokenUnit, quantity: savingsAttackFee.toString() },
            ],
            datum: { type: "inline", data: savingsAttackOwnRef },
          }),
        ],
        treasury.wallet,
        [treasury.wallet, contractor.wallet],
      );

      // ---- Attack 1: Omit protocol fee in MutualEarlySettle of tUSDM ----
      const minted = await treasuryContract.mintDemoToken({
        assetName: "tUSDM",
        quantity: 10_000n,
      });
      await send(minted.tx, treasury.address);

      const now1 = await chainTime(provider);
      const tokenCreateHash = await send(
        treasuryContract.createStream({
          beneficiaryAddress: contractor.address,
          asset: {
            policyId: minted.policyId,
            assetName: minted.assetNameHex,
            quantity: 5_000n,
          },
          startTimeMs: now1 - 5_000,
          endTimeMs: now1 + 120_000,
          revocable: false,
          preserveCallerStake: true,
        }),
        treasury.address,
      );
      const tokenStream = (
        await treasuryContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === tokenCreateHash)!;

      const settleAmount = 4_000n;
      const { sellerNet } = computeFeeSplit(settleAmount, false, 30);
      const ownRef1 = mOutputReference(
        tokenStream.utxo.input.txHash,
        tokenStream.utxo.input.outputIndex,
      );
      const from1 = slotStart(unevaluated, await chainTime(provider));
      const tokenUnit = unitOf(minted.policyId, minted.assetNameHex);

      // Forged tx: pays sellerNet to contractor, OMITS fee output to fee_collector.
      await expectNodeRejects(
        [
          referenceInput({ utxo: settingsUtxo }),
          spend.plutus({
            utxo: tokenStream.utxo,
            script: { code: treasuryContract.streamScript, version: "V3" },
            redeemer: { data: streamRedeemer.mutualEarlySettle(settleAmount) },
          }),
          guard.pubKey({ keyHash: treasuryPkh }),
          guard.pubKey({ keyHash: contractorPkh }),
          validity({ from: from1, until: from1 + 60_000 }),
          output({
            address: contractor.address,
            value: [
              { unit: "lovelace", quantity: MIN_FEE_UTXO_LOVELACE.toString() },
              { unit: tokenUnit, quantity: sellerNet.toString() },
            ],
            datum: { type: "inline", data: ownRef1 },
          }),
        ],
        treasury.wallet,
        [treasury.wallet, contractor.wallet],
      );

      // ---- Honest control 2: BuyoutStream before end_time ----
      const nowHonest2 = await chainTime(provider);
      const honestEnd = nowHonest2 + 120_000;
      const honestBuyoutCreateHash = await send(
        treasuryContract.createStream({
          beneficiaryAddress: contractor.address,
          amountLovelace: 50_000_000n,
          startTimeMs: nowHonest2 - 5_000,
          endTimeMs: honestEnd,
          revocable: false,
          preserveCallerStake: true,
        }),
        treasury.address,
      );
      const honestBuyoutStream = (
        await contractorContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === honestBuyoutCreateHash)!;
      expect(honestBuyoutStream).toBeDefined();

      const honestListHash = await send(
        contractorContract.listForBuyout({
          streamUtxo: honestBuyoutStream.utxo,
          askLovelace: 40_000_000n,
        }),
        contractor.address,
      );
      const honestListed = (
        await contractorContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === honestListHash)!;
      expect(honestListed).toBeDefined();

      const { pubKeyHash: honestBuyerPkh, stakeCredentialHash: honestBuyerStake } =
        deserializeAddress(buyer.address);
      const honestNextDatum: StreamDatum = {
        ...honestListed.datum,
        schedule: {
          ...honestListed.datum.schedule,
          beneficiary: { kind: "key", hash: honestBuyerPkh },
        },
        beneficiaryStake: honestBuyerStake
          ? { kind: "key", hash: honestBuyerStake }
          : null,
        buyout: null,
      };
      const honestOwnRef2 = mOutputReference(
        honestListed.utxo.input.txHash,
        honestListed.utxo.input.outputIndex,
      );
      const honestFrom2 = slotStart(unevaluated, nowHonest2);
      const { fee: honestBuyoutFee, sellerNet: honestBuyoutNet } = computeFeeSplit(
        40_000_000n,
        true,
        30,
      );
      const honestBuyoutControl = await unevaluated.build(
        withBudget(
          flatParts([
            referenceInput({ utxo: settingsUtxo }),
            spend.plutus({
              utxo: honestListed.utxo,
              script: { code: treasuryContract.streamScript, version: "V3" },
              redeemer: {
                data: streamRedeemer.buyoutStream(
                  { kind: "key", hash: honestBuyerPkh },
                  honestBuyerStake ? { kind: "key", hash: honestBuyerStake } : null,
                ),
              },
            }),
            validity({ from: honestFrom2, until: honestFrom2 + 60_000 }),
            output({
              address: honestListed.utxo.output.address,
              value: honestListed.utxo.output.amount,
              datum: { type: "inline", data: streamDatumToData(honestNextDatum) },
            }),
            output({
              address: contractor.address,
              value: [{ unit: "lovelace", quantity: honestBuyoutNet.toString() }],
              datum: { type: "inline", data: honestOwnRef2 },
            }),
            output({
              address: treasury.address,
              value: [{ unit: "lovelace", quantity: honestBuyoutFee.toString() }],
              datum: { type: "inline", data: honestOwnRef2 },
            }),
          ]),
          budget,
        ),
        { payer: buyer.wallet },
      );
      await send(honestBuyoutControl, buyer.address);

      // ---- Attack 2: BuyoutStream after end_time with retroactive lb ----
      const now2 = await chainTime(provider);
      const shortEnd = now2 + 12_000;
      const buyoutCreateHash = await send(
        treasuryContract.createStream({
          beneficiaryAddress: contractor.address,
          amountLovelace: 50_000_000n,
          startTimeMs: now2 - 5_000,
          endTimeMs: shortEnd,
          revocable: false,
          preserveCallerStake: true,
        }),
        treasury.address,
      );
      const buyoutStream = (
        await contractorContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === buyoutCreateHash)!;

      const listHash = await send(
        contractorContract.listForBuyout({
          streamUtxo: buyoutStream.utxo,
          askLovelace: 40_000_000n,
        }),
        contractor.address,
      );
      const listed = (
        await contractorContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === listHash)!;

      // Wait until AFTER end_time
      await waitUntil(provider, shortEnd + 3_000);
      const afterEnd = await chainTime(provider);
      const { fee: buyoutFee, sellerNet: buyoutNet } = computeFeeSplit(
        40_000_000n,
        true,
        30,
      );
      const { pubKeyHash: buyerPkh, stakeCredentialHash: buyerStake } =
        deserializeAddress(buyer.address);
      const nextBuyoutDatum: StreamDatum = {
        ...listed.datum,
        schedule: {
          ...listed.datum.schedule,
          beneficiary: { kind: "key", hash: buyerPkh },
        },
        beneficiaryStake: buyerStake ? { kind: "key", hash: buyerStake } : null,
        buyout: null,
      };
      const ownRef2 = mOutputReference(
        listed.utxo.input.txHash,
        listed.utxo.input.outputIndex,
      );

      // Forged tx: retroactive `from` before end_time, but `until` after end_time
      const attack2Text = await expectNodeRejects(
        [
          referenceInput({ utxo: settingsUtxo }),
          spend.plutus({
            utxo: listed.utxo,
            script: { code: treasuryContract.streamScript, version: "V3" },
            redeemer: {
              data: streamRedeemer.buyoutStream(
                { kind: "key", hash: buyerPkh },
                buyerStake ? { kind: "key", hash: buyerStake } : null,
              ),
            },
          }),
          validity({
            from: slotStart(unevaluated, shortEnd - 5_000),
            until: slotStart(unevaluated, afterEnd + 30_000),
          }),
          output({
            address: listed.utxo.output.address,
            value: listed.utxo.output.amount,
            datum: { type: "inline", data: streamDatumToData(nextBuyoutDatum) },
          }),
          output({
            address: contractor.address,
            value: [{ unit: "lovelace", quantity: buyoutNet.toString() }],
            datum: { type: "inline", data: ownRef2 },
          }),
          output({
            address: treasury.address,
            value: [{ unit: "lovelace", quantity: buyoutFee.toString() }],
            datum: { type: "inline", data: ownRef2 },
          }),
        ],
        buyer.wallet,
      );
      expect(attack2Text).not.toMatch(/OutsideValidityInterval|BadInputs/i);

      // ---- Attack 3: Pay Revoke owed amount to a foreign stake key ----
      const now3 = await chainTime(provider);
      const revokeCreateHash = await send(
        treasuryContract.createStream({
          beneficiaryAddress: contractor.address,
          amountLovelace: 100_000_000n,
          startTimeMs: now3 - 20_000,
          endTimeMs: now3 + 100_000,
          revocable: true,
          preserveCallerStake: true,
        }),
        treasury.address,
      );
      const revStream = (
        await treasuryContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === revokeCreateHash)!;

      const from3 = slotStart(unevaluated, await chainTime(provider));
      const until3 = from3 + 60_000;
      const owed = vestedQuantity(
        100_000_000n,
        revStream.datum.schedule.startTime,
        revStream.datum.schedule.endTime,
        until3,
      );
      const ownRef3 = mOutputReference(
        revStream.utxo.input.txHash,
        revStream.utxo.input.outputIndex,
      );
      // Same payment key as contractor, but hijacked stake key belonging to attacker!
      const foreignStakeAddr = serializeAddressObj(
        pubKeyAddress(contractorPkh, attackerStake || undefined),
        0,
      );

      await expectNodeRejects(
        [
          referenceInput({ utxo: settingsUtxo }),
          spend.plutus({
            utxo: revStream.utxo,
            script: { code: treasuryContract.streamScript, version: "V3" },
            redeemer: { data: streamRedeemer.revoke() },
          }),
          guard.pubKey({ keyHash: treasuryPkh }),
          validity({ from: from3, until: until3 }),
          output({
            address: foreignStakeAddr,
            value: [{ unit: "lovelace", quantity: owed.toString() }],
            datum: { type: "inline", data: ownRef3 },
          }),
        ],
        treasury.wallet,
      );

      // ---- Control: Honest Revoke (same fixed budget, no evaluator) is ACCEPTED ----
      const honestBuilt = await unevaluated.build(
        withBudget(
          flatParts([
            referenceInput({ utxo: settingsUtxo }),
            spend.plutus({
              utxo: revStream.utxo,
              script: { code: treasuryContract.streamScript, version: "V3" },
              redeemer: { data: streamRedeemer.revoke() },
            }),
            guard.pubKey({ keyHash: treasuryPkh }),
            validity({ from: from3, until: until3 }),
            output({
              address: contractor.address,
              value: [{ unit: "lovelace", quantity: owed.toString() }],
              datum: { type: "inline", data: ownRef3 },
            }),
          ]),
          budget,
        ),
        { payer: treasury.wallet },
      );
      await send(honestBuilt, treasury.address);
    },
    360_000,
  );
});
