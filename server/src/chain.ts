/**
 * Chain data adapter for the LiquiVest backend.
 *
 * Uses direct `fetch` calls with explicit `response.ok` checks (never the Mesh
 * provider `catch` path that hides errors) and a configurable indexer priority
 * order: Kupo, Blockfrost/Demeter, Koios. If every configured source fails, it
 * throws `ChainUnavailableError`; partial results are never returned.
 */
import {
  buildAddressFromCredentials,
  decodeSettings,
} from "liquivest-off-chain";

import type {
  IndexerConfig,
  NetworkConfig,
  NetworkName,
  ServerConfig,
} from "./config.js";

/** Hex token name of the Settings NFT ("settings"). */
const SETTINGS_TOKEN_NAME = "73657474696e6773";
const REQUEST_TIMEOUT_MS = 30_000;
const BLOCKFROST_PAGE_SIZE = 100;
const BLOCKFROST_MAX_PAGES = 100;
const KOIOS_PAGE_SIZE = 1000;
const KOIOS_MAX_PAGES = 50;
const STREAMS_CACHE_TTL_MS = 10_000;
const SETTINGS_CACHE_TTL_MS = 15_000;

export type OutRef = {
  txHash: string;
  outputIndex: number;
};

export type ChainUtxo = {
  input: OutRef;
  output: {
    address: string;
    amount: { unit: string; quantity: string }[];
    plutusData?: string;
  };
};

export type ChainSettings = {
  feeCollectorAddress: string;
  buyoutFeeBps: number;
  paused: boolean;
};

export class ChainUnavailableError extends Error {
  readonly status: 502 | 503;

  constructor(message: string, status: 502 | 503 = 502) {
    super(message);
    this.name = "ChainUnavailableError";
    this.status = status;
  }
}

export interface ChainAdapter {
  resolveUtxos(network: NetworkName, refs: OutRef[]): Promise<ChainUtxo[]>;
  fetchStreams(network: NetworkName): Promise<ChainUtxo[]>;
  fetchSettings(network: NetworkName): Promise<ChainSettings>;
}

type FetchLike = typeof fetch;

async function requestJson(
  url: string,
  init: RequestInit,
  fetchImpl: FetchLike,
  label: string,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    const timeout = name === "TimeoutError" || name === "AbortError";
    throw new ChainUnavailableError(
      `${label} ${timeout ? "timed out" : "request failed"}`,
      timeout ? 503 : 502,
    );
  }
  if (!res.ok) {
    throw new ChainUnavailableError(
      `${label} returned HTTP ${res.status}`,
      res.status === 429 || res.status >= 500 ? 503 : 502,
    );
  }
  try {
    return await res.json();
  } catch {
    throw new ChainUnavailableError(`${label} returned invalid JSON`, 502);
  }
}

function refKey(ref: OutRef): string {
  return `${ref.txHash.toLowerCase()}#${ref.outputIndex}`;
}

function filterToRefs(utxos: ChainUtxo[], refs: OutRef[]): ChainUtxo[] {
  const wanted = new Set(refs.map(refKey));
  return utxos.filter((u) => wanted.has(refKey(u.input)));
}

// ---------------------------------------------------------------------------
// Kupo
// ---------------------------------------------------------------------------

type KupoMatch = {
  transaction_id: string;
  output_index: number;
  address: string;
  value?: {
    coins?: number | string;
    assets?: Record<string, number | string>;
  };
  datum?: string | { bytes?: string } | null;
};

function kupoDatum(datum: KupoMatch["datum"]): string | undefined {
  if (typeof datum === "string" && datum) return datum;
  if (datum && typeof datum === "object" && typeof datum.bytes === "string") {
    return datum.bytes || undefined;
  }
  return undefined;
}

function mapKupoMatch(match: KupoMatch): ChainUtxo {
  const amount: { unit: string; quantity: string }[] = [
    { unit: "lovelace", quantity: String(match.value?.coins ?? 0) },
  ];
  for (const [rawUnit, qty] of Object.entries(match.value?.assets ?? {})) {
    // Kupo joins policy id and asset name with a dot; Mesh units concatenate them.
    const unit = rawUnit.includes(".") ? rawUnit.replace(".", "") : rawUnit;
    amount.push({ unit, quantity: String(qty) });
  }
  const datum = kupoDatum(match.datum);
  return {
    input: {
      txHash: match.transaction_id,
      outputIndex: Number(match.output_index),
    },
    output: {
      address: match.address,
      amount,
      ...(datum ? { plutusData: datum } : {}),
    },
  };
}

