import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveScriptHash, type TxWallet } from "@meshsdk/core";
import type { Credential } from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";
import type { GiftCardProvider } from "./contract.js";
import {
  MAINNET_MIN_APPLY_DELAY_MS,
  settingsRefFor,
  type SettingsDeployment,
} from "./settings.js";
import { SmartWalletTreasury } from "./treasury.js";

type DeploymentManifest = {
  network: "preprod" | "mainnet";
  status: string;
  minApplyDelayMs?: number;
  validator: {
    title: string;
    scriptHash: string;
    compiledCodeBytes: number;
  };
  settings: {
    seedUtxo: { txHash: string; outputIndex: number };
    authCredential: Credential;
    applyDelay: number;
    policyId: string;
    tokenName: string;
    address: string;
    deployTxHash?: string;
  } | null;
  referenceScriptUtxo: {
    txHash: string;
    outputIndex: number;
    address: string;
  } | null;
  treasury: {
    seedUtxo: { txHash: string; outputIndex: number };
    settingsPolicy: string;
    settingsTokenName: string;
    admin: Credential;
    liquivestScriptHash: string;
    liquivestStreamAddress: string;
    maxFeeLovelace: number;
    requireRevocable?: boolean;
    walletScriptHash: string;
    walletAddress: string;
    allowListScriptHash: string;
    datumCheckScriptHash: string;
    feeCapScriptHash: string;
  } | null;
};

const noopProvider = {} as GiftCardProvider;
const noopWallet = {} as TxWallet;

function loadManifest(name: "preprod" | "mainnet"): DeploymentManifest {
  const path = resolve(process.cwd(), "..", "deployments", `${name}.json`);
  return JSON.parse(readFileSync(path, "utf-8")) as DeploymentManifest;
}

function getBlueprintValidator(title: string): {
  title: string;
  compiledCode: string;
  hash: string;
} {
  if (!bundledBlueprint) {
    throw new Error("bundledBlueprint is missing; run npm run bundle-blueprint");
  }
  const entry = bundledBlueprint.validators.find((v) => v.title === title);
  if (!entry) {
    throw new Error(`Validator "${title}" not found in bundledBlueprint`);
  }
  const hash = String(entry.hash ?? "");
  return { title: entry.title, compiledCode: entry.compiledCode, hash };
}

function verifyDeploymentManifest(manifest: DeploymentManifest): void {
  const validator = getBlueprintValidator(manifest.validator.title);
  const actualBytes = validator.compiledCode.length / 2;

  if (validator.hash !== manifest.validator.scriptHash) {
    throw new Error(
      `Validator hash drift for ${manifest.network}: manifest=${manifest.validator.scriptHash} blueprint=${validator.hash}`,
    );
  }
  if (actualBytes !== manifest.validator.compiledCodeBytes) {
    throw new Error(
      `Validator size drift for ${manifest.network}: manifest=${manifest.validator.compiledCodeBytes} blueprint=${actualBytes}`,
    );
  }

  if (
    manifest.network === "mainnet" &&
    manifest.minApplyDelayMs !== undefined &&
    manifest.minApplyDelayMs < MAINNET_MIN_APPLY_DELAY_MS
  ) {
    throw new Error(
      `Mainnet minApplyDelayMs (${manifest.minApplyDelayMs}) must be >= ${MAINNET_MIN_APPLY_DELAY_MS}`,
    );
  }

  const networkId = manifest.network === "mainnet" ? 1 : 0;

  if (manifest.settings !== null) {
    const s = manifest.settings;
    if (manifest.network === "mainnet") {
      if (s.authCredential.kind !== "script") {
        throw new Error("Mainnet Settings authCredential must be a multisig script");
      }
      if (s.applyDelay < MAINNET_MIN_APPLY_DELAY_MS) {
        throw new Error(
          `Mainnet Settings applyDelay (${s.applyDelay}) must be >= ${MAINNET_MIN_APPLY_DELAY_MS}`,
        );
      }
    }
    const deployment: SettingsDeployment = {
      seedUtxo: s.seedUtxo,
      authCredential: s.authCredential,
      applyDelay: s.applyDelay,
    };
    const derived = settingsRefFor(deployment, networkId);
    if (derived.policyId !== s.policyId) {
      throw new Error(
        `Settings policyId drift for ${manifest.network}: manifest=${s.policyId} derived=${derived.policyId}`,
      );
    }
    if (derived.tokenName !== s.tokenName) {
      throw new Error(
        `Settings tokenName drift for ${manifest.network}: manifest=${s.tokenName} derived=${derived.tokenName}`,
      );
    }
    if (derived.address !== s.address) {
      throw new Error(
        `Settings address drift for ${manifest.network}: manifest=${s.address} derived=${derived.address}`,
      );
    }
  }

  if (manifest.treasury !== null) {
    const t = manifest.treasury;
    const sw = new SmartWalletTreasury({
      provider: noopProvider,
      network: manifest.network,
      wallet: noopWallet,
      seedUtxo: t.seedUtxo,
      settingsPolicy: t.settingsPolicy,
      settingsTokenName: t.settingsTokenName,
      admin: t.admin,
      liquivestScriptHash: t.liquivestScriptHash,
      liquivestStreamAddress: t.liquivestStreamAddress,
      maxFeeLovelace: t.maxFeeLovelace,
      requireRevocable: t.requireRevocable,
    });

    const allowHash = resolveScriptHash(sw.allowListScript.code, sw.allowListScript.version);
    const datumHash = resolveScriptHash(sw.datumCheckScript.code, sw.datumCheckScript.version);
    const feeCapHash = resolveScriptHash(
      sw.feeCapScriptInstance.code,
      sw.feeCapScriptInstance.version,
    );

    if (sw.walletScriptHash !== t.walletScriptHash) {
      throw new Error("Treasury walletScriptHash drift");
    }
    if (sw.walletAddress !== t.walletAddress) {
      throw new Error("Treasury walletAddress drift");
    }
    if (allowHash !== t.allowListScriptHash) {
      throw new Error("Treasury allowListScriptHash drift");
    }
    if (datumHash !== t.datumCheckScriptHash) {
      throw new Error("Treasury datumCheckScriptHash drift");
    }
    if (feeCapHash !== t.feeCapScriptHash) {
      throw new Error("Treasury feeCapScriptHash drift");
    }
  }
}

