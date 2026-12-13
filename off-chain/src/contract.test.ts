import { describe, expect, it } from "vitest";
import { vestedQuantity } from "@contracts-library/meshjs";

import {
  computeBuyoutSplit,
  LiquiVestContract,
  type StreamDatum,
  streamDatumToData,
  streamRedeemer,
} from "./contract.js";

describe("LiquiVestContract pure helpers", () => {
  it("computeBuyoutSplit applies 30 bps on large streams", () => {
    const { fee, sellerNet } = computeBuyoutSplit(1_000_000_000n, 30);
    expect(fee).toBe(3_000_000n);
    expect(sellerNet).toBe(997_000_000n);
  });

  it("computeBuyoutSplit enforces 1.5 ADA min-UTxO floor on small streams", () => {
    const { fee, sellerNet } = computeBuyoutSplit(100_000_000n, 30);
    expect(fee).toBe(1_500_000n);
    expect(sellerNet).toBe(98_500_000n);
  });

  it("computeBuyoutSplit returns 0 fee when buyoutFeeBps is 0", () => {
    const { fee, sellerNet } = computeBuyoutSplit(100_000_000n, 0);
    expect(fee).toBe(0n);
    expect(sellerNet).toBe(100_000_000n);
  });

  it("encodes StreamDatum and redeemers with Plutus V3 constructors", () => {
    const datum: StreamDatum = {
      schedule: {
        beneficiary: { kind: "key", hash: "11".repeat(28) },
        locker: { kind: "key", hash: "22".repeat(28) },
        vesting: [{ policyId: "", assetName: "", total: 100_000_000n }],
        startTime: 1000,
        endTime: 2000,
        recoveryTime: 3000,
      },
      revocable: true,
      buyoutAsk: 90_000_000n,
      buyoutDeadline: 5_000,
    };
    const data = streamDatumToData(datum);
    expect(data).toBeDefined();
    expect(streamRedeemer.claim()).toEqual({ alternative: 0, fields: [] });
    expect(streamRedeemer.confirmStream()).toEqual({ alternative: 3, fields: [] });
    expect(streamRedeemer.cancelBuyout()).toEqual({ alternative: 5, fields: [] });
  });

  it("computes linear vestedQuantity for Fair Clawback", () => {
    const vested = vestedQuantity(100_000_000n, 1000, 2000, 1500);
    expect(vested).toBe(50_000_000n);
    expect(typeof LiquiVestContract).toBe("function");
  });

  it("instantiates LiquiVestContract from bundled blueprint and derives stream address", () => {
    const mockProvider = {} as never;
    const mockWallet = {} as never;
    const contract = new LiquiVestContract({
      provider: mockProvider,
      network: "preprod",
      wallet: mockWallet,
      settings: {
        policyId: "11".repeat(28),
        tokenName: "73657474696e6773",
        address: "addr_test1...",
      },
    });
    expect(contract.streamScriptHash).toMatch(/^[0-9a-f]{56}$/i);
    expect(contract.getStreamAddress("22".repeat(28))).toMatch(/^addr_test1/);
  });

  it("validates createStream invariants before building", async () => {
    const mockProvider = {} as never;
    const mockWallet = {} as never;
    const contract = new LiquiVestContract({
      provider: mockProvider,
      network: "preprod",
      wallet: mockWallet,
      settings: {
        policyId: "11".repeat(28),
        tokenName: "73657474696e6773",
        address: "addr_test1...",
      },
    });
    const base = {
      beneficiaryAddress: "addr_test1vpz7q8x9k2m4n5p6r7s8t9u0v1w2x3y4z5a6b7c8d9e0fghjklmn",
      amountLovelace: 5_000_000n,
      startTimeMs: 1_000,
      endTimeMs: 2_000,
      recoveryTimeMs: 3_000,
      revocable: true,
    } as const;

    await expect(contract.createStream({ ...base, amountLovelace: 0n })).rejects.toThrow(
      /Each vesting asset quantity must be > 0|amountLovelace must be greater than 0/,
    );
    await expect(contract.createStream({ ...base, amountLovelace: 1_000_000n })).rejects.toThrow(
      /min UTxO/,
    );
    await expect(contract.createStream({ ...base, startTimeMs: 2_000, endTimeMs: 2_000 })).rejects.toThrow(
      /startTimeMs must be before endTimeMs/,
    );
    await expect(contract.createStream({ ...base, recoveryTimeMs: 2_000 })).rejects.toThrow(
      /recoveryTimeMs must be after endTimeMs/,
    );
    await expect(
      contract.createStream({ ...base, beneficiaryAddress: "not-an-address" }),
    ).rejects.toThrow(/beneficiaryAddress is invalid/);
  });

  it("derives and validates seller/fee collector addresses for buyout flows", async () => {
    const mockProvider = {} as never;
    const mockWallet = {} as never;
    const contract = new LiquiVestContract({
      provider: mockProvider,
      network: "preprod",
      wallet: mockWallet,
      settings: {
        policyId: "11".repeat(28),
        tokenName: "73657474696e6773",
        address: "addr_test1...",
      },
    });

    const beneficiaryHash = "11".repeat(28);
    const feeCollectorHash = "22".repeat(28);
    const otherHash = "33".repeat(28);
    const datum = {
      schedule: {
        beneficiary: { kind: "key", hash: beneficiaryHash },
        locker: { kind: "key", hash: "44".repeat(28) },
        vesting: [{ policyId: "", assetName: "", total: 10_000_000n }],
        startTime: 1,
        endTime: 2,
        recoveryTime: 3,
      },
      revocable: false,
      buyoutAsk: 5_000_000n,
      buyoutDeadline: null,
    } as any;

    const expectedSeller = (contract as any).addressForCredential(datum.schedule.beneficiary);
    const expectedFeeCollector = (contract as any).addressForCredential({ kind: "key", hash: feeCollectorHash });
    const wrong = (contract as any).addressForCredential({ kind: "key", hash: otherHash });

    expect(contract.resolveSellerAddress(datum)).toBe(expectedSeller);
    expect(() => contract.resolveSellerAddress(datum, wrong)).toThrow(/sellerAddress does not match/);

    (contract as any).fetchSettingsRef = async () => ({ utxo: {}, params: { buyoutFeeBps: 30, feeCollector: feeCollectorHash } });
    await expect(contract.resolveFeeCollectorAddress()).resolves.toEqual({ address: expectedFeeCollector, hash: feeCollectorHash });
    await expect(contract.resolveFeeCollectorAddress(wrong)).rejects.toThrow(/feeCollectorAddress does not match/);
  });

  it("encodes splitStream redeemer and validates splitBps bounds and totals", async () => {
    expect(streamRedeemer.splitStream(2500)).toEqual({ alternative: 10, fields: [2500] });

    const mockProvider = {} as never;
    const mockWallet = {} as never;
    const contract = new LiquiVestContract({
      provider: mockProvider,
      network: "preprod",
      wallet: mockWallet,
      settings: {
        policyId: "11".repeat(28),
        tokenName: "73657474696e6773",
        address: "addr_test1...",
      },
    });

    const dummyUtxo = {
      input: { txHash: "aa".repeat(32), outputIndex: 0 },
      output: {
        address: contract.getStreamAddress("22".repeat(28)),
        amount: [{ unit: "lovelace", quantity: "40000000" }],
        plutusData: "",
      },
    } as any;

    await expect(contract.splitStream({ streamUtxo: dummyUtxo, splitBps: 500 })).rejects.toThrow(
      /splitBps must be an integer between 1000/,
    );
    await expect(contract.splitStream({ streamUtxo: dummyUtxo, splitBps: 9500 })).rejects.toThrow(
      /splitBps must be an integer between 1000/,
    );

    const datum: StreamDatum = {
      schedule: {
        beneficiary: { kind: "key", hash: "11".repeat(28) },
        locker: { kind: "key", hash: "22".repeat(28) },
        vesting: [{ policyId: "", assetName: "", total: 40_000_000n }],
        startTime: 1000,
        endTime: 2000,
        recoveryTime: 3000,
      },
      revocable: false,
      buyoutAsk: null,
      buyoutDeadline: null,
    };

    let capturedParts: any[] = [];
    (contract as any).decodeStreamUtxo = () => ({ utxo: dummyUtxo, datum, lovelace: 40_000_000n });
    (contract as any).builder = {
      build: async (parts: any[]) => {
        capturedParts = parts;
        return { unsignedTx: "mock" };
      },
    };

    await contract.splitStream({ streamUtxo: dummyUtxo, splitBps: 2500 });
    const outputs = capturedParts.filter((p) => p.kind === "output");
    expect(outputs).toHaveLength(2);
    expect(outputs[0].output.amount.coin).toBe("10000001");
    expect(outputs[1].output.amount.coin).toBe("30000001");
  });

  it("sorts multi-asset bundles (ADA + tUSDM) and builds createBatchStreams atomically", async () => {
    const mockProvider = {} as never;
    const mockWallet = {} as never;
    const contract = new LiquiVestContract({
      provider: mockProvider,
      network: "preprod",
      wallet: mockWallet,
      settings: {
        policyId: "11".repeat(28),
        tokenName: "73657474696e6773",
        address: "addr_test1...",
      },
    });

    await expect(contract.createBatchStreams([])).rejects.toThrow(/At least one stream item/);

    const benAddr = (contract as any).addressForCredential({ kind: "key", hash: "33".repeat(28) });
    const lockerAddr = (contract as any).addressForCredential({ kind: "key", hash: "44".repeat(28) });
    let capturedParts: any[] = [];
    (contract as any).builder = {
      readPayer: async () => ({ changeAddress: lockerAddr }),
      build: async (parts: any[]) => {
        capturedParts = parts;
        return { unsignedTx: "mock-batch" };
      },
    };

    const tusdmPolicy = "ab".repeat(28);
    const tusdmHex = "745553444d";
    await contract.createBatchStreams([
      {
        beneficiaryAddress: benAddr,
        assets: [
          { policyId: tusdmPolicy, assetName: tusdmHex, quantity: 5_000n },
          { policyId: "", assetName: "", quantity: 2_000_000n },
        ],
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
    // First output must have ADA ("") sorted before tUSDM policyId
    expect(capturedParts[0].output.amount.coin).toBe("2000000");
    expect(capturedParts[0].output.amount.multiasset[tusdmPolicy][tusdmHex]).toBe("5000");
    expect(capturedParts[1].output.amount.coin).toBe("10000000");
  });
});
