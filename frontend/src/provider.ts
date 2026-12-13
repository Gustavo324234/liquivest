import { BlockfrostProvider, KoiosProvider } from "@meshsdk/core";
import type { GiftCardProvider } from "liquivest-off-chain";

// Mesh SDK types Koios constructor as (network, token), but runtime also supports (baseUrl, token).
const KoiosProviderAny = KoiosProvider as unknown as new (
  baseUrlOrNetwork: string,
  token?: string,
) => KoiosProvider;

export type ProviderInfo = {
  provider: GiftCardProvider;
  label: string;
  network: "preprod" | "preview" | "mainnet";
  marketplaceApiUrl?: string;
};

export function createFrontendProvider(): ProviderInfo {
  const env = import.meta.env as Record<string, string | undefined>;
  const network = (env.VITE_CARDANO_NETWORK ||
    env.CARDANO_NETWORK ||
    "preprod") as "preprod" | "preview" | "mainnet";
  const koiosNetwork = network === "mainnet" ? "api" : network;

  const demeterKey = (env.VITE_DEMETER_API_KEY || env.DEMETER_API_KEY || "").trim();
  const demeterCustomUrl = (env.VITE_DEMETER_BLOCKFROST_URL || env.DEMETER_BLOCKFROST_URL || "")
    .trim()
    .replace(/\/+$/, "");
  if (demeterKey) {
    const url = demeterCustomUrl || `https://${demeterKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;
    const bf = new BlockfrostProvider(url);
    if (demeterCustomUrl) {
      const p = bf as unknown as {
        _axiosInstance?: { defaults?: { headers?: Record<string, unknown> & { common?: Record<string, unknown> } } };
      };
      const headers = p._axiosInstance?.defaults?.headers;
      if (headers) {
        headers["dmtr-api-key"] = demeterKey;
        headers["project_id"] = demeterKey;
        if (headers.common) {
          headers.common["dmtr-api-key"] = demeterKey;
          headers.common["project_id"] = demeterKey;
        }
      }
    }
    const marketplaceApiUrl = (env.VITE_MARKETPLACE_API_URL || env.MARKETPLACE_API_URL || "").trim().replace(/\/+$/, "");
    return {
      provider: bf,
      label: `Demeter Blockfrost (${network})`,
      network,
      marketplaceApiUrl: marketplaceApiUrl || undefined,
    };
  }

  const bfKey = (env.VITE_BLOCKFROST_API_KEY || env.BLOCKFROST_API_KEY || "").trim();
  if (bfKey) {
    const marketplaceApiUrl = (env.VITE_MARKETPLACE_API_URL || env.MARKETPLACE_API_URL || "").trim().replace(/\/+$/, "");
    return {
      provider: new BlockfrostProvider(bfKey),
      label: `Blockfrost (${network})`,
      network,
      marketplaceApiUrl: marketplaceApiUrl || undefined,
    };
  }

  const koiosKey = (env.VITE_KOIOS_API_KEY || env.KOIOS_API_KEY || "").trim();

  // Browser dev: avoid Koios CORS by calling same-origin Vite proxy paths.
  if (typeof window !== "undefined" && (import.meta.env.DEV || env.VITE_USE_KOIOS_PROXY === "true")) {
    const proxyPath =
      network === "mainnet"
        ? "/koios-mainnet/api/v1"
        : network === "preview"
          ? "/koios-preview/api/v1"
          : "/koios-preprod/api/v1";
    const baseUrl = `${window.location.origin}${proxyPath}`;
    const provider = koiosKey
      ? new KoiosProviderAny(baseUrl, koiosKey)
      : new KoiosProviderAny(baseUrl);
    if (!koiosKey) {
      // MeshJS KoiosProvider(baseUrl) sets `Authorization: Bearer undefined` when no token is passed.
      const p = provider as unknown as {
        _axiosInstance?: { defaults?: { headers?: Record<string, unknown> & { common?: Record<string, unknown> } } };
      };
      const headers = p._axiosInstance?.defaults?.headers;
      if (headers) {
        delete headers.Authorization;
        delete headers.authorization;
        if (headers.common) {
          delete headers.common.Authorization;
          delete headers.common.authorization;
        }
      }
    }
    const marketplaceApiUrl = (env.VITE_MARKETPLACE_API_URL || env.MARKETPLACE_API_URL || "").trim().replace(/\/+$/, "");
    return {
      provider,
      label: `Koios via Vite proxy (${network})`,
      network,
      marketplaceApiUrl: marketplaceApiUrl || undefined,
    };
  }

  const marketplaceApiUrl = (env.VITE_MARKETPLACE_API_URL || env.MARKETPLACE_API_URL || "").trim().replace(/\/+$/, "");
  return {
    provider: koiosKey ? new KoiosProvider(koiosNetwork, koiosKey) : new KoiosProvider(koiosNetwork),
    label: `Koios (${network})`,
    network,
    marketplaceApiUrl: marketplaceApiUrl || undefined,
  };
}
