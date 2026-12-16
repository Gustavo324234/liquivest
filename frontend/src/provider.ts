import { BlockfrostProvider, KoiosProvider, type UTxO } from "@meshsdk/core";
import { strictUtxoReads, type GiftCardProvider } from "liquivest-off-chain";

export type FrontendNetwork = "preprod" | "mainnet";
export type ProviderKind = "blockfrost" | "koios";

export type ProviderInfo = {
  provider: GiftCardProvider;
  label: string;
  network: FrontendNetwork;
  marketplaceApiUrl?: string;
};

function readEnv(): Record<string, string | undefined> {
  return import.meta.env as Record<string, string | undefined>;
}

function defaultApiBase(): string {
  const configured = (readEnv().VITE_API_BASE_URL || "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  if (typeof window !== "undefined" && window.location?.origin) {
    return window.location.origin;
  }
  return "";
}

function marketplaceUrl(): string | undefined {
  const raw = (readEnv().VITE_MARKETPLACE_API_URL || "").trim().replace(/\/+$/, "");
  return raw || undefined;
}

/**
 * Detect which indexer the backend proxy exposes for this network.
 * The Koios proxy accepts `GET /tip`; the Blockfrost allow-list rejects it
 * with 404, so a successful response means the backend is Koios-backed.
 */
export async function detectProviderKind(
  network: FrontendNetwork,
  apiBase: string = defaultApiBase(),
): Promise<ProviderKind> {
  try {
    const res = await fetch(`${apiBase}/api/provider/${network}/tip`, {
      headers: { accept: "application/json" },
    });
    if (res.ok) return "koios";
  } catch {
    // Fall through to Blockfrost; calls will surface a clear error if down.
  }
  return "blockfrost";
}

/**
 * Create a browser chain provider that sends every request through the
 * backend proxy at `/api/provider/:network`. No API keys exist in the client.
 */
export function createFrontendProvider(
  network: FrontendNetwork,
  kind: ProviderKind = "blockfrost",
  apiBase: string = defaultApiBase(),
): ProviderInfo {
  const baseUrl = `${apiBase}/api/provider/${network}`;

  if (kind === "koios") {
    const provider = new KoiosProvider(baseUrl);
    // Mesh sets `Authorization: Bearer undefined` when no token is passed.
    const axios = (provider as unknown as {
      _axiosInstance?: {
        defaults?: { headers?: Record<string, unknown> & { common?: Record<string, unknown> } };
      };
    })._axiosInstance;
    const headers = axios?.defaults?.headers;
    if (headers) {
      delete headers.Authorization;
      delete headers.authorization;
      if (headers.common) {
        delete headers.common.Authorization;
        delete headers.common.authorization;
      }
    }
    return {
      provider: strictUtxoReads(provider) as unknown as GiftCardProvider,
      label: `Proxy · Koios (${network})`,
      network,
      marketplaceApiUrl: marketplaceUrl(),
    };
  }

  const provider = new BlockfrostProvider(baseUrl);
  return {
    provider: strictUtxoReads(provider) as unknown as GiftCardProvider,
    label: `Proxy · Blockfrost (${network})`,
    network,
    marketplaceApiUrl: marketplaceUrl(),
  };
}

/** Detect the backend indexer kind and build the matching proxy provider. */
export async function createBackendProvider(
  network: FrontendNetwork,
  apiBase: string = defaultApiBase(),
): Promise<ProviderInfo> {
  const kind = await detectProviderKind(network, apiBase);
  return createFrontendProvider(network, kind, apiBase);
}

/**
 * Fetch every live stream UTxO from `GET /api/streams/:network`.
 * The backend never returns a partial list; any upstream failure is an error.
 */
export async function fetchBackendStreams(
  network: FrontendNetwork,
  apiBase: string = defaultApiBase(),
): Promise<UTxO[]> {
  let res: Response;
  try {
    res = await fetch(`${apiBase}/api/streams/${network}`, {
      headers: { accept: "application/json" },
    });
  } catch (err) {
    throw new Error(
      `Stream indexer request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new Error(`Stream indexer returned invalid JSON (HTTP ${res.status})`);
  }
  if (!res.ok) {
    const error =
      body && typeof body === "object" && "error" in body
        ? String((body as { error: unknown }).error)
        : `HTTP ${res.status}`;
    throw new Error(`Stream indexer failed: ${error}`);
  }
  const streams = (body as { streams?: unknown }).streams;
  if (!Array.isArray(streams)) {
    throw new Error("Stream indexer returned an unexpected response");
  }
  return streams as UTxO[];
}