async function kupoFetchStreams(
  indexer: IndexerConfig,
  network: NetworkConfig,
  fetchImpl: FetchLike,
): Promise<ChainUtxo[]> {
  const data = await requestJson(
    `${indexer.url}/matches/${network.scriptHash}/*?unspent&resolve_hashes`,
    { headers: { accept: "application/json" } },
    fetchImpl,
    "Kupo matches",
  );
  if (!Array.isArray(data)) {
    throw new ChainUnavailableError("Kupo matches returned an unexpected response", 502);
  }
  return (data as KupoMatch[]).map(mapKupoMatch);
}

async function kupoResolveUtxos(
  indexer: IndexerConfig,
  refs: OutRef[],
  fetchImpl: FetchLike,
): Promise<ChainUtxo[]> {
  const result: ChainUtxo[] = [];
  for (const ref of refs) {
    const data = await requestJson(
      `${indexer.url}/matches/${ref.txHash}@${ref.outputIndex}?resolve_hashes`,
      { headers: { accept: "application/json" } },
      fetchImpl,
      "Kupo match",
    );
    if (Array.isArray(data) && data.length > 0) {
      result.push(mapKupoMatch(data[0] as KupoMatch));
    }
  }
  return filterToRefs(result, refs);
}

async function kupoFetchSettings(
  indexer: IndexerConfig,
  network: NetworkConfig,
  fetchImpl: FetchLike,
): Promise<ChainSettings> {
  const data = await requestJson(
    `${indexer.url}/matches/${network.settingsAddress}?unspent&resolve_hashes`,
    { headers: { accept: "application/json" } },
    fetchImpl,
    "Kupo settings",
  );
  if (!Array.isArray(data)) {
    throw new ChainUnavailableError("Kupo settings returned an unexpected response", 502);
  }
  const unit = `${network.settingsPolicyId}${SETTINGS_TOKEN_NAME}`;
  const candidates = (data as KupoMatch[]).map(mapKupoMatch);
  return decodeSingleSettings(candidates, unit, network);
}

// ---------------------------------------------------------------------------
// Blockfrost / Demeter (Blockfrost-compatible)
// ---------------------------------------------------------------------------

type BlockfrostUtxo = {
  tx_hash: string;
  output_index: number;
  address: string;
  amount: { unit: string; quantity: string }[];
  inline_datum?: string | null;
  data_hash?: string | null;
};

function blockfrostHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (apiKey) {
    headers.project_id = apiKey;
    headers["dmtr-api-key"] = apiKey;
  }
  return headers;
}

async function blockfrostDatum(
  indexer: IndexerConfig,
  utxo: BlockfrostUtxo,
  fetchImpl: FetchLike,
): Promise<string | undefined> {
  if (typeof utxo.inline_datum === "string" && utxo.inline_datum) {
    return utxo.inline_datum;
  }
  if (utxo.data_hash) {
    const data = (await requestJson(
      `${indexer.url}/scripts/datum/${utxo.data_hash}`,
      { headers: blockfrostHeaders(indexer.apiKey) },
      fetchImpl,
      "Blockfrost datum",
    )) as { cbor?: unknown };
    if (typeof data?.cbor === "string" && data.cbor) return data.cbor;
  }
  return undefined;
}

async function mapBlockfrostUtxo(
  indexer: IndexerConfig,
  utxo: BlockfrostUtxo,
  fetchImpl: FetchLike,
): Promise<ChainUtxo> {
  const datum = await blockfrostDatum(indexer, utxo, fetchImpl);
  return {
    input: {
      txHash: utxo.tx_hash,
      outputIndex: Number(utxo.output_index),
    },
    output: {
      address: utxo.address,
      amount: utxo.amount.map((a) => ({
        unit: a.unit,
        quantity: String(a.quantity),
      })),
      ...(datum ? { plutusData: datum } : {}),
    },
  };
}

