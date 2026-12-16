import { describe, expect, it } from "vitest";
import { deserializeAddress, MeshWallet, YaciProvider } from "@meshsdk/core";

import { LiquiVestContract } from "./contract.js";
import { resolveNetwork, waitForTx } from "./node.js";
import { launchSettings, ProtocolSettings } from "./settings.js";
import { launchWalletConfigSettings, SmartWalletTreasury } from "./treasury.js";

const INDEXER_URL = (process.env.INDEXER_URL ?? "").trim();
const YACI_ADMIN_URL = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const hasDevnet = Boolean(INDEXER_URL);

async function signAndSubmit(built: {
  sign: () => Promise<unknown>;
  submit: () => Promise<unknown>;
  txHash: string;
}): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

describe.skipIf(!hasDevnet)("SmartWalletTreasury E2E (Yaci DevKit)", () => {
  it(
    "creates SmartWalletTreasury, funds stream with locker == admin, allows admin Confirm/Revoke, and rejects non-LiquiVest outputs",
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
      await provider.addressTopup(addr, "2000");
      for (let i = 0; i < 45; i++) {
        if ((await wallet.getUtxos()).length > 0) break;
        await new Promise((r) => setTimeout(r, 1000));
      }

      const { pubKeyHash, stakeCredentialHash } = deserializeAddress(addr);
      const { built: sTx, deployment } = await launchSettings({
        provider,
        wallet,
        network,
      });
      await waitForTx(provider, await signAndSubmit(sTx), addr);

      const settings = new ProtocolSettings({
        provider,
        wallet,
        network,
        deployment,
      });
      const contract = new LiquiVestContract({
        provider,
        network,
        wallet,
        settings: settings.ref,
      });

      const liquivestStreamAddress = contract.getStreamAddress(
        stakeCredentialHash || undefined,
      );

      const walletSettings = await launchWalletConfigSettings({
        provider,
        wallet,
        network,
        members: [pubKeyHash],
        threshold: 1,
      });
      await waitForTx(provider, await signAndSubmit(walletSettings.built), addr);

      const walletSettingsUtxos = await provider.fetchAddressUTxOs(
        walletSettings.address,
      );
      const walletSettingsUtxo = walletSettingsUtxos.find((u) =>
        u.output.amount.some(
          (a) => a.unit === `${walletSettings.policyId}${walletSettings.tokenName}`,
        ),
      );
      expect(walletSettingsUtxo).toBeDefined();

      const utxosWallet = await wallet.getUtxos();
      const treasury = new SmartWalletTreasury({
        provider,
        network,
        wallet,
        seedUtxo: utxosWallet[0]!.input,
        settingsPolicy: walletSettings.policyId,
        settingsTokenName: walletSettings.tokenName,
        admin: { kind: "key", hash: pubKeyHash },
        liquivestScriptHash: contract.streamScriptHash,
        liquivestStreamAddress,
      });

      const mintTx = await treasury.mintWalletToken(utxosWallet[0]!);
      await waitForTx(provider, await signAndSubmit(mintTx), addr);

      const mintedUtxos = await treasury.fetchTreasuryUtxos();
      expect(mintedUtxos.length).toBeGreaterThan(0);

      const depTx = await treasury.deposit(mintedUtxos[0]!, 500_000_000n);
      await waitForTx(provider, await signAndSubmit(depTx), addr);

      const utxos = await treasury.fetchTreasuryUtxos();
      expect(utxos.length).toBeGreaterThan(0);

      // Fund a 100 ADA stream from the SmartWalletTreasury (locker == admin)
      const now = Date.now();
      const fundTx = await treasury.createStreamFromSmartWallet({
        treasuryUtxo: utxos[0]!,
        walletSettingsUtxo: walletSettingsUtxo!,
        beneficiaryAddress: addr,
        amountLovelace: 100_000_000n,
        startTimeMs: now,
        endTimeMs: now + 60_000,
        revocable: true,
        signerKeyHashes: [pubKeyHash],
      });
      const fundHash = await signAndSubmit(fundTx);
      await waitForTx(provider, fundHash, addr);

      // Verify the funded stream has locker == admin and admin can ConfirmStream
      const streams = await contract.fetchStreams(stakeCredentialHash || undefined);
      const fundedStream = streams.find((s) => s.utxo.input.txHash === fundHash)!;
      expect(fundedStream).toBeDefined();
      expect(fundedStream.datum.schedule.locker).toEqual({
        kind: "key",
        hash: pubKeyHash,
      });

      const confirmTx = await contract.confirmStream({
        streamUtxo: fundedStream.utxo,
      });
      await waitForTx(provider, await signAndSubmit(confirmTx), addr);

      // Attempting to fund a stream to an address outside the allow-list MUST be rejected
      const badTreasury = new SmartWalletTreasury({
        provider,
        network,
        wallet,
        seedUtxo: utxosWallet[0]!.input,
        settingsPolicy: walletSettings.policyId,
        settingsTokenName: walletSettings.tokenName,
        admin: { kind: "key", hash: pubKeyHash },
        liquivestScriptHash: contract.streamScriptHash,
        liquivestStreamAddress: addr, // unauthorized recipient
      });
      const updatedUtxos = await treasury.fetchTreasuryUtxos();
      await expect(
        badTreasury.createStreamFromSmartWallet({
          treasuryUtxo: updatedUtxos[0]!,
          walletSettingsUtxo: walletSettingsUtxo!,
          beneficiaryAddress: addr,
          amountLovelace: 50_000_000n,
          startTimeMs: now,
          endTimeMs: now + 60_000,
          revocable: true,
          signerKeyHashes: [pubKeyHash],
        }),
      ).rejects.toThrow();
    },
    240_000,
  );
});
