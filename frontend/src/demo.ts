import type { BrowserWallet } from "@meshsdk/core";
import { buildSignedRequest } from "liquivest-off-chain";

import type { FrontendNetwork } from "./provider.ts";

export type BackendConfig = {
  networks: Record<string, { demoEnabled: boolean }>;
};

export type DemoFundResult = {
  txHash: string;
  fundedLovelace: number;
  collateralLovelace: number;
  tokenUnit?: string;
  tokenQuantity?: string;
};

export type DemoStreamResult = {
  txHash: string;
  streamRef: { txHash: string; outputIndex: number };
};

export type DemoSettleResult = {
  txHash: string;
  txCbor: string;
  settleAmount: string;
};

function defaultApiBase(): string {
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  const configured = (env?.VITE_API_BASE_URL || "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  if (typeof window !== "undefined" && window.location?.origin) {
    return window.location.origin;
  }
  return "";
}

/**
 * Fetch server feature flags (`GET /api/config`).
 * Fails closed on any network error, non-2xx status, or invalid JSON.
 */
export async function fetchBackendConfig(
  apiBase: string = defaultApiBase(),
): Promise<BackendConfig> {
  try {
    const res = await fetch(`${apiBase}/api/config`, {
      headers: { accept: "application/json" },
    });
    if (!res.ok) return { networks: {} };
    const body = (await res.json()) as Partial<BackendConfig>;
    if (!body || typeof body !== "object" || !body.networks || typeof body.networks !== "object") {
      return { networks: {} };
    }
    return { networks: body.networks };
  } catch {
    return { networks: {} };
  }
}

/**
 * Demo sandbox is strictly Preprod-only and requires explicit server enablement.
 * Always returns `false` on `mainnet`.
 */
export function isDemoSandboxEnabled(
  network: FrontendNetwork,
  config: BackendConfig | null,
): boolean {
  return network === "preprod" && config?.networks?.preprod?.demoEnabled === true;
}

function assertPreprodDemoTarget(network: FrontendNetwork, address: string): void {
  if (network !== "preprod") {
    throw new Error("Demo sandbox is only available on Preprod.");
  }
  if (!address.startsWith("addr_test1")) {
    throw new Error("Demo sandbox requires a Preprod addr_test1 wallet address.");
  }
}

async function signedDemoPost<T>(params: {
  apiBase?: string;
  network: FrontendNetwork;
  action: "fund" | "stream" | "settle";
  wallet: BrowserWallet;
  address: string;
  body: Record<string, unknown>;
}): Promise<T> {
  assertPreprodDemoTarget(params.network, params.address);

  const envelope = await buildSignedRequest({
    action: `demo:${params.action}`,
    network: "preprod",
    body: params.body,
  });

  const signed = await (
    params.wallet as unknown as {
      signData: (payload: string, address?: string) => Promise<{ signature: string; key: string }>;
    }
  ).signData(envelope.messageHex, params.address);

  const base = (params.apiBase ?? defaultApiBase()).replace(/\/+$/, "");
  const res = await fetch(`${base}/api/demo/${params.action}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-liquivest-signature": signed.signature,
      "x-liquivest-key": signed.key,
      "x-liquivest-message-hex": envelope.messageHex,
    },
    body: JSON.stringify(params.body),
  });

  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Ignore malformed JSON and fall through to HTTP status error.
  }

  if (!res.ok) {
    const msg =
      json && typeof json === "object" && "error" in json
        ? String((json as { error: unknown }).error)
        : `HTTP ${res.status}`;
    throw new Error(msg);
  }

  return json as T;
}

export async function callDemoFund(params: {
  apiBase?: string;
  network: FrontendNetwork;
  wallet: BrowserWallet;
  address: string;
}): Promise<DemoFundResult> {
  return signedDemoPost<DemoFundResult>({
    apiBase: params.apiBase,
    network: params.network,
    action: "fund",
    wallet: params.wallet,
    address: params.address,
    body: { address: params.address },
  });
}

export async function callDemoStream(params: {
  apiBase?: string;
  network: FrontendNetwork;
  wallet: BrowserWallet;
  address: string;
}): Promise<DemoStreamResult> {
  return signedDemoPost<DemoStreamResult>({
    apiBase: params.apiBase,
    network: params.network,
    action: "stream",
    wallet: params.wallet,
    address: params.address,
    body: { address: params.address },
  });
}

export async function callDemoSettle(params: {
  apiBase?: string;
  network: FrontendNetwork;
  wallet: BrowserWallet;
  address: string;
  streamRef: { txHash: string; outputIndex: number };
  settleAmount?: string;
}): Promise<DemoSettleResult> {
  const body: Record<string, unknown> = {
    address: params.address,
    streamRef: params.streamRef,
  };
  if (params.settleAmount !== undefined) {
    body.settleAmount = params.settleAmount;
  }
  return signedDemoPost<DemoSettleResult>({
    apiBase: params.apiBase,
    network: params.network,
    action: "settle",
    wallet: params.wallet,
    address: params.address,
    body,
  });
}