async function blockfrostFetchStreams(
  indexer: IndexerConfig,
  network: NetworkConfig,
  fetchImpl: FetchLike,
): Promise<ChainUtxo[]> {
  const address = buildAddressFromCredentials(
    { kind: "script", hash: network.scriptHash },
    null,
    network.networkId,
  );
  const streams: ChainUtxo[] = [];
  for (let page = 1; page <= BLOCKFROST_MAX_PAGES; page++) {
    const data = await requestJson(
      `${indexer.url}/addresses/${address}/utxos?page=${page}&count=${BLOCKFROST_PAGE_SIZE}`,
      { headers: blockfrostHeaders(indexer.apiKey) },
      fetchImpl,
      "Blockfrost utxos",
    );
    if (!Array.isArray(data)) {
      throw new ChainUnavailableError("Blockfrost utxos returned an unexpected response", 502);
    }
    if (data.length === 0) return streams;
    for (const item of data as BlockfrostUtxo[]) {
      streams.push(await mapBlockfrostUtxo(indexer, item, fetchImpl));
    }
    if (data.length < BLOCKFROST_PAGE_SIZE) return streams;
    if (page === BLOCKFROST_MAX_PAGES) {
      throw new ChainUnavailableError("Blockfrost utxos exceeded the page limit", 502);
    }
  }
  return streams;
}

async function blockfrostResolveUtxos(
  indexer: IndexerConfig,
  refs: OutRef[],
  fetchImpl: FetchLike,
): Promise<ChainUtxo[]> {
  const result: ChainUtxo[] = [];
  const txHashes = [...new Set(refs.map((r) => r.txHash))];
  for (const txHash of txHashes) {
    const data = (await requestJson(
      `${indexer.url}/txs/${txHash}/utxos`,
      { headers: blockfrostHeaders(indexer.apiKey) },
      fetchImpl,
      "Blockfrost tx utxos",
    )) as { outputs?: BlockfrostUtxo[] };
    if (!data || !Array.isArray(data.outputs)) {
      throw new ChainUnavailableError("Blockfrost tx utxos returned an unexpected response", 502);
    }
    const wanted = new Set(
      refs
        .filter((r) => r.txHash.toLowerCase() === txHash.toLowerCase())
        .map((r) => r.outputIndex),
    );
    for (const output of data.outputs) {
      if (!wanted.has(Number(output.output_index))) continue;
      result.push(
        await mapBlockfrostUtxo(
          indexer,
          { ...output, tx_hash: txHash },
          fetchImpl,
        ),
      );
    }
  }
  return filterToRefs(result, refs);
}

async function blockfrostFetchSettings(
  indexer: IndexerConfig,
  network: NetworkConfig,
  fetchImpl: FetchLike,
): Promise<ChainSettings> {
  const unit = `${network.settingsPolicyId}${SETTINGS_TOKEN_NAME}`;
  const data = await requestJson(
    `${indexer.url}/addresses/${network.settingsAddress}/utxos/${unit}?page=1&count=10`,
    { headers: blockfrostHeaders(indexer.apiKey) },
    fetchImpl,
    "Blockfrost settings",
  );
  if (!Array.isArray(data)) {
    throw new ChainUnavailableError("Blockfrost settings returned an unexpected response", 502);
  }
  const candidates: ChainUtxo[] = [];
  for (const item of data as BlockfrostUtxo[]) {
    candidates.push(await mapBlockfrostUtxo(indexer, item, fetchImpl));
  }
  return decodeSingleSettings(candidates, unit, network);
}

// ---------------------------------------------------------------------------
// Koios
// ---------------------------------------------------------------------------

type KoiosUtxo = {
  tx_hash: string;
  tx_index: number;
  address: string;
  value: string | number;
  asset_list?: Array<{
    policy_id: string;
    asset_name: string;
    quantity: string | number;
  }> | null;
  inline_datum?: unknown;
  datum_hash?: string | null;
};

function koiosHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
  };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  return headers;
}

function koiosInlineDatum(value: unknown): string | undefined {
  if (typeof value === "string" && value) return value;
  if (value && typeof value === "object") {
    const obj = value as { bytes?: unknown; value?: unknown };
    if (typeof obj.bytes === "string" && obj.bytes) return obj.bytes;
    if (typeof obj.value === "string" && obj.value) return obj.value;
  }
  return undefined;
}

function mapKoiosUtxo(utxo: KoiosUtxo): ChainUtxo {
  const amount: { unit: string; quantity: string }[] = [
    { unit: "lovelace", quantity: String(utxo.value) },
  ];
  for (const asset of utxo.asset_list ?? []) {
    amount.push({
      unit: `${asset.policy_id}${asset.asset_name}`,
      quantity: String(asset.quantity),
    });
  }
  const datum = koiosInlineDatum(utxo.inline_datum);
  return {
    input: {
      txHash: utxo.tx_hash,
      outputIndex: Number(utxo.tx_index),
    },
    output: {
      address: utxo.address,
      amount,
      ...(datum ? { plutusData: datum } : {}),
    },
  };
}

