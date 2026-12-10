import { describe, expect, it } from "vitest";
import { deserializeAddress, MeshWallet, YaciProvider } from "@meshsdk/core";

import { LiquiVestContract } from "./contract.js";
import { resolveNetwork, waitForTx } from "./node.js";
import { launchSettings, ProtocolSettings } from "./settings.js";
import { launchWalletConfigSettings, SmartWalletTreasury } from "./treasury.js";

const INDEXER_URL = process.env.INDEXER_URL ?? "";
const YACI_ADMIN_URL = process.env.YACI_ADMIN_URL ?? "http://localhost:10000";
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
    "funds a 100 ADA LiquiVest stream within 200 ADA limit and rejects 250 ADA",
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

      const wallet = new MeshWallet({
        networkId: 0,
        fetcher: provider,
        submitter: provider,
        key: { type: "mnemonic", words: MeshWallet.brew() as string[] },
      });
      await wallet.init();
      const addr = await wallet.getChangeAddress();
      await provider.addressTopup(addr, "2000");
      for (let i = 0; i < 30; i++) {
        if ((await wallet.getUtxos()).length > 0) break;
        await new Promise((r) => setTimeout(r, 1000));
      }

      const { pubKeyHash } = deserializeAddress(addr);
      const { built: sTx, deployment } = await launchSettings({
        provider,
        wallet,
        network,
      });
      await waitForTx(provider, await signAndSubmit(sTx));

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

      const walletSettings = await launchWalletConfigSettings({
        provider,
        wallet,
        network,
        members: [pubKeyHash],
        threshold: 1,
      });
      await waitForTx(provider, await signAndSubmit(walletSettings.built));
      const walletSettingsUtxos = await provider.fetchAddressUTxOs(walletSettings.address);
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
        seedUtxo: utxosWallet[0].input,
        settingsPolicy: walletSettings.policyId,
        settingsTokenName: walletSettings.tokenName,
        admin: { kind: "key", hash: pubKeyHash },
        spendingLimitLovelace: 200_000_000n,
      });

      const mintTx = await treasury.mintWalletToken(utxosWallet[0], {
        kind: "key",
        hash: pubKeyHash,
      });
      await waitForTx(provider, await signAndSubmit(mintTx));

      const mintedUtxos = await treasury.fetchTreasuryUtxos();
      expect(mintedUtxos.length).toBeGreaterThan(0);

      const depTx = await treasury.deposit(mintedUtxos[0], 500_000_000n);
      await waitForTx(provider, await signAndSubmit(depTx));

      const utxos = await treasury.fetchTreasuryUtxos();
      expect(utxos.length).toBeGreaterThan(0);

      const now = Date.now();
      const okTx = await treasury.createStreamFromSmartWallet({
        contract,
        treasuryUtxo: utxos[0],
        walletSettingsUtxo: walletSettingsUtxo!,
        beneficiaryAddress: addr,
        amountLovelace: 100_000_000n,
        startTimeMs: now,
        endTimeMs: now + 60_000,
        revocable: true,
        signerKeyHashes: [pubKeyHash],
      });
      const okHash = await signAndSubmit(okTx);
      await waitForTx(provider, okHash);

      const updatedUtxos = await treasury.fetchTreasuryUtxos();
      expect(updatedUtxos.length).toBeGreaterThan(0);

      await expect(
        treasury.createStreamFromSmartWallet({
          contract,
          treasuryUtxo: updatedUtxos[0],
          walletSettingsUtxo: walletSettingsUtxo!,
          beneficiaryAddress: addr,
          amountLovelace: 250_000_000n,
          startTimeMs: now,
          endTimeMs: now + 60_000,
          revocable: true,
          signerKeyHashes: [pubKeyHash],
        }),
      ).rejects.toThrow();
    },
    180_000,
  );
});
