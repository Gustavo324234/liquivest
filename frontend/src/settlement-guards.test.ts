import { describe, expect, it } from "vitest";
import { cst } from "@meshsdk/core";

import { assertNoOwnInputs } from "./settlement-guards";

type Ref = { txHash: string; outputIndex: number };

function buildTxCbor(opts: { inputs: Ref[]; collaterals?: Ref[] }): string {
  const bodyCore: Record<string, unknown> = {
    inputs: opts.inputs.map((r) => ({ txId: r.txHash, index: r.outputIndex })),
    outputs: [],
    fee: 500_000n,
  };
  if (opts.collaterals && opts.collaterals.length > 0) {
    bodyCore.collaterals = opts.collaterals.map((r) => ({
      txId: r.txHash,
      index: r.outputIndex,
    }));
  }

  const tx = cst.Transaction.fromCore({
    body: bodyCore as never,
    witness: { signatures: new Map() } as never,
    isValid: true,
  } as never);
  return tx.toCbor();
}

function fakeWallet(opts: {
  utxos?: Ref[];
  collateral?: Ref[] | null; // null => method missing
}) {
  const toUtxos = (refs: Ref[] = []) =>
    refs.map((r) => ({ input: { txHash: r.txHash, outputIndex: r.outputIndex }, output: { address: "", amount: [] } }));
  const w: any = {
    getUtxos: async () => toUtxos(opts.utxos ?? []),
  };
  if (opts.collateral !== null) {
    w.getCollateral = async () => toUtxos(opts.collateral ?? []);
  }
  return w;
}

const OWN: Ref = { txHash: "aa".repeat(32), outputIndex: 1 };
const OTHER: Ref = { txHash: "bb".repeat(32), outputIndex: 0 };

describe("assertNoOwnInputs (VF-25/VF-28)", () => {
  it("throws when a tx input matches a wallet UTxO", async () => {
    const txCbor = buildTxCbor({ inputs: [OTHER, OWN] });
    await expect(assertNoOwnInputs(fakeWallet({ utxos: [OWN] }), txCbor)).rejects.toThrow(
      "The transaction spends your own UTxOs. Not signing.",
    );
  });

  it("throws when a collateral input matches a wallet collateral UTxO", async () => {
    const txCbor = buildTxCbor({ inputs: [OTHER], collaterals: [OWN] });
    await expect(
      assertNoOwnInputs(fakeWallet({ utxos: [], collateral: [OWN] }), txCbor),
    ).rejects.toThrow("The transaction spends your own UTxOs. Not signing.");
  });

  it("does not throw when no input matches", async () => {
    const txCbor = buildTxCbor({ inputs: [OTHER], collaterals: [{ txHash: "cc".repeat(32), outputIndex: 2 }] });
    await expect(
      assertNoOwnInputs(fakeWallet({ utxos: [OWN], collateral: [{ txHash: "dd".repeat(32), outputIndex: 0 }] }), txCbor),
    ).resolves.toBeUndefined();
  });

  it("matches case-insensitively (wallet hash uppercase, tx hash lowercase)", async () => {
    const upper: Ref = { txHash: OWN.txHash.toUpperCase(), outputIndex: OWN.outputIndex };
    const txCbor = buildTxCbor({ inputs: [OWN] }); // lowercase in tx
    await expect(assertNoOwnInputs(fakeWallet({ utxos: [upper] }), txCbor)).rejects.toThrow(
      "The transaction spends your own UTxOs. Not signing.",
    );
  });

  it("does not throw when wallet has no getCollateral and no UTxO matches", async () => {
    const txCbor = buildTxCbor({ inputs: [OTHER] });
    await expect(
      assertNoOwnInputs(fakeWallet({ utxos: [{ txHash: "ee".repeat(32), outputIndex: 0 }], collateral: null }), txCbor),
    ).resolves.toBeUndefined();
  });
});
