import type { UTxO } from "@meshsdk/core";

export type IndependentNetworkId = 0 | 1;

export type StreamRef = {
  txHash: string;
  outputIndex: number;
};

export type KoiosUtxoInfo = {
  tx_hash?: string;
  tx_index?: number;
  address?: string;
  value?: string;
  inline_datum?: { bytes?: string } | null;
  asset_list?: Array<{
    policy_id?: string;
    asset_name?: string;
    quantity?: string;
  }> | null;
  is_spent?: boolean;
};

export const STREAM_UTXO_MISMATCH_ERROR =
  "The stream UTxO differs from on-chain data. Not signing.";

function env(): Record<string, string | undefined> {
  return import.meta.env as Record<string, string | undefined>;
}

function koiosBaseUrl(networkId: IndependentNetworkId): string {
  const configured = (env().VITE_INDEPENDENT_KOIOS_URL || "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  return networkId === 1
    ? "https://api.koios.rest/api/v1"
    : "https://preprod.koios.rest/api/v1";
}

/** Maps one `_extended: true` Koios `utxo_info` row into a Mesh UTxO. */
export function mapKoiosUtxoInfo(row: KoiosUtxoInfo, ref: StreamRef): UTxO {
  const txHash = row.tx_hash ?? "";
  const outputIndex = Number(row.tx_index ?? -1);
  if (
    txHash.toLowerCase() !== ref.txHash.toLowerCase() ||
    outputIndex !== ref.outputIndex
  ) {
    throw new Error(STREAM_UTXO_MISMATCH_ERROR);
  }
  if (!row.address || row.value === undefined || row.is_spent) {
    throw new Error("The stream UTxO is spent or does not exist. Not signing.");
  }

  const amount: { unit: string; quantity: string }[] = [
    { unit: "lovelace", quantity: String(row.value) },
  ];
  for (const asset of row.asset_list ?? []) {
    if (!asset.policy_id || asset.asset_name === undefined || asset.quantity === undefined) {
      throw new Error(STREAM_UTXO_MISMATCH_ERROR);
    }
    amount.push({
      unit: `${asset.policy_id}${asset.asset_name}`,
      quantity: String(asset.quantity),
    });
  }

  return {
    input: { txHash, outputIndex },
    output: {
      address: row.address,
      amount,
      ...(row.inline_datum?.bytes ? { plutusData: row.inline_datum.bytes } : {}),
    },
  };
}

/**
 * Reads the stream UTxO directly from Koios. This path never goes through the
 * LiquiVest backend, so a malicious server cannot supply a false stream view.
 */
export async function fetchStreamUtxoIndependent(
  networkId: IndependentNetworkId,
  ref: StreamRef,
): Promise<UTxO> {
  const response = await fetch(`${koiosBaseUrl(networkId)}/utxo_info`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      _utxo_refs: [`${ref.txHash}#${ref.outputIndex}`],
      _extended: true,
    }),
  });
  if (!response.ok) {
    throw new Error(`Independent stream UTxO query failed (${response.status}). Not signing.`);
  }

  const rows = (await response.json()) as KoiosUtxoInfo[];
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("The stream UTxO is spent or does not exist. Not signing.");
  }
  const row =
    rows.find(
      (candidate) =>
        candidate.tx_hash?.toLowerCase() === ref.txHash.toLowerCase() &&
        Number(candidate.tx_index) === ref.outputIndex,
    ) ?? rows[0]!;
  return mapKoiosUtxoInfo(row, ref);
}

function assetQuantities(amount: { unit: string; quantity: string }[]): Map<string, bigint> {
  const result = new Map<string, bigint>();
  for (const item of amount) {
    if (item.unit === "lovelace") continue;
    if (!/^[0-9a-fA-F]{56}$/.test(item.unit.slice(0, 56))) {
      throw new Error(STREAM_UTXO_MISMATCH_ERROR);
    }
    const key = item.unit.toLowerCase();
    result.set(key, (result.get(key) ?? 0n) + BigInt(item.quantity));
  }
  return result;
}

function sameAssets(a: Map<string, bigint>, b: Map<string, bigint>): boolean {
  if (a.size !== b.size) return false;
  for (const [unit, quantity] of a) {
    if (b.get(unit) !== quantity) return false;
  }
  return true;
}

function lovelaceOf(amount: { unit: string; quantity: string }[]): bigint {
  return amount
    .filter((item) => item.unit === "lovelace")
    .reduce((sum, item) => sum + BigInt(item.quantity), 0n);
}

/** Pure fail-closed comparison used by the locker before co-signing. */
export function assertSameStreamUtxo(
  serverUtxo: UTxO,
  independentUtxo: UTxO,
): void {
  try {
    const server = serverUtxo.output;
    const independent = independentUtxo.output;
    const sameDatum =
      Boolean(server.plutusData) === Boolean(independent.plutusData) &&
      (server.plutusData ?? "").toLowerCase() === (independent.plutusData ?? "").toLowerCase();
    const same =
      server.address === independent.address &&
      lovelaceOf(server.amount) === lovelaceOf(independent.amount) &&
      sameAssets(assetQuantities(server.amount), assetQuantities(independent.amount)) &&
      sameDatum;
    if (!same) throw new Error(STREAM_UTXO_MISMATCH_ERROR);
  } catch {
    throw new Error(STREAM_UTXO_MISMATCH_ERROR);
  }
}
