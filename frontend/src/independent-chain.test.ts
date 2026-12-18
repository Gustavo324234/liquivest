import { afterEach, describe, expect, it, vi } from "vitest";
import { mOutputReference, serializeData, type UTxO } from "@meshsdk/core";

import {
  assertSameStreamUtxo,
  fetchStreamUtxoIndependent,
  mapKoiosUtxoInfo,
  STREAM_UTXO_MISMATCH_ERROR,
  type KoiosUtxoInfo,
  type StreamRef,
} from "./independent-chain";

const REF: StreamRef = { txHash: "aa".repeat(32), outputIndex: 0 };
const ADDRESS = `addr_test1${"q".repeat(50)}`;
const POLICY = "bb".repeat(28);
const ASSET_NAME = "745553444d";
const UNIT = `${POLICY}${ASSET_NAME}`;
const DATUM = serializeData(mOutputReference(REF.txHash, REF.outputIndex));

function serverUtxo(): UTxO {
  return {
    input: { txHash: REF.txHash, outputIndex: REF.outputIndex },
    output: {
      address: ADDRESS,
      amount: [
        { unit: "lovelace", quantity: "10000000" },
        { unit: UNIT, quantity: "5000" },
      ],
      plutusData: DATUM,
    },
  };
}

function koiosRow(): KoiosUtxoInfo {
  return {
    tx_hash: REF.txHash,
    tx_index: REF.outputIndex,
    address: ADDRESS,
    value: "10000000",
    inline_datum: { bytes: DATUM },
    asset_list: [
      { policy_id: POLICY, asset_name: ASSET_NAME, quantity: "5000" },
    ],
    is_spent: false,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("independent stream UTxO check (VF-30)", () => {
  it("maps a Koios utxo_info response and accepts matching chain data", async () => {
    const fetchMock = vi.fn(async () => Response.json([koiosRow()]));
    vi.stubGlobal("fetch", fetchMock);

    const independent = await fetchStreamUtxoIndependent(0, REF);

    expect(fetchMock).toHaveBeenCalledWith(
      "https://preprod.koios.rest/api/v1/utxo_info",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          _utxo_refs: [`${REF.txHash}#${REF.outputIndex}`],
          _extended: true,
        }),
      }),
    );
    expect(() => assertSameStreamUtxo(serverUtxo(), independent)).not.toThrow();
  });

  it("rejects a changed lovelace amount", () => {
    const row = koiosRow();
    row.value = "9999999";
    expect(() =>
      assertSameStreamUtxo(serverUtxo(), mapKoiosUtxoInfo(row, REF)),
    ).toThrow(STREAM_UTXO_MISMATCH_ERROR);
  });

  it("rejects a changed native asset quantity", () => {
    const row = koiosRow();
    row.asset_list![0]!.quantity = "4999";
    expect(() =>
      assertSameStreamUtxo(serverUtxo(), mapKoiosUtxoInfo(row, REF)),
    ).toThrow(STREAM_UTXO_MISMATCH_ERROR);
  });

  it("rejects a changed native asset policy and name", () => {
    const row = koiosRow();
    row.asset_list![0]!.policy_id = "cc".repeat(28);
    row.asset_list![0]!.asset_name = "6f74686572";
    expect(() =>
      assertSameStreamUtxo(serverUtxo(), mapKoiosUtxoInfo(row, REF)),
    ).toThrow(STREAM_UTXO_MISMATCH_ERROR);
  });

  it("rejects changed inline datum bytes", () => {
    const row = koiosRow();
    row.inline_datum!.bytes = "ff00";
    expect(() =>
      assertSameStreamUtxo(serverUtxo(), mapKoiosUtxoInfo(row, REF)),
    ).toThrow(STREAM_UTXO_MISMATCH_ERROR);
  });

  it("rejects an empty Koios response (spent or nonexistent UTxO)", async () => {
    const fetchMock = vi.fn(async () => Response.json([]));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchStreamUtxoIndependent(0, REF)).rejects.toThrow(
      /spent or does not exist/i,
    );
  });
});
