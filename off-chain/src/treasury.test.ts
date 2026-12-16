import { describe, expect, it } from "vitest";

import { launchWalletConfigSettings } from "./treasury.js";
import { MAINNET_MIN_APPLY_DELAY_MS } from "./settings.js";
import {
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
  TxBuildError,
  type UTxO,
} from "@meshsdk/core";

import {
  DEFAULT_TREASURY_MAX_FEE,
  fundingFee,
  SmartWalletTreasury,
  streamDatumAdminLockerCheck,
  TREASURY_MIN_LOVELACE,
  treasuryContinuation,
} from "./treasury.js";

describe("SmartWalletTreasury (LV-09)", () => {
  const adminKey = { kind: "key" as const, hash: "aa".repeat(28) };
  const adminMultisig = { kind: "script" as const, hash: "bb".repeat(28) };
  const liquivestHash = "cc".repeat(28);
  const daoStakeHash = "dd".repeat(28);
  const liquivestStreamAddr = serializeAddressObj(
    scriptAddress(liquivestHash, daoStakeHash, false),
    0,
  );

  function makeTreasury(admin: typeof adminKey | typeof adminMultisig = adminKey) {
    return new SmartWalletTreasury({
      provider: {} as never,
      network: "preprod",
      wallet: {} as never,
      seedUtxo: { txHash: "11".repeat(32), outputIndex: 0 },
      settingsPolicy: "22".repeat(28),
      settingsTokenName: "77616c6c65742d73657474696e6773",
      admin,
      liquivestScriptHash: liquivestHash,
      liquivestStreamAddress: liquivestStreamAddr,
      maxFeeLovelace: DEFAULT_TREASURY_MAX_FEE,
    });
  }

  it("deterministically derives walletScript and all 3 delegated withdraw-0 spender scripts", () => {
    const t1 = makeTreasury(adminKey);
    const t2 = makeTreasury(adminKey);
    expect(t1.walletScriptHash).toBe(t2.walletScriptHash);
    expect(t1.walletAddress).toBe(t2.walletAddress);
    expect(t1.spenderScripts).toHaveLength(3);
    expect(t1.walletDatum.spenders).toHaveLength(3);
    expect(t1.walletDatum.spenders.every((s) => s.data === 0)).toBe(true);

    const tMultisig = makeTreasury(adminMultisig);
    expect(tMultisig.walletScriptHash).not.toBe(t1.walletScriptHash);
    expect(tMultisig.spenderScripts).toHaveLength(3);
  });

  it("pins schedule.locker == admin and buyout == None in streamDatumAdminLockerCheck", () => {
    const check = streamDatumAdminLockerCheck(adminKey, false);
    expect(check.kind).toBe("constr");
    if (check.kind === "constr") {
      expect(check.index).toBe(0);
      expect(check.fields).toHaveLength(4);
      const scheduleCheck = check.fields[0];
      expect(scheduleCheck.kind).toBe("constr");
      if (scheduleCheck.kind === "constr") {
        expect(scheduleCheck.fields[1].kind).toBe("equals");
      }
      expect(check.fields[3]).toEqual({ kind: "equals", value: { alternative: 1, fields: [] } });
    }
  });

  it("computes exact treasuryContinuation for ADA and native tokens and rejects insufficient funds", () => {
    const tusdmUnit = `${"ab".repeat(28)}745553444d`;
    const nftUnit = `${"cc".repeat(28)}6c6971756976657374`;
    const walletUtxo: UTxO = {
      input: { txHash: "33".repeat(32), outputIndex: 0 },
      output: {
        address: "addr_test1...",
        amount: [
          { unit: "lovelace", quantity: "50000000" },
          { unit: nftUnit, quantity: "1" },
          { unit: tusdmUnit, quantity: "10000" },
        ],
      },
    };

    const next = treasuryContinuation(
      walletUtxo,
      { lovelace: 2_000_000n, [tusdmUnit]: 4_000n },
      500_000n,
    );
    expect(next).toEqual([
      { unit: "lovelace", quantity: "47500000" },
      { unit: nftUnit, quantity: "1" },
      { unit: tusdmUnit, quantity: "6000" },
    ]);

    // Reject if lovelace falls below TREASURY_MIN_LOVELACE
    expect(() =>
      treasuryContinuation(
        walletUtxo,
        { lovelace: 50_000_000n - TREASURY_MIN_LOVELACE + 1n },
        0n,
      ),
    ).toThrow(/below its floor/);

    // Reject if token balance is insufficient
    expect(() =>
      treasuryContinuation(walletUtxo, { [tusdmUnit]: 10_001n }, 0n),
    ).toThrow(/Treasury holds 10000/);
  });

  it("funds a LiquiVest stream with locker == admin (never walletScriptHash) and zero external change", async () => {
    const treasury = makeTreasury(adminKey);
    const nftUnit = `${treasury.walletScriptHash}${treasury.walletTokenName}`;
    const tusdmPolicy = "ab".repeat(28);
    const tusdmName = "745553444d";
    const tusdmUnit = `${tusdmPolicy}${tusdmName}`;

    const treasuryUtxo: UTxO = {
      input: { txHash: "44".repeat(32), outputIndex: 0 },
      output: {
        address: treasury.walletAddress,
        amount: [
          { unit: "lovelace", quantity: "100000000" },
          { unit: nftUnit, quantity: "1" },
          { unit: tusdmUnit, quantity: "50000" },
        ],
      },
    };
    const settingsUtxo: UTxO = {
      input: { txHash: "55".repeat(32), outputIndex: 0 },
      output: {
        address: serializeAddressObj(scriptAddress("22".repeat(28)), 0),
        amount: [{ unit: "lovelace", quantity: "2000000" }],
      },
    };
    const collateralUtxo: UTxO = {
      input: { txHash: "66".repeat(32), outputIndex: 0 },
      output: {
        address: serializeAddressObj(pubKeyAddress("77".repeat(28)), 0),
        amount: [{ unit: "lovelace", quantity: "5000000" }],
      },
    };
    const benAddr = serializeAddressObj(
      pubKeyAddress("88".repeat(28), "99".repeat(28), false),
      0,
    );

    let capturedParts: any[] = [];
    let capturedOptions: any = null;
    (treasury.builder as any).build = async (parts: any[], opts: any) => {
      capturedParts = parts;
      capturedOptions = opts;
      return { unsignedTx: "mock-treasury-spend" };
    };

    await treasury.createStreamFromSmartWallet({
      treasuryUtxo,
      walletSettingsUtxo: settingsUtxo,
      beneficiaryAddress: benAddr,
      asset: { policyId: tusdmPolicy, assetName: tusdmName, quantity: 20_000n },
      startTimeMs: 1000,
      endTimeMs: 5000,
      revocable: true,
      signerKeyHashes: ["aa".repeat(28)],
      collateralUtxo,
    });

    // Zero external change output: canSelect returns false
    expect(capturedOptions.canSelect()).toBe(false);

    const outputs = capturedParts.filter((p) => p.kind === "output");
    expect(outputs).toHaveLength(2);
    const streamOut = outputs.find((o) => o.output.address === liquivestStreamAddr);
    expect(streamOut).toBeDefined();
    expect(streamOut.output.amount.multiasset[tusdmPolicy][tusdmName]).toBe("20000");

    // Verify locker == admin (NOT walletScriptHash)
    const datumJson = JSON.stringify(streamOut.output, (_, v) =>
      typeof v === "bigint" ? v.toString() : v,
    );
    expect(datumJson).toContain(adminKey.hash);
    expect(datumJson).not.toContain(treasury.walletScriptHash);
    expect(datumJson).toContain("99".repeat(28));
  });

  it("fundingFee solves exact fee in two passes and enforces maxFee cap", async () => {
    const makeFeeTooLow = (minFee: bigint, actualFee: bigint) =>
      Object.assign(new TxBuildError("FEE_TOO_LOW", "fee too low"), {
        details: { minFee, actualFee },
      });

    let calls = 0;
    const res = await fundingFee(async (fee) => {
      calls++;
      if (fee < 450_000n) {
        throw makeFeeTooLow(450_000n, fee);
      }
      return { fee } as never;
    }, 2_000_000n);
    expect(calls).toBe(2);
    expect((res as any).fee).toBe(450_000n);

    await expect(
      fundingFee(async () => {
        throw makeFeeTooLow(3_500_000n, 0n);
      }, 2_000_000n),
    ).rejects.toThrow(/exceeding fee_cap/);
  });
});


