import { describe, expect, it, vi } from "vitest";
import {
  type NativeScript,
  mOutputReference,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
  serializeData,
  type UTxO,
} from "@meshsdk/core";
import { vestedQuantity } from "@contracts-library/meshjs";

import {
  buildAddressFromCredentials,
  computeBuyoutSplit,
  computeFeeSplit,
  decodeStreamDatum,
  DEFAULT_TOKEN_COMPANION_LOVELACE,
  MIN_FEE_UTXO_LOVELACE,
  LiquiVestContract,
  type StreamDatum,
  streamDatumToData,
  streamRedeemer,
} from "./contract.js";

function makeContract(referenceScriptUtxo?: UTxO) {
  return new LiquiVestContract({
    provider: {} as never,
    network: "preprod",
    wallet: {} as never,
    settings: {
      policyId: "11".repeat(28),
      tokenName: "73657474696e6773",
      address: "addr_test1...",
    },
    referenceScriptUtxo,
  });
}

describe("LiquiVestContract SDK (LV-08)", () => {
  it("computeFeeSplit uses exact integer ceiling for ADA and native tokens", () => {
    // 1000 ADA * 30 bps = 3 ADA exact
    expect(computeFeeSplit(1_000_000_000n, true, 30)).toEqual({
      fee: 3_000_000n,
      sellerNet: 997_000_000n,
    });

    // Ceiling test: (1_000_000_001 * 30 + 9999) / 10000 = 3_000_001
    expect(computeFeeSplit(1_000_000_001n, true, 30)).toEqual({
      fee: 3_000_001n,
      sellerNet: 997_000_000n,
    });

    // 1.5 ADA floor on small ADA stream
    expect(computeBuyoutSplit(100_000_000n, 30)).toEqual({
      fee: 1_500_000n,
      sellerNet: 98_500_000n,
    });

    // Native token (tUSDM) ceiling: 100 * 30 bps = 0.3 -> ceil = 1 unit
    expect(computeFeeSplit(100n, false, 30)).toEqual({
      fee: 1n,
      sellerNet: 99n,
    });

    // Native token (tUSDM) large: 100_000 * 30 bps = 300
    expect(computeFeeSplit(100_000n, false, 30)).toEqual({
      fee: 300n,
      sellerNet: 99_700n,
    });

    // Zero fee regime
    expect(computeFeeSplit(100_000_000n, true, 0)).toEqual({
      fee: 0n,
      sellerNet: 100_000_000n,
    });
    expect(computeFeeSplit(50n, false, 0)).toEqual({
      fee: 0n,
      sellerNet: 50n,
    });
  });

  it("round-trips StreamDatum CBOR with beneficiaryStake and BuyoutTerms", () => {
    const tusdmPolicy = "ab".repeat(28);
    const tusdmName = "745553444d";
    const datum: StreamDatum = {
      schedule: {
        beneficiary: { kind: "key", hash: "11".repeat(28) },
        locker: { kind: "script", hash: "22".repeat(28) },
        vesting: [{ policyId: "", assetName: "", total: 100_000_000n }],
        startTime: 1000,
        endTime: 2000,
        recoveryTime: 3000,
      },
      beneficiaryStake: { kind: "key", hash: "33".repeat(28) },
      revocable: false,
      buyout: {
        askPolicy: tusdmPolicy,
        askName: tusdmName,
        askAmount: 95_000n,
        deadline: 1800,
      },
    };
    const cbor = serializeData(streamDatumToData(datum));
    const decoded = decodeStreamDatum(cbor);
    expect(decoded).toEqual(datum);
  });

  it("encodes all 10 frozen Plutus V3 redeemers (Constr 0..9)", () => {
    expect(streamRedeemer.claim()).toEqual({ alternative: 0, fields: [] });
    expect(streamRedeemer.cancel()).toEqual({ alternative: 1, fields: [] });
    expect(streamRedeemer.revoke()).toEqual({ alternative: 2, fields: [] });
    expect(streamRedeemer.confirmStream()).toEqual({ alternative: 3, fields: [] });
    expect((streamRedeemer.listForBuyout({
      askPolicy: "",
      askName: "",
      askAmount: 5_000_000n,
      deadline: null,
    }) as { alternative: number }).alternative).toBe(4);
    expect(streamRedeemer.cancelBuyout()).toEqual({ alternative: 5, fields: [] });
    expect((streamRedeemer.buyoutStream({ kind: "key", hash: "11".repeat(28) }, null) as { alternative: number }).alternative).toBe(6);
    expect((streamRedeemer.transferBeneficiary({ kind: "script", hash: "22".repeat(28) }, null) as { alternative: number }).alternative).toBe(7);
    expect(streamRedeemer.splitStream(2500)).toEqual({ alternative: 8, fields: [2500] });
    expect(streamRedeemer.mutualEarlySettle(95_000_000n)).toEqual({
      alternative: 9,
      fields: [95_000_000n],
    });
    expect("topUp" in streamRedeemer).toBe(false);
    expect("acceptOffer" in streamRedeemer).toBe(false);
  });

  it("requires a distinct recipientAddress for mainnet reference script deployments", async () => {
    const contract = new LiquiVestContract({
      provider: {} as never,
      network: "mainnet",
      wallet: {} as never,
      settings: {
        policyId: "11".repeat(28),
        tokenName: "73657474696e6773",
        address: "addr1_test_settings",
      },
    });
    const payerAddr = serializeAddressObj(pubKeyAddress("11".repeat(28)), 1);
    (contract.builder as any).readPayer = async () => ({ changeAddress: payerAddr });
    (contract.builder as any).build = async () => ({ unsignedTx: "mock" });

    await expect(contract.deployReferenceScript()).rejects.toThrow(/requires recipientAddress/);
    await expect(contract.deployReferenceScript({ recipientAddress: payerAddr })).rejects.toThrow(
      /must differ from the payer changeAddress/,
    );
  });

  it("falls back to inline script with a single warning when reference UTxO is missing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const contract = makeContract({ txHash: "ab".repeat(32), outputIndex: 0 });
(contract.provider as any).fetchUTxOs = async () => [];
    (contract.provider as any).fetchLatestBlock = async () => ({ time: 1500 });
    let parts: any[] = [];
    (contract.builder as any).build = async (p: any[]) => {
      parts = p;
      return { unsignedTx: "mock" };
    };

    const utxo: UTxO = {
      input: { txHash: "cd".repeat(32), outputIndex: 0 },
      output: {
        address: serializeAddressObj(scriptAddress(contract.streamScriptHash), 0),
        amount: [{ unit: "lovelace", quantity: "5000000" }],
        plutusData: serializeData(
          streamDatumToData({
            schedule: {
              beneficiary: { kind: "key", hash: "11".repeat(28) },
              locker: { kind: "key", hash: "22".repeat(28) },
              vesting: [{ policyId: "", assetName: "", total: 10_000_000n }],
              startTime: 1000,
              endTime: 2000,
              recoveryTime: 3000,
            },
            beneficiaryStake: null,
            revocable: false,
            buyout: null,
          }),
        ),
      },
    };
    await contract.claimStream({ streamUtxo: utxo, nowMs: 1500 });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(
      JSON.stringify(parts, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
    ).toContain(contract.streamScript);
    warn.mockRestore();
  });

  it("computes linear vestedQuantity", () => {
    expect(vestedQuantity(100_000_000n, 1000, 2000, 1500)).toBe(50_000_000n);
  });

  it("deploys CIP-33 reference script and spends using reference UTxO when configured", async () => {
    const contract = makeContract();
    const payerAddr = serializeAddressObj(pubKeyAddress("11".repeat(28)), 0);

    let deployParts: any[] = [];
    (contract.builder as any).readPayer = async () => ({ changeAddress: payerAddr });
    (contract.builder as any).build = async (parts: any[]) => {
      deployParts = parts;
      return { unsignedTx: "mock-deploy-ref" };
    };

    await contract.deployReferenceScript();
    expect(deployParts).toHaveLength(1);
    expect(deployParts[0].kind).toBe("output");
    expect(JSON.stringify(deployParts[0])).toContain(contract.streamScript);

    const refUtxo: UTxO = {
      input: { txHash: "ef".repeat(32), outputIndex: 0 },
      output: {
        address: payerAddr,
        amount: [{ unit: "lovelace", quantity: "45000000" }],
        scriptRef: `8203${contract.streamScript}`,
        scriptHash: contract.streamScriptHash,
      },
    };
    contract.setReferenceScriptUtxo(refUtxo);

    // Spend using CIP-33 reference script
    const dummyStream: UTxO = {
      input: { txHash: "aa".repeat(32), outputIndex: 0 },
      output: {
        address: contract.getStreamAddress("22".repeat(28)),
        amount: [{ unit: "lovelace", quantity: "10000000" }],
        plutusData: serializeData(
          streamDatumToData({
            schedule: {
              beneficiary: { kind: "key", hash: "11".repeat(28) },
              locker: { kind: "key", hash: "22".repeat(28) },
              vesting: [{ policyId: "", assetName: "", total: 10_000_000n }],
              startTime: 1000,
              endTime: 2000,
              recoveryTime: 3000,
            },
            beneficiaryStake: null,
            revocable: true,
            buyout: null,
          }),
        ),
      },
    };

    let confirmParts: any[] = [];
    (contract.builder as any).build = async (parts: any[]) => {
      confirmParts = parts;
      return { unsignedTx: "mock-confirm" };
    };

    await contract.confirmStream({ streamUtxo: dummyStream });
    const spendPart = confirmParts.find((p) => p.kind === "spend");
    expect(spendPart).toBeDefined();
    expect(
      JSON.stringify(spendPart, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
    ).toContain("ef".repeat(32));
  });

  it("supports Native Script Multisig authorization via withdrawal.native", async () => {
    const contract = makeContract();
    const multisigHash = "55".repeat(28);
    const nativeScript: NativeScript = {
      type: "atLeast",
      required: 2,
      scripts: [
        { type: "sig", keyHash: "11".repeat(28) },
        { type: "sig", keyHash: "22".repeat(28) },
      ],
    };

    const dummyStream: UTxO = {
      input: { txHash: "aa".repeat(32), outputIndex: 0 },
      output: {
        address: contract.getStreamAddress("22".repeat(28)),
        amount: [{ unit: "lovelace", quantity: "10000000" }],
        plutusData: serializeData(
          streamDatumToData({
            schedule: {
              beneficiary: { kind: "script", hash: multisigHash },
              locker: { kind: "script", hash: multisigHash },
              vesting: [{ policyId: "", assetName: "", total: 10_000_000n }],
              startTime: 1000,
              endTime: 2000,
              recoveryTime: 3000,
            },
            beneficiaryStake: null,
            revocable: true,
            buyout: null,
          }),
        ),
      },
    };

    let capturedParts: any[] = [];
    (contract.builder as any).build = async (parts: any[]) => {
      capturedParts = parts;
      return { unsignedTx: "mock-multisig" };
    };

    // Without nativeScript, script credential throws
    await expect(contract.confirmStream({ streamUtxo: dummyStream })).rejects.toThrow(
      /provide its NativeScript/,
    );

    // With nativeScript, emits withdrawal.native
    await contract.confirmStream({
      streamUtxo: dummyStream,
      lockerNativeScript: nativeScript,
    });
    const withdrawalPart = capturedParts.find((p) => p.kind === "withdrawal");
    expect(withdrawalPart).toBeDefined();
  });

  it("creates single-asset ADA and tUSDM streams via createBatchStreams preserving beneficiaryStake", async () => {
    const contract = makeContract();
    await expect(contract.createBatchStreams([])).rejects.toThrow(/At least one stream item/);

    const benAddr = buildAddressFromCredentials(
      { kind: "key", hash: "33".repeat(28) },
      { kind: "key", hash: "77".repeat(28) },
      0,
    );
    const lockerAddr = buildAddressFromCredentials(
      { kind: "key", hash: "44".repeat(28) },
      null,
      0,
    );

    let capturedParts: any[] = [];
    (contract.builder as any).readPayer = async () => ({ changeAddress: lockerAddr });
    (contract.builder as any).build = async (parts: any[]) => {
      capturedParts = parts;
      return { unsignedTx: "mock-batch" };
    };

    const tusdmPolicy = "ab".repeat(28);
    const tusdmHex = "745553444d";
    await contract.createBatchStreams([
      {
        beneficiaryAddress: benAddr,
        asset: { policyId: tusdmPolicy, assetName: tusdmHex, quantity: 5_000n },
        startTimeMs: 1_000,
        endTimeMs: 2_000,
        revocable: true,
      },
      {
        beneficiaryAddress: benAddr,
        amountLovelace: 10_000_000n,
        startTimeMs: 1_000,
        endTimeMs: 2_000,
        revocable: false,
      },
    ]);

    expect(capturedParts).toHaveLength(2);
    expect(capturedParts[0].output.amount.coin).toBe(
      String(DEFAULT_TOKEN_COMPANION_LOVELACE),
    );
    expect(capturedParts[0].output.amount.multiasset[tusdmPolicy][tusdmHex]).toBe("5000");
    expect(capturedParts[1].output.amount.coin).toBe("10000000");
  });

  it("builds mutualEarlySettle in native token (tUSDM) with exact ceiling fee", async () => {
    const contract = makeContract();
    const tusdmPolicy = "ab".repeat(28);
    const tusdmHex = "745553444d";
    const feeCollectorAddr = serializeAddressObj(scriptAddress("99".repeat(28)), 0);

    const datum: StreamDatum = {
      schedule: {
        beneficiary: { kind: "key", hash: "11".repeat(28) },
        locker: { kind: "key", hash: "22".repeat(28) },
        vesting: [{ policyId: tusdmPolicy, assetName: tusdmHex, total: 100_000n }],
        startTime: 1000,
        endTime: 10_000,
        recoveryTime: 20_000,
      },
      beneficiaryStake: { kind: "key", hash: "33".repeat(28) },
      revocable: false,
      buyout: null,
    };

    const dummyUtxo: UTxO = {
      input: { txHash: "cc".repeat(32), outputIndex: 0 },
      output: {
        address: contract.getStreamAddress("55".repeat(28)),
        amount: [
          { unit: "lovelace", quantity: "2000000" },
          { unit: `${tusdmPolicy}${tusdmHex}`, quantity: "100000" },
        ],
        plutusData: serializeData(streamDatumToData(datum)),
      },
    };

    let capturedParts: any[] = [];
    (contract as any).fetchSettingsRef = async () => ({
      utxo: {
        input: { txHash: "dd".repeat(32), outputIndex: 0 },
        output: {
          address: contract.getStreamAddress(),
          amount: [{ unit: "lovelace", quantity: "2000000" }],
        },
      },
      params: {
        paused: false,
        buyoutFeeBps: 30,
        feeCollector: feeCollectorAddr,
        maxValidityMs: 600_000,
      },
    });
    (contract.builder as any).build = async (parts: any[]) => {
      capturedParts = parts;
      return { unsignedTx: "mock-mutual-settle-token" };
    };

    const lockerAddress = serializeAddressObj(pubKeyAddress("44".repeat(28)), 0);
    await contract.mutualEarlySettle({
      streamUtxo: dummyUtxo,
      settleAmount: 90_000n,
      lockerAddress,
      nowMs: 2_000,
    });

    const outputs = capturedParts.filter((p) => p.kind === "output");
    expect(outputs).toHaveLength(3);
    // 90_000 * 30 bps = 270 tUSDM fee, 89_730 tUSDM sellerNet, 10_000 tUSDM savings to locker
    expect(outputs[0].output.amount.multiasset[tusdmPolicy][tusdmHex]).toBe("89730");
    expect(outputs[1].output.amount.multiasset[tusdmPolicy][tusdmHex]).toBe("270");
    expect(outputs[1].output.address).toBe(feeCollectorAddr);
    expect(outputs[2].output.address).toBe(lockerAddress);
    expect(outputs[2].output.amount.multiasset[tusdmPolicy][tusdmHex]).toBe("10000");
    expect(outputs[2].output.amount.coin).toBe(String(MIN_FEE_UTXO_LOVELACE));
    expect(outputs[2].output.plutus_data).toEqual({
      type: "DATA",
      value: {
        type: "CBOR",
        hex: serializeData(
          mOutputReference(dummyUtxo.input.txHash, dummyUtxo.input.outputIndex),
        ),
      },
    });
  });

  it("builds mutualEarlySettle in ADA and returns savings to lockerAddress", async () => {
    const contract = makeContract();
    const feeCollectorAddr = serializeAddressObj(scriptAddress("99".repeat(28)), 0);
    const lockerAddress = serializeAddressObj(pubKeyAddress("44".repeat(28)), 0);

    const datum: StreamDatum = {
      schedule: {
        beneficiary: { kind: "key", hash: "11".repeat(28) },
        locker: { kind: "key", hash: "22".repeat(28) },
        vesting: [{ policyId: "", assetName: "", total: 100_000_000n }],
        startTime: 1000,
        endTime: 10_000,
        recoveryTime: 20_000,
      },
      beneficiaryStake: { kind: "key", hash: "33".repeat(28) },
      revocable: false,
      buyout: null,
    };

    const dummyUtxo: UTxO = {
      input: { txHash: "ee".repeat(32), outputIndex: 0 },
      output: {
        address: contract.getStreamAddress("55".repeat(28)),
        amount: [{ unit: "lovelace", quantity: "100000000" }],
        plutusData: serializeData(streamDatumToData(datum)),
      },
    };

    let capturedParts: any[] = [];
    (contract as any).fetchSettingsRef = async () => ({
      utxo: {
        input: { txHash: "dd".repeat(32), outputIndex: 0 },
        output: {
          address: contract.getStreamAddress(),
          amount: [{ unit: "lovelace", quantity: "2000000" }],
        },
      },
      params: { paused: false, buyoutFeeBps: 100, feeCollector: feeCollectorAddr, maxValidityMs: 600_000 },
    });
    (contract.builder as any).build = async (parts: any[]) => {
      capturedParts = parts;
      return { unsignedTx: "mock-mutual-settle-ada" };
    };

    await contract.mutualEarlySettle({
      streamUtxo: dummyUtxo,
      settleAmount: 80_000_000n,
      lockerAddress,
      nowMs: 2_000,
    });

    const outputs = capturedParts.filter((p) => p.kind === "output");
    expect(outputs).toHaveLength(3);
    // 80_000_000 * 1% = 800_000 fee (below min, so min 1_500_000 applies) => sellerNet 78_500_000
    expect(outputs[0].output.amount.coin).toBe("78500000");
    expect(outputs[1].output.amount.coin).toBe("1500000");
    expect(outputs[1].output.address).toBe(feeCollectorAddr);
    expect(outputs[2].output.address).toBe(lockerAddress);
    expect(outputs[2].output.amount.coin).toBe("20000000"); // 100M - 80M savings
    expect(outputs[2].output.plutus_data).toEqual({
      type: "DATA",
      value: {
        type: "CBOR",
        hex: serializeData(
          mOutputReference(dummyUtxo.input.txHash, dummyUtxo.input.outputIndex),
        ),
      },
    });
  });

  it("does not add a locker output when mutualEarlySettle has zero savings", async () => {
    const contract = makeContract();
    const feeCollectorAddr = serializeAddressObj(scriptAddress("99".repeat(28)), 0);
    const lockerAddress = serializeAddressObj(pubKeyAddress("44".repeat(28)), 0);
    const datum: StreamDatum = {
      schedule: {
        beneficiary: { kind: "key", hash: "11".repeat(28) },
        locker: { kind: "key", hash: "22".repeat(28) },
        vesting: [{ policyId: "", assetName: "", total: 100_000_000n }],
        startTime: 1000,
        endTime: 10_000,
        recoveryTime: 20_000,
      },
      beneficiaryStake: { kind: "key", hash: "33".repeat(28) },
      revocable: false,
      buyout: null,
    };
    const dummyUtxo: UTxO = {
      input: { txHash: "ee".repeat(32), outputIndex: 0 },
      output: {
        address: contract.getStreamAddress("55".repeat(28)),
        amount: [{ unit: "lovelace", quantity: "100000000" }],
        plutusData: serializeData(streamDatumToData(datum)),
      },
    };

    let capturedParts: any[] = [];
    (contract as any).fetchSettingsRef = async () => ({
      utxo: {
        input: { txHash: "dd".repeat(32), outputIndex: 0 },
        output: {
          address: contract.getStreamAddress(),
          amount: [{ unit: "lovelace", quantity: "2000000" }],
        },
      },
      params: { paused: false, buyoutFeeBps: 100, feeCollector: feeCollectorAddr, maxValidityMs: 600_000 },
    });
    (contract.builder as any).build = async (parts: any[]) => {
      capturedParts = parts;
      return { unsignedTx: "mock-mutual-settle-zero-savings" };
    };

    await contract.mutualEarlySettle({
      streamUtxo: dummyUtxo,
      settleAmount: 100_000_000n,
      lockerAddress,
      nowMs: 2_000,
    });

    const outputs = capturedParts.filter((p) => p.kind === "output");
    expect(outputs).toHaveLength(2);
    expect(outputs.some((p) => p.output.address === lockerAddress)).toBe(false);
  });
});
