import { describe, expect, it } from "vitest";
import type { DecodedStream } from "liquivest-off-chain";

import {
  calcImpliedYield,
  cardanoscanBase,
  decodeAssetLabel,
  fmtAda,
  fmtAdaLive,
  hexToAscii,
  isStreamFullySolvent,
  shortHash,
  vestedQuantity,
} from "./utils.ts";

function makeStream(opts: {
  lovelace: bigint;
  total: bigint;
  startTime: number;
  endTime: number;
  policyId?: string;
  assetName?: string;
  tokenInUtxo?: bigint;
  askAmount?: bigint;
  askPolicy?: string;
  askName?: string;
}): DecodedStream {
  const policyId = opts.policyId ?? "";
  const assetName = opts.assetName ?? "";
  const amount = [{ unit: "lovelace", quantity: opts.lovelace.toString() }];
  if (policyId || assetName) {
    amount.push({
      unit: `${policyId}${assetName}`,
      quantity: (opts.tokenInUtxo ?? 0n).toString(),
    });
  }
  return {
    utxo: {
      input: { txHash: "a".repeat(64), outputIndex: 0 },
      output: { address: "addr_test1stream", amount },
    },
    lovelace: opts.lovelace,
    datum: {
      schedule: {
        locker: { kind: "key", hash: "1".repeat(56) },
        beneficiary: { kind: "key", hash: "2".repeat(56) },
        beneficiaryStake: null,
        vesting: [{ policyId, assetName, total: opts.total }],
        startTime: opts.startTime,
        endTime: opts.endTime,
        revocable: false,
      },
      revocable: false,
      buyout:
        opts.askAmount !== undefined
          ? {
              askAmount: opts.askAmount,
              askPolicy: opts.askPolicy ?? "",
              askName: opts.askName ?? "",
              deadline: null,
            }
          : null,
    },
  } as unknown as DecodedStream;
}

describe("frontend utils", () => {
  it("formats ADA, hashes, asset labels, and cardanoscan URLs", () => {
    expect(fmtAda(12_345_678n)).toBe("12.35");
    expect(fmtAdaLive(12_345_678n)).toBe("12.3457");
    expect(hexToAscii("")).toBe("ADA");
    expect(hexToAscii("745553444d")).toBe("tUSDM");
    expect(decodeAssetLabel("", "")).toBe("ADA");
    expect(decodeAssetLabel("a".repeat(56), "745553444d")).toBe("tUSDM");
    expect(shortHash("abcdef1234567890", 4, 4)).toBe("abcd...7890");
    expect(cardanoscanBase("mainnet")).toBe("https://cardanoscan.io");
    expect(cardanoscanBase("preprod")).toBe("https://preprod.cardanoscan.io");
  });

  it("computes linear vestedQuantity accurately", () => {
    expect(vestedQuantity(1000n, 100, 200, 50)).toBe(0n);
    expect(vestedQuantity(1000n, 100, 200, 150)).toBe(500n);
    expect(vestedQuantity(1000n, 100, 200, 250)).toBe(1000n);
  });

  it("computes implied yield and clamps extreme APR", () => {
    const nowMs = 1_000_000;
    const thirtyDays = 30 * 86_400_000;
    const y = calcImpliedYield({
      remainingLovelace: 100_000_000n,
      askLovelace: 90_000_000n,
      endTimeMs: nowMs + thirtyDays,
      nowMs,
    });
    expect(y.netProfitLovelace).toBe(10_000_000n);
    expect(y.discountPct).toBeCloseTo(10, 4);
    expect(y.roiPct).toBeCloseTo(11.1111, 3);
    expect(y.impliedAprPct).toBeGreaterThan(100);

    const extreme = calcImpliedYield({
      remainingLovelace: 100_000_000n,
      askLovelace: 1_000_000n,
      endTimeMs: nowMs + 1_000,
      nowMs,
    });
    expect(extreme.impliedAprPct).toBe(9999);
  });

  it("checks stream solvency for ADA and native token streams", () => {
    const start = 1000;
    const end = 2000;
    const mid = 1500;

    expect(
      isStreamFullySolvent(
        makeStream({ lovelace: 500n, total: 1000n, startTime: start, endTime: end }),
        mid,
      ),
    ).toBe(true);

    expect(
      isStreamFullySolvent(
        makeStream({ lovelace: 499n, total: 1000n, startTime: start, endTime: end }),
        mid,
      ),
    ).toBe(false);

    expect(
      isStreamFullySolvent(
        makeStream({
          lovelace: 2_000_000n,
          total: 1000n,
          startTime: start,
          endTime: end,
          policyId: "b".repeat(56),
          assetName: "745553444d",
          tokenInUtxo: 500n,
        }),
        mid,
      ),
    ).toBe(true);

    expect(
      isStreamFullySolvent(
        makeStream({
          lovelace: 10_000_000n,
          total: 10_000_000n,
          startTime: start,
          endTime: end,
          askAmount: 12_000_000n,
        }),
        mid,
      ),
    ).toBe(false);
  });
});
