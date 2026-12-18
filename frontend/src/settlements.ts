import type { BrowserWallet, UTxO } from "@meshsdk/core";
import { buildSignedRequest } from "liquivest-off-chain";

export type SettlementStatus = "requested" | "offered" | "completed" | "cancelled";

export type SettlementRow = {
  id: string;
  network: string;
  streamRef: { txHash: string; outputIndex: number };
  lockerAddress: string;
  beneficiaryAddress: string;
  settleAmount: string;
  status: SettlementStatus;
  txCbor?: string;
  createdAt: number;
  updatedAt: number;
};

export function streamRefKey(txHash: string, outputIndex: number): string {
  return `${txHash.toLowerCase()}#${outputIndex}`;
}

async function signedHeaders(params: {
  wallet: BrowserWallet;
  address: string;
  action: string;
  network: string;
  body: unknown;
}): Promise<Record<string, string>> {
  const envelope = await buildSignedRequest({
    action: params.action,
    network: params.network,
    body: params.body,
  });
  // CIP-30 signData(payloadHex, address?) returns { signature, key } (COSE_Sign1 / COSE_Key)
  const signed = await (params.wallet as unknown as {
    signData: (payload: string, address?: string) => Promise<{ signature: string; key: string }>;
  }).signData(envelope.messageHex, params.address);
  return {
    "content-type": "application/json",
    "x-liquivest-signature": signed.signature,
    "x-liquivest-key": signed.key,
    "x-liquivest-message-hex": envelope.messageHex,
  };
}

async function postJson<T>(url: string, init: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
  if (!res.ok) {
    const msg = json?.error || `HTTP ${res.status}`;
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  return json as T;
}

export async function requestSettlement(params: {
  apiBase: string;
  network: string;
  wallet: BrowserWallet;
  address: string;
  streamRef: { txHash: string; outputIndex: number };
  settleAmount: string;
  lockerAddress: string;
}): Promise<SettlementRow> {
  const body = {
    settlementId: undefined,
    streamRef: params.streamRef,
    settleAmount: params.settleAmount,
    lockerAddress: params.lockerAddress,
  };
  // remove undefined
  delete (body as any).settlementId;
  const headers = await signedHeaders({
    wallet: params.wallet,
    address: params.address,
    action: "settlement:request",
    network: params.network,
    body,
  });
  const out = await postJson<{ settlement: SettlementRow }>(
    `${params.apiBase}/api/settlements/${params.network}`,
    { method: "POST", headers, body: JSON.stringify(body) },
  );
  return out.settlement;
}

export async function offerSettlement(params: {
  apiBase: string;
  network: string;
  wallet: BrowserWallet;
  address: string;
  settlementId: string;
  txCbor: string;
  lockerAddress: string;
}): Promise<SettlementRow> {
  const body = {
    settlementId: params.settlementId,
    txCbor: params.txCbor,
    lockerAddress: params.lockerAddress,
  };
  const headers = await signedHeaders({
    wallet: params.wallet,
    address: params.address,
    action: "settlement:offer",
    network: params.network,
    body,
  });
  const out = await postJson<{ settlement: SettlementRow }>(
    `${params.apiBase}/api/settlements/${params.network}/${params.settlementId}/offer`,
    { method: "POST", headers, body: JSON.stringify(body) },
  );
  return out.settlement;
}

export async function completeSettlement(params: {
  apiBase: string;
  network: string;
  wallet: BrowserWallet;
  address: string;
  settlementId: string;
  txCbor?: string;
}): Promise<SettlementRow> {
  const body: Record<string, unknown> = { settlementId: params.settlementId };
  if (params.txCbor) body.txCbor = params.txCbor;
  const headers = await signedHeaders({
    wallet: params.wallet,
    address: params.address,
    action: "settlement:complete",
    network: params.network,
    body,
  });
  const out = await postJson<{ settlement: SettlementRow }>(
    `${params.apiBase}/api/settlements/${params.network}/${params.settlementId}/complete`,
    { method: "POST", headers, body: JSON.stringify(body) },
  );
  return out.settlement;
}

export async function cancelSettlement(params: {
  apiBase: string;
  network: string;
  wallet: BrowserWallet;
  address: string;
  settlementId: string;
}): Promise<SettlementRow> {
  const body = { settlementId: params.settlementId };
  const headers = await signedHeaders({
    wallet: params.wallet,
    address: params.address,
    action: "settlement:cancel",
    network: params.network,
    body,
  });
  const out = await postJson<{ settlement: SettlementRow }>(
    `${params.apiBase}/api/settlements/${params.network}/${params.settlementId}/cancel`,
    { method: "POST", headers, body: JSON.stringify(body) },
  );
  return out.settlement;
}

export async function getSettlement(params: {
  apiBase: string;
  network: string;
  settlementId: string;
}): Promise<SettlementRow> {
  const out = await postJson<{ settlement: SettlementRow }>(
    `${params.apiBase}/api/settlements/${params.network}/${params.settlementId}`,
    { method: "GET", headers: { accept: "application/json" } },
  );
  return out.settlement;
}

export function apiBaseDefault(): string {
  const env = (import.meta as any).env as Record<string, string | undefined>;
  const configured = (env?.VITE_API_BASE_URL || "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  if (typeof window !== "undefined" && window.location?.origin) return window.location.origin;
  return "";
}
