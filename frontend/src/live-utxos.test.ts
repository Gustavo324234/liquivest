import { describe, expect, it, vi } from "vitest";
import type { BrowserWallet, UTxO } from "@meshsdk/core";

import {
  LiveUtxoError,
  filterLiveUtxos,
  isPureAdaCollateral,
  wrapWalletLiveUtxos,
} from "./live-utxos.ts";

function makeUtxo(
  txHash: string,
  outputIndex: number,
  amount: Array<{ unit: string; quantity: string }>,
): UTxO {
  return {
    input: { txHash, outputIndex },
    output: { address: "addr_test1test", amount },
  };
}

describe("live-utxos", () => {
  it("detects valid pure-ADA collateral >= 5 ADA", () => {
    expect(isPureAdaCollateral(makeUtxo("a".repeat(64), 0, [{ unit: "lovelace", quantity: "5000000" }]))).toBe(true);
    expect(isPureAdaCollateral(makeUtxo("a".repeat(64), 0, [{ unit: "lovelace", quantity: "4999999" }]))).toBe(false);
    expect(
      isPureAdaCollateral(
        makeUtxo("a".repeat(64), 0, [
          { unit: "lovelace", quantity: "10000000" },
          { unit: `${"b".repeat(56)}745553444d`, quantity: "100" },
        ]),
      ),
    ).toBe(false);
  });

  it("filters spent UTxOs and deduplicates fetchUTxOs calls by txHash", async () => {
    const h1 = "1".repeat(64);
    const h2 = "2".repeat(64);
    const u1a = makeUtxo(h1, 0, [{ unit: "lovelace", quantity: "5000000" }]);
    const u1b = makeUtxo(h1, 1, [{ unit: "lovelace", quantity: "6000000" }]);
    const u2a = makeUtxo(h2, 0, [{ unit: "lovelace", quantity: "7000000" }]);

    const fetchUTxOs = vi.fn(async (txHash: string) => {
      if (txHash === h1) return [u1b];
      if (txHash === h2) return [];
      return [];
    });

    const live = await filterLiveUtxos([u1a, u1b, u2a], {
      provider: { fetchUTxOs },
    });

    expect(fetchUTxOs).toHaveBeenCalledTimes(2);
    expect(live).toEqual([u1b]);
  });

  it("throws LiveUtxoError when the provider fails or returns invalid data", async () => {
    const u = makeUtxo("3".repeat(64), 0, [{ unit: "lovelace", quantity: "5000000" }]);

    await expect(
      filterLiveUtxos([u], {
        provider: {
          fetchUTxOs: async () => {
            throw new Error("boom");
          },
        },
      }),
    ).rejects.toBeInstanceOf(LiveUtxoError);

    await expect(
      filterLiveUtxos([u], {
        provider: {
          fetchUTxOs: async () => "not-an-array" as unknown as UTxO[],
        },
      }),
    ).rejects.toBeInstanceOf(LiveUtxoError);
  });

  it("wraps BrowserWallet so stale collateral falls back to the smallest live pure-ADA UTxO >= 5 ADA", async () => {
    const hSpent = "4".repeat(64);
    const hLive = "5".repeat(64);
    const spentCollat = makeUtxo(hSpent, 0, [{ unit: "lovelace", quantity: "5000000" }]);
    const tooSmall = makeUtxo(hLive, 0, [{ unit: "lovelace", quantity: "2000000" }]);
    const largeAda = makeUtxo(hLive, 1, [{ unit: "lovelace", quantity: "20000000" }]);
    const smallCollat = makeUtxo(hLive, 2, [{ unit: "lovelace", quantity: "5000000" }]);

    const rawWallet = {
      getUtxos: vi.fn(async () => [spentCollat, tooSmall, largeAda, smallCollat]),
      getCollateral: vi.fn(async () => [spentCollat]),
      getChangeAddress: vi.fn(async () => "addr_test1change"),
    } as unknown as BrowserWallet;

    const wrapped = wrapWalletLiveUtxos(rawWallet, {
      provider: {
        fetchUTxOs: async (txHash: string) =>
          txHash === hLive ? [tooSmall, largeAda, smallCollat] : [],
      },
    });

    const utxos = await wrapped.getUtxos();
    expect(utxos).toEqual([tooSmall, largeAda, smallCollat]);

    const collateral = await wrapped.getCollateral();
    expect(collateral).toEqual([smallCollat]);

    expect(await wrapped.getChangeAddress()).toBe("addr_test1change");
  });
});