describe("launchWalletConfigSettings mainnet guards (VF-06)", () => {
  it("rejects mainnet with single key credential and with applyDelay 0", async () => {
    await expect(
      launchWalletConfigSettings({
        provider: {} as never,
        wallet: {} as never,
        network: "mainnet",
        members: ["aa".repeat(28)],
        threshold: 1,
        applyDelay: 0,
        authCredential: { kind: "script", hash: "bb".repeat(28) },
      }),
    ).rejects.toThrow(/applyDelay >= 86400000/);

    await expect(
      launchWalletConfigSettings({
        provider: {} as never,
        wallet: {} as never,
        network: "mainnet",
        members: ["aa".repeat(28)],
        threshold: 1,
        applyDelay: MAINNET_MIN_APPLY_DELAY_MS,
      }),
    ).rejects.toThrow(/kind 'script'/);
  });

  it("accepts mainnet multisig credential with 24h delay (post-guard builder error is expected with dummy wallet)", async () => {
    const p = launchWalletConfigSettings({
      provider: {} as never,
      wallet: {} as never,
      network: "mainnet",
      members: ["aa".repeat(28)],
      threshold: 1,
      applyDelay: MAINNET_MIN_APPLY_DELAY_MS,
      authCredential: { kind: "script", hash: "bb".repeat(28) },
    });
    await expect(p).rejects.not.toThrow(/Mainnet WalletConfig deployment requires/);
  });
});
