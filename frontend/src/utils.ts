import type { DecodedStream } from "liquivest-off-chain";

export const SAMPLE_TEST_BENEFICIARIES = [
  "addr_test1vqg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygxrcya6",
  "addr_test1vq3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygswahgq5",
  "addr_test1vqenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvc9myyf9",
];

export function fmtAda(lovelace: bigint, decimals = 2): string {
  return (Number(lovelace) / 1_000_000).toFixed(decimals);
}

export function fmtAdaLive(lovelace: bigint): string {
  return (Number(lovelace) / 1_000_000).toFixed(4);
}

export function fmtDate(ms: number): string {
  return new Date(ms).toLocaleString();
}

export function fmtRelative(ms: number, now = Date.now()): string {
  const diff = ms - now;
  const abs = Math.abs(diff);
  const mins = Math.round(abs / 60_000);
  const hrs = Math.floor(mins / 60);
  const days = Math.floor(hrs / 24);
  const label =
    days > 0
      ? `${days}d ${hrs % 24}h`
      : hrs > 0
        ? `${hrs}h ${mins % 60}m`
        : `${mins}m`;
  return diff >= 0 ? `in ${label}` : `${label} ago`;
}

export function hexToAscii(hex: string): string {
  if (!hex) return "ADA";
  let out = "";
  for (let i = 0; i < hex.length; i += 2) {
    const code = parseInt(hex.slice(i, i + 2), 16);
    if (Number.isNaN(code) || code < 32 || code > 126) return hex.slice(0, 12);
    out += String.fromCharCode(code);
  }
  return out || hex.slice(0, 12);
}

export function decodeAssetLabel(policyId: string, assetName: string): string {
  if (!policyId && !assetName) return "ADA";
  return hexToAscii(assetName) || `${policyId.slice(0, 8)}...`;
}

export function streamTotalAda(stream: DecodedStream): bigint {
  const ada = stream.datum.schedule.vesting.find(
    (v) => v.policyId === "" && v.assetName === "",
  );
  return ada ? ada.total : stream.lovelace;
}

export function streamNativeAssets(stream: DecodedStream): Array<{
  policyId: string;
  assetName: string;
  label: string;
  total: bigint;
  inUtxo: bigint;
}> {
  return stream.datum.schedule.vesting
    .filter((v) => v.policyId !== "" || v.assetName !== "")
    .map((v) => {
      const unit = `${v.policyId}${v.assetName}`;
      const found = stream.utxo.output.amount.find((a) => a.unit === unit);
      return {
        policyId: v.policyId,
        assetName: v.assetName,
        label: decodeAssetLabel(v.policyId, v.assetName),
        total: v.total,
        inUtxo: found ? BigInt(found.quantity) : 0n,
      };
    });
}

export function isStreamFullySolvent(stream: DecodedStream, nowMs = Date.now()): boolean {
  const { schedule, buyout } = stream.datum;
  if (schedule.vesting.length === 0 || schedule.startTime >= schedule.endTime) {
    return false;
  }
  for (const asset of schedule.vesting) {
    const isAda = asset.policyId === "" && asset.assetName === "";
    const inUtxo = isAda
      ? stream.lovelace
      : BigInt(
          stream.utxo.output.amount.find(
            (a) => a.unit === `${asset.policyId}${asset.assetName}`,
          )?.quantity ?? "0",
        );
    const vested = vestedQuantity(asset.total, schedule.startTime, schedule.endTime, nowMs);
    if (inUtxo < asset.total - vested) {
      return false;
    }
  }
  const isPureAda =
    schedule.vesting.length === 1 &&
    schedule.vesting[0].policyId === "" &&
    schedule.vesting[0].assetName === "";
  if (
    isPureAda &&
    buyout !== null &&
    buyout.askPolicy === "" &&
    buyout.askName === "" &&
    buyout.askAmount > stream.lovelace
  ) {
    return false;
  }
  return true;
}

export function calcImpliedYield(params: {
  remainingLovelace: bigint;
  askLovelace: bigint;
  endTimeMs: number;
  nowMs?: number;
}): {
  discountPct: number;
  netProfitLovelace: bigint;
  roiPct: number;
  impliedAprPct: number;
  netSpreadAprPct: number;
  daysRemaining: number;
} {
  const now = params.nowMs ?? Date.now();
  const remaining = Number(params.remainingLovelace);
  const ask = Number(params.askLovelace);
  const daysRemaining = Math.max(0.01, (params.endTimeMs - now) / 86_400_000);
  const netProfitLovelace = params.remainingLovelace - params.askLovelace;
  const discountPct =
    remaining > 0 ? ((remaining - ask) / remaining) * 100 : 0;
  const roi = ask > 0 ? (remaining - ask) / ask : 0;
  const roiPct = roi * 100;
  const impliedAprPct = Math.min(9999, Math.max(-99, roi * (365 / daysRemaining) * 100));
  const netSpreadAprPct = Math.max(-99, impliedAprPct - 3.0);
  return {
    discountPct,
    netProfitLovelace,
    roiPct,
    impliedAprPct,
    netSpreadAprPct,
    daysRemaining,
  };
}

export function cardanoscanBase(network: "preprod" | "preview" | "mainnet"): string {
  return network === "mainnet"
    ? "https://cardanoscan.io"
    : `https://${network}.cardanoscan.io`;
}

export function shortHash(hash: string, head = 8, tail = 6): string {
  if (hash.length <= head + tail + 3) return hash;
  return `${hash.slice(0, head)}...${hash.slice(-tail)}`;
}

export function vestedQuantity(
  total: bigint,
  startTimeMs: number,
  endTimeMs: number,
  nowMs: number,
): bigint {
  if (nowMs <= startTimeMs) return 0n;
  if (nowMs >= endTimeMs) return total;
  const elapsed = BigInt(nowMs - startTimeMs);
  const duration = BigInt(endTimeMs - startTimeMs);
  return (total * elapsed) / duration;
}
