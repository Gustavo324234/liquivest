import { describe, expect, it } from "vitest";
import { deserializeAddress, MeshWallet, YaciProvider } from "@meshsdk/core";

import { LiquiVestContract } from "./contract.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";

const INDEXER_URL = process.env.INDEXER_URL ?? "";
const YACI_ADMIN_URL = process.env.YACI_ADMIN_URL ?? "http://localhost:10000";
const hasDevnet = Boolean(INDEXER_URL);

async function makeFundedWallet(
  provider: YaciProvider,
  adaAmount = "2000",
): Promise<MeshWallet> {
  const mnemonic = MeshWallet.brew() as string[];
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: mnemonic },
  });
  await wallet.init();
  const addr = await wallet.getChangeAddress();
  await provider.addressTopup(addr, adaAmount);
  // Wait until UTxO is visible
  for (let i = 0; i < 30; i++) {
    const utxos = await wallet.getUtxos();
    if (utxos.length > 0) return wallet;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Wallet ${addr} was not funded in time`);
}

describe.skipIf(!hasDevnet)("LiquiVest E2E (Yaci DevKit)", () => {
  it(
    "runs multi-wallet Fair Clawback, non-custodial pause, and atomic Buyout",
    async () => {
      const provider = new YaciProvider(INDEXER_URL, YACI_ADMIN_URL);
      const network = await resolveNetwork(
        {
          network: "preprod",
          networkId: 0,
          provider: { kind: "yaci", url: INDEXER_URL, adminUrl: YACI_ADMIN_URL },
          mnemonic: [],
        },
        provider,
      );

      const treasuryWallet = await makeFundedWallet(provider, "5000");
      const contractorWallet = await makeFundedWallet(provider, "500");
      const buyerWallet = await makeFundedWallet(provider, "5000");

      const treasuryAddr = await treasuryWallet.getChangeAddress();
      const contractorAddr = await contractorWallet.getChangeAddress();
      const { stakeCredentialHash: treasuryStake } =
        deserializeAddress(treasuryAddr);

      // 1. Deploy Settings (30 bps, applyDelay = 0)
      const { built: settingsTx, deployment } = await launchSettings({
        provider,
        wallet: treasuryWallet,
        network,
        applyDelay: 0,
        buyoutFeeBps: 30,
      });
      const settingsTxHash = (await (await settingsTx.sign()).submit()).txHash;
      await waitForTx(provider, settingsTxHash);

      const settings = new ProtocolSettings({
        provider,
        wallet: treasuryWallet,
        network,
        deployment,
      });

      const treasuryContract = new LiquiVestContract({
        provider,
        network,
        wallet: treasuryWallet,
        settings: settings.ref,
      });
      const contractorContract = new LiquiVestContract({
        provider,
        network,
        wallet: contractorWallet,
        settings: settings.ref,
      });
      const buyerContract = new LiquiVestContract({
        provider,
        network,
        wallet: buyerWallet,
        settings: settings.ref,
      });

      // Scenario 1: Fair Clawback + StakeCredential preservation
      const now1 = await chainTime(provider);
      const create1 = await treasuryContract.createStream({
        beneficiaryAddress: contractorAddr,
        amountLovelace: 100_000_000n,
        startTimeMs: now1 - 10_000,
        endTimeMs: now1 + 60_000,
        revocable: true,
        preserveCallerStake: true,
      });
      const create1Hash = (await (await create1.sign()).submit()).txHash;
      await waitForTx(provider, create1Hash);

      // Wait a bit so more vests, then contractor claims partially
      await waitUntil(provider, now1 + 5_000);
      const streams1 = await contractorContract.fetchStreams(
        treasuryStake || undefined,
      );
      const s1 = streams1.find((s) => s.utxo.input.txHash === create1Hash)!;
      expect(s1).toBeDefined();

      const claim1 = await contractorContract.claimStream({
        streamUtxo: s1.utxo,
      });
      const claim1Hash = (await (await claim1.sign()).submit()).txHash;
      await waitForTx(provider, claim1Hash);

      // Treasury revokes remaining stream (Fair Clawback)
      const streamsAfterClaim = await treasuryContract.fetchStreams(
        treasuryStake || undefined,
      );
      const s1After = streamsAfterClaim.find(
        (s) => s.utxo.input.txHash === claim1Hash,
      )!;
      expect(s1After).toBeDefined();

      const revoke1 = await treasuryContract.revokeStream({
        streamUtxo: s1After.utxo,
        beneficiaryAddress: contractorAddr,
      });
      const revoke1Hash = (await (await revoke1.sign()).submit()).txHash;
      await waitForTx(provider, revoke1Hash);

      // Scenario 2: Factoring / Buyout + Non-Custodial Pause
      const now2 = await chainTime(provider);
      const create2 = await treasuryContract.createStream({
        beneficiaryAddress: contractorAddr,
        amountLovelace: 100_000_000n,
        startTimeMs: now2 - 10_000,
        endTimeMs: now2 + 120_000,
        revocable: true,
        preserveCallerStake: true,
      });
      const create2Hash = (await (await create2.sign()).submit()).txHash;
      await waitForTx(provider, create2Hash);

      const s2Created = (
        await treasuryContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === create2Hash)!;

      // Confirm irrevocable
      const confirmTx = await treasuryContract.confirmStream({
        streamUtxo: s2Created.utxo,
      });
      const confirmHash = (await (await confirmTx.sign()).submit()).txHash;
      await waitForTx(provider, confirmHash);

      const s2Confirmed = (
        await contractorContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === confirmHash)!;

      // List for buyout at 90 ADA
      const listTx = await contractorContract.listForBuyout({
        streamUtxo: s2Confirmed.utxo,
        askLovelace: 90_000_000n,
      });
      const listHash = (await (await listTx.sign()).submit()).txHash;
      await waitForTx(provider, listHash);

      // Pause protocol
      const { built: propPause, applyAfter: pauseAt } =
        await settings.proposePaused(true);
      const propPauseHash = (await (await propPause.sign()).submit()).txHash;
      await waitForTx(provider, propPauseHash);
      await waitUntil(provider, pauseAt);
      const applyPauseHash = (
        await (await (await settings.apply()).sign()).submit()
      ).txHash;
      await waitForTx(provider, applyPauseHash);

      const s2Listed = (
        await buyerContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === listHash)!;

      // Buyout MUST fail while paused
      await expect(
        buyerContract.buyoutStream({
          streamUtxo: s2Listed.utxo,
          sellerAddress: contractorAddr,
          feeCollectorAddress: treasuryAddr,
        }),
      ).rejects.toThrow();

      // Unpause protocol
      const { built: propUnpause, applyAfter: unpauseAt } =
        await settings.proposePaused(false);
      const propUnpauseHash = (await (await propUnpause.sign()).submit())
        .txHash;
      await waitForTx(provider, propUnpauseHash);
      await waitUntil(provider, unpauseAt);
      const applyUnpauseHash = (
        await (await (await settings.apply()).sign()).submit()
      ).txHash;
      await waitForTx(provider, applyUnpauseHash);

      // Buyout succeeds now
      const buyoutTx = await buyerContract.buyoutStream({
        streamUtxo: s2Listed.utxo,
        sellerAddress: contractorAddr,
        feeCollectorAddress: treasuryAddr,
      });
      const buyoutHash = (await (await buyoutTx.sign()).submit()).txHash;
      await waitForTx(provider, buyoutHash);

      // Buyer is now the new beneficiary and can Claim
      const s2Bought = (
        await buyerContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === buyoutHash)!;
      expect(s2Bought).toBeDefined();

      const buyerClaimTx = await buyerContract.claimStream({
        streamUtxo: s2Bought.utxo,
      });
      const buyerClaimHash = (await (await buyerClaimTx.sign()).submit())
        .txHash;
      await waitForTx(provider, buyerClaimHash);
    },
    300_000,
  );
});