describe("deployment manifests anti-drift (LV-21)", () => {
  it("matches compiled liquivest.stream.spend hash and size for preprod.json", () => {
    const manifest = loadManifest("preprod");
    expect(manifest.network).toBe("preprod");
    expect(() => verifyDeploymentManifest(manifest)).not.toThrow();
  });

  it("matches compiled liquivest.stream.spend hash, size, and min delay for mainnet.json", () => {
    const manifest = loadManifest("mainnet");
    expect(manifest.network).toBe("mainnet");
    expect(manifest.minApplyDelayMs).toBeGreaterThanOrEqual(MAINNET_MIN_APPLY_DELAY_MS);
    expect(() => verifyDeploymentManifest(manifest)).not.toThrow();
  });

  it("validates a populated Mainnet Multisig deployment and rejects drift/unsafe settings", () => {
    const base = loadManifest("mainnet");
    const seedUtxo = { txHash: "a".repeat(64), outputIndex: 0 };
    const authCredential: Credential = { kind: "script", hash: "b".repeat(56) };
    const applyDelay = MAINNET_MIN_APPLY_DELAY_MS;
    const derivedSettings = settingsRefFor(
      { seedUtxo, authCredential, applyDelay },
      1,
    );

    const streamHash = base.validator.scriptHash;
    // Enterprise mainnet script address placeholder derived from a valid script hash
    const treasurySeed = { txHash: "c".repeat(64), outputIndex: 1 };
    const admin: Credential = { kind: "script", hash: "d".repeat(56) };
    const streamAddr = derivedSettings.address;
    const sw = new SmartWalletTreasury({
      provider: noopProvider,
      network: "mainnet",
      wallet: noopWallet,
      seedUtxo: treasurySeed,
      settingsPolicy: derivedSettings.policyId,
      settingsTokenName: derivedSettings.tokenName,
      admin,
      liquivestScriptHash: streamHash,
      liquivestStreamAddress: streamAddr,
      maxFeeLovelace: 3_000_000,
    });

    const populated: DeploymentManifest = {
      ...base,
      status: "live",
      settings: {
        seedUtxo,
        authCredential,
        applyDelay,
        policyId: derivedSettings.policyId,
        tokenName: derivedSettings.tokenName,
        address: derivedSettings.address,
      },
      referenceScriptUtxo: {
        txHash: "e".repeat(64),
        outputIndex: 0,
        address: derivedSettings.address,
      },
      treasury: {
        seedUtxo: treasurySeed,
        settingsPolicy: derivedSettings.policyId,
        settingsTokenName: derivedSettings.tokenName,
        admin,
        liquivestScriptHash: streamHash,
        liquivestStreamAddress: streamAddr,
        maxFeeLovelace: 3_000_000,
        walletScriptHash: sw.walletScriptHash,
        walletAddress: sw.walletAddress,
        allowListScriptHash: resolveScriptHash(sw.allowListScript.code, sw.allowListScript.version),
        datumCheckScriptHash: resolveScriptHash(sw.datumCheckScript.code, sw.datumCheckScript.version),
        feeCapScriptHash: resolveScriptHash(
          sw.feeCapScriptInstance.code,
          sw.feeCapScriptInstance.version,
        ),
      },
    };

    expect(() => verifyDeploymentManifest(populated)).not.toThrow();

    // (a) Wrong scriptHash
    expect(() =>
      verifyDeploymentManifest({
        ...populated,
        validator: { ...populated.validator, scriptHash: "0".repeat(56) },
      }),
    ).toThrow(/hash drift/i);

    // (b) Mainnet applyDelay < 24h
    expect(() =>
      verifyDeploymentManifest({
        ...populated,
        settings: { ...populated.settings!, applyDelay: MAINNET_MIN_APPLY_DELAY_MS - 1 },
      }),
    ).toThrow(/applyDelay/i);

    // (c) Mainnet single-key authCredential
    expect(() =>
      verifyDeploymentManifest({
        ...populated,
        settings: {
          ...populated.settings!,
          authCredential: { kind: "key", hash: "1".repeat(56) },
        },
      }),
    ).toThrow(/multisig/i);

    // (d) Drifted settings.policyId
    expect(() =>
      verifyDeploymentManifest({
        ...populated,
        settings: { ...populated.settings!, policyId: "f".repeat(56) },
      }),
    ).toThrow(/policyId drift/i);
  });
});