async function koiosFetchStreams(
  indexer: IndexerConfig,
  network: NetworkConfig,
  fetchImpl: FetchLike,
): Promise<ChainUtxo[]> {
  const streams: ChainUtxo[] = [];
  for (let page = 0; page < KOIOS_MAX_PAGES; page++) {
    const offset = page * KOIOS_PAGE_SIZE;
    const data = await requestJson(
      `${indexer.url}/credential_utxos?limit=${KOIOS_PAGE_SIZE}&offset=${offset}`,
      {
        method: "POST",
        headers: koiosHeaders(indexer.apiKey),
        body: JSON.stringify({
          _payment_credentials: [network.scriptHash],
          _extended: true,
        }),
      },
      fetchImpl,
      "Koios credential utxos",
    );
    if (!Array.isArray(data)) {
      throw new ChainUnavailableError("Koios credential utxos returned an unexpected response", 502);
    }
    for (const item of data as KoiosUtxo[]) streams.push(mapKoiosUtxo(item));
    if (data.length < KOIOS_PAGE_SIZE) return streams;
  }
  throw new ChainUnavailableError("Koios credential utxos exceeded the page limit", 502);
}

async function koiosResolveUtxos(
  indexer: IndexerConfig,
  refs: OutRef[],
  fetchImpl: FetchLike,
): Promise<ChainUtxo[]> {
  const txHashes = [...new Set(refs.map((r) => r.txHash))];
  const data = await requestJson(
    `${indexer.url}/tx_utxos`,
    {
      method: "POST",
      headers: koiosHeaders(indexer.apiKey),
      body: JSON.stringify({ _tx_hashes: txHashes }),
    },
    fetchImpl,
    "Koios tx utxos",
  );
  if (!Array.isArray(data)) {
    throw new ChainUnavailableError("Koios tx utxos returned an unexpected response", 502);
  }
  return filterToRefs((data as KoiosUtxo[]).map(mapKoiosUtxo), refs);
}

const KOIOS_SETTINGS_PAGE_SIZE = 50;
const KOIOS_SETTINGS_MAX_PAGES = 10;

async function koiosFetchSettings(
  indexer: IndexerConfig,
  network: NetworkConfig,
  fetchImpl: FetchLike,
): Promise<ChainSettings> {
  const unit = `${network.settingsPolicyId}${SETTINGS_TOKEN_NAME}`;
  const candidates: ChainUtxo[] = [];
  let exhausted = true;
  for (let page = 0; page < KOIOS_SETTINGS_MAX_PAGES; page++) {
    const offset = page * KOIOS_SETTINGS_PAGE_SIZE;
    const data = await requestJson(
      `${indexer.url}/address_utxos?limit=${KOIOS_SETTINGS_PAGE_SIZE}&offset=${offset}`,
      {
        method: "POST",
        headers: koiosHeaders(indexer.apiKey),
        body: JSON.stringify({
          _addresses: [network.settingsAddress],
          _extended: true,
        }),
      },
      fetchImpl,
      "Koios settings",
    );
    if (!Array.isArray(data)) {
      throw new ChainUnavailableError("Koios settings returned an unexpected response", 502);
    }
    for (const row of data as KoiosUtxo[]) {
      candidates.push(mapKoiosUtxo(row));
    }
    if (data.length < KOIOS_SETTINGS_PAGE_SIZE) {
      exhausted = false;
      break;
    }
  }
  if (exhausted) {
    throw new ChainUnavailableError("Koios settings exceeded the page limit", 502);
  }
  return decodeSingleSettings(candidates, unit, network);
}

// ---------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------

function decodeSettingsUtxo(datumCbor: string, network: NetworkConfig): ChainSettings {
  try {
    const decoded = decodeSettings(datumCbor, network.networkId);
    return {
      feeCollectorAddress: decoded.state.current.feeCollector,
      buyoutFeeBps: decoded.state.current.buyoutFeeBps,
      paused: decoded.state.current.paused,
    };
  } catch (err) {
    throw new ChainUnavailableError(
      `Settings datum could not be decoded: ${err instanceof Error ? err.message : String(err)}`,
      502,
    );
  }
}

/**
 * VF-16: exactly one UTxO at the Settings address may carry the Settings NFT
 * and a datum. Decoy UTxOs without the NFT are ignored.
 */
