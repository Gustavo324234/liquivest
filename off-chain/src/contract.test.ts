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
});
