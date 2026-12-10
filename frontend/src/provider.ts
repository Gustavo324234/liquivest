import { BlockfrostProvider, KoiosProvider } from "@meshsdk/core";
import type { GiftCardProvider } from "liquivest-off-chain";

export type ProviderInfo = {
  provider: GiftCardProvider;
  label: string;
  network: "preprod" | "preview" | "mainnet";
};

export function createFrontendProvider(): ProviderInfo {
  const env = import.meta.env as Record<string, string | undefined>;
  const network = (env.VITE_CARDANO_NETWORK ||
    env.CARDANO_NETWORK ||
    "preprod") as "preprod" | "preview" | "mainnet";
  const koiosNetwork = network === "mainnet" ? "api" : network;

  const demeterKey = (env.VITE_DEMETER_API_KEY || env.DEMETER_API_KEY || "").trim();
  if (demeterKey) {
    const url = `https://${demeterKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;
    return {
      provider: new BlockfrostProvider(url),
      label: `Demeter Blockfrost (${network})`,
      network,
    };
  }

  const bfKey = (env.VITE_BLOCKFROST_API_KEY || env.BLOCKFROST_API_KEY || "").trim();
  if (bfKey) {
    return {
      provider: new BlockfrostProvider(bfKey),
      label: `Blockfrost (${network})`,
      network,
    };
  }

  const koiosKey = (env.VITE_KOIOS_API_KEY || env.KOIOS_API_KEY || "").trim();
  return {
    provider: koiosKey ? new KoiosProvider(koiosNetwork, koiosKey) : new KoiosProvider(koiosNetwork),
    label: `Koios (${network})`,
    network,
  };
}