function decodeSingleSettings(
  candidates: ChainUtxo[],
  unit: string,
  network: NetworkConfig,
): ChainSettings {
  const matches = candidates.filter(
    (u) =>
      u.output.amount.some((a) => a.unit === unit) && !!u.output.plutusData,
  );
  if (matches.length === 0) {
    throw new ChainUnavailableError("Settings UTxO was not found", 502);
  }
  if (matches.length > 1) {
    throw new ChainUnavailableError(
      "Settings NFT found in more than one UTxO",
      502,
    );
  }
  return decodeSettingsUtxo(matches[0]!.output.plutusData!, network);
}

type CacheEntry<T> = { value: T; expiresAt: number };

function cached<T>(
  cache: Map<NetworkName, CacheEntry<T>>,
  inflight: Map<NetworkName, Promise<T>>,
  network: NetworkName,
  ttlMs: number,
  load: () => Promise<T>,
): Promise<T> {
  const entry = cache.get(network);
  if (entry && entry.expiresAt > Date.now()) {
    return Promise.resolve(entry.value);
  }
  const pending = inflight.get(network);
  if (pending) return pending;
  const promise = load().then(
    (value) => {
      cache.set(network, { value, expiresAt: Date.now() + ttlMs });
      inflight.delete(network);
      return value;
    },
    (err) => {
      // Errors are never cached; the next request hits the indexer again.
      inflight.delete(network);
      throw err;
    },
  );
  inflight.set(network, promise);
  return promise;
}

async function tryIndexers<T>(
  network: NetworkConfig,
  run: (indexer: IndexerConfig) => Promise<T>,
): Promise<T> {
  let lastError: ChainUnavailableError | null = null;
  for (const indexer of network.indexers) {
    try {
      return await run(indexer);
    } catch (err) {
      lastError =
        err instanceof ChainUnavailableError
          ? err
          : new ChainUnavailableError(
              `${indexer.provider} failed: ${err instanceof Error ? err.message : String(err)}`,
              502,
            );
    }
  }
  throw lastError ?? new ChainUnavailableError("No indexer configured", 503);
}

export function createChainAdapter(
  config: ServerConfig,
  fetchImpl: FetchLike = fetch,
): ChainAdapter {
  function networkConfig(network: NetworkName): NetworkConfig {
    const networkConfig = config.networks[network];
    if (!networkConfig) {
      throw new ChainUnavailableError(`Network ${network} is not enabled`, 502);
    }
    return networkConfig;
  }

  const streamsCache = new Map<NetworkName, CacheEntry<ChainUtxo[]>>();
  const streamsInflight = new Map<NetworkName, Promise<ChainUtxo[]>>();
  const settingsCache = new Map<NetworkName, CacheEntry<ChainSettings>>();
  const settingsInflight = new Map<NetworkName, Promise<ChainSettings>>();

  return {
    async resolveUtxos(network, refs) {
      if (refs.length === 0) return [];
      const net = networkConfig(network);
      return tryIndexers(net, (indexer) => {
        if (indexer.provider === "kupo") {
          return kupoResolveUtxos(indexer, refs, fetchImpl);
        }
        if (indexer.provider === "blockfrost") {
          return blockfrostResolveUtxos(indexer, refs, fetchImpl);
        }
        return koiosResolveUtxos(indexer, refs, fetchImpl);
      });
    },

    async fetchStreams(network) {
      return cached(
        streamsCache,
        streamsInflight,
        network,
        STREAMS_CACHE_TTL_MS,
        () => {
          const net = networkConfig(network);
          return tryIndexers(net, (indexer) => {
            if (indexer.provider === "kupo") {
              return kupoFetchStreams(indexer, net, fetchImpl);
            }
            if (indexer.provider === "blockfrost") {
              return blockfrostFetchStreams(indexer, net, fetchImpl);
            }
            return koiosFetchStreams(indexer, net, fetchImpl);
          });
        },
      );
    },

    async fetchSettings(network) {
      return cached(
        settingsCache,
        settingsInflight,
        network,
        SETTINGS_CACHE_TTL_MS,
        () => {
          const net = networkConfig(network);
          return tryIndexers(net, (indexer) => {
            if (indexer.provider === "kupo") {
              return kupoFetchSettings(indexer, net, fetchImpl);
            }
            if (indexer.provider === "blockfrost") {
              return blockfrostFetchSettings(indexer, net, fetchImpl);
            }
            return koiosFetchSettings(indexer, net, fetchImpl);
          });
        },
      );
    },
  };
}
