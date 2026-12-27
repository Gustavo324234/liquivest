import { describe, expect, it } from "vitest";
import { deserializeAddress, MeshWallet, YaciProvider } from "@meshsdk/core";

import { LiquiVestContract } from "./contract.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";

const INDEXER_URL = (process.env.INDEXER_URL ?? "").trim();
const YACI_ADMIN_URL = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const hasDevnet = Boolean(INDEXER_URL);

async function signAndSubmit(built: {
  sign: (opts?: { signers?: MeshWallet[] }) => Promise<unknown>;
  submit: () => Promise<unknown>;
  txHash: string;
}): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

async function makeFundedWallet(
  provider: YaciProvider,
  adaAmount = "2000",
): Promise<MeshWallet> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const addr = await wallet.getChangeAddress();
  await provider.addressTopup(addr, adaAmount);
  for (let i = 0; i < 45; i++) {
    const utxos = await wallet.getUtxos();
    if (utxos.length > 0) return wallet;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Wallet ${addr} was not funded in time`);
}

describe.skipIf(!hasDevnet)("LiquiVest E2E with CIP-33 Reference Script (Yaci DevKit)", () => {
  it(
    "runs full lifecycle in ADA and tUSDM: Create -> Split -> Confirm -> Partial Claim -> List -> Buyout -> Revoke -> MutualEarlySettle",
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
      const contractorWallet = await makeFundedWallet(provider, "1000");
      const buyerWallet = await makeFundedWallet(provider, "5000");

      const treasuryAddr = await treasuryWallet.getChangeAddress();
      const contractorAddr = await contractorWallet.getChangeAddress();
      const { stakeCredentialHash: treasuryStake } = deserializeAddress(treasuryAddr);

      // 1. Deploy ProtocolSettings (30 bps, applyDelay = 0)
      const { built: settingsTx, deployment } = await launchSettings({
        provider,
        wallet: treasuryWallet,
        network,
        applyDelay: 0,
        buyoutFeeBps: 30,
      });
      await waitForTx(provider, await signAndSubmit(settingsTx), treasuryAddr);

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

      // 2. Publish CIP-33 Reference Script UTxO and wire it into all contract instances
      const refTx = await treasuryContract.deployReferenceScript();
      const refTxHash = await signAndSubmit(refTx);
      await waitForTx(provider, refTxHash, treasuryAddr);

      const refUtxo = { txHash: refTxHash, outputIndex: 0 };
      treasuryContract.setReferenceScriptUtxo(refUtxo);
      contractorContract.setReferenceScriptUtxo(refUtxo);
      buyerContract.setReferenceScriptUtxo(refUtxo);

      // ---- ADA Full Lifecycle ----
      const now1 = await chainTime(provider);
      const createAda = await treasuryContract.createStream({
        beneficiaryAddress: contractorAddr,
        amountLovelace: 100_000_000n,
        startTimeMs: now1 - 10_000,
        endTimeMs: now1 + 120_000,
        revocable: true,
        preserveCallerStake: true,
      });
      const createAdaHash = await signAndSubmit(createAda);
      await waitForTx(provider, createAdaHash, treasuryAddr);

      // Split 50/50 -> two child streams (one for Revoke, one for Confirm -> Claim -> List -> Buyout)
      const adaCreated = (
        await treasuryContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === createAdaHash)!;
      expect(adaCreated).toBeDefined();

      const splitTx = await treasuryContract.splitStream({
        streamUtxo: adaCreated.utxo,
        splitBps: 5000,
        signerRole: "locker",
      });
      const splitHash = await signAndSubmit(splitTx);
      await waitForTx(provider, splitHash, treasuryAddr);

      const splitChildren = (
        await treasuryContract.fetchStreams(treasuryStake || undefined)
      ).filter((s) => s.utxo.input.txHash === splitHash);
      expect(splitChildren.length).toBe(2);
      const [childForRevoke, childForMarket] = splitChildren;

      // Revoke first child (Fair Clawback)
      const revokeTx = await treasuryContract.revokeStream({
        streamUtxo: childForRevoke!.utxo,
        beneficiaryAddress: contractorAddr,
      });
      await waitForTx(provider, await signAndSubmit(revokeTx), treasuryAddr);

      // Confirm second child irrevocable
      const confirmTx = await treasuryContract.confirmStream({
        streamUtxo: childForMarket!.utxo,
      });
      const confirmHash = await signAndSubmit(confirmTx);
      await waitForTx(provider, confirmHash, treasuryAddr);

      const confirmed = (
        await contractorContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === confirmHash)!;
      expect(confirmed.datum.revocable).toBe(false);

      // Partial Claim by contractor
      await waitUntil(provider, now1 + 5_000);
      const claimTx = await contractorContract.claimStream({
        streamUtxo: confirmed.utxo,
      });
      const claimHash = await signAndSubmit(claimTx);
      try {
        await waitForTx(provider, claimHash, contractorAddr);
      } catch (err) {
        // Devnet diagnostics: a dropped claim tx leaves no trace, so report the
        // tip and whether the output ever showed up on the beneficiary address.
        const tip = await provider.fetchLatestBlock().catch(() => undefined);
        const seen = (await provider.fetchUTxOs(claimHash).catch(() => [])).length;
        throw new Error(
          `${(err as Error).message}; tip=${String(tip?.height)} at ${String(tip?.time)}; ` +
            `claimOutputsIndexed=${seen}`,
        );
      }

      const afterClaim = (
        await contractorContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === claimHash)!;
      expect(afterClaim).toBeDefined();

      // List for Buyout -> Buyout -> Buyer Claim
      const listTx = await contractorContract.listForBuyout({
        streamUtxo: afterClaim.utxo,
        askLovelace: 30_000_000n,
      });
      const listHash = await signAndSubmit(listTx);
      await waitForTx(provider, listHash, contractorAddr);

      const listed = (
        await buyerContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === listHash)!;

      const buyoutTx = await buyerContract.buyoutStream({
        streamUtxo: listed.utxo,
        sellerAddress: contractorAddr,
        feeCollectorAddress: treasuryAddr,
      });
      const buyoutHash = await signAndSubmit(buyoutTx);
      try {
        await waitForTx(provider, buyoutHash, buyerAddr(buyerWallet));
      } catch (err) {
        const tip = await provider.fetchLatestBlock().catch(() => undefined);
        const seen = (await provider.fetchUTxOs(buyoutHash).catch(() => [])).length;
        throw new Error(
          `${(err as Error).message}; tip=${String(tip?.height)} at ${String(tip?.time)}; ` +
            `buyoutOutputsIndexed=${seen}`,
        );
      }

      const bought = (
        await buyerContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === buyoutHash)!;
      expect(bought).toBeDefined();

      // ---- Native Token (tUSDM) Lifecycle + MutualEarlySettle ----
      const minted = await treasuryContract.mintDemoToken({
        assetName: "tUSDM",
        quantity: 10_000n,
      });
      await waitForTx(provider, await signAndSubmit(minted.tx), treasuryAddr);

      const now2 = await chainTime(provider);
      const createToken = await treasuryContract.createStream({
        beneficiaryAddress: contractorAddr,
        asset: {
          policyId: minted.policyId,
          assetName: minted.assetNameHex,
          quantity: 5_000n,
        },
        startTimeMs: now2 - 5_000,
        endTimeMs: now2 + 120_000,
        revocable: false,
        preserveCallerStake: true,
      });
      const createTokenHash = await signAndSubmit(createToken);
      await waitForTx(provider, createTokenHash, treasuryAddr);

      const tokenStream = (
        await treasuryContract.fetchStreams(treasuryStake || undefined)
      ).find((s) => s.utxo.input.txHash === createTokenHash)!;
      expect(tokenStream).toBeDefined();

      // MutualEarlySettle (dual-signed by locker + beneficiary) in tUSDM
      const settleTx = await treasuryContract.mutualEarlySettle({
        streamUtxo: tokenStream.utxo,
        settleAmount: 4_000n,
        lockerAddress: treasuryAddr,
        sellerAddress: contractorAddr,
        feeCollectorAddress: treasuryAddr,
      });
      await settleTx.sign({ signers: [treasuryWallet, contractorWallet] });
      await settleTx.submit();
      await waitForTx(provider, settleTx.txHash, contractorAddr);
    },
    360_000,
  );
});

async function buyerAddr(wallet: MeshWallet): Promise<string> {
  return wallet.getChangeAddress();
}
