/**
 * Server configuration, loaded independently per network profile.
 *
 * Every mandatory value is validated at startup. A missing or malformed value
 * throws `ConfigError` so the process aborts before it serves any request.
 * The mainnet profile never reads `LIQUIVEST_DEMO_MNEMONIC`.
 */

export type NetworkName = "mainnet" | "preprod";
export type IndexerProvider = "kupo" | "blockfrost" | "koios";

export const NETWORK_NAMES: readonly NetworkName[] = ["mainnet", "preprod"];
export const NETWORK_IDS: Record<NetworkName, 0 | 1> = {
  preprod: 0,
  mainnet: 1,
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export type IndexerConfig = {
  provider: IndexerProvider;
  url: string;
  apiKey?: string;
};

export type DemoConfig = {
  mnemonic: string[];
  dailyLimitLovelace: number;
  globalDailyLimitLovelace: number;
};

export type RateLimitConfig = {
  getPerMin: number;
  postPerMin: number;
};

export type NetworkConfig = {
  network: NetworkName;
  networkId: 0 | 1;
  /** LiquiVest stream script hash (hex, 28 bytes). */
  scriptHash: string;
  /** Settings NFT policy id (hex, 28 bytes). */
  settingsPolicyId: string;
  /** Settings script address (bech32, matching the network). */
  settingsAddress: string;
  /** Indexer sources in priority order. */
  indexers: IndexerConfig[];
  /** Present on preprod only. */
  demo?: DemoConfig;
};

export type ServerConfig = {
  port: number;
  host: string;
  databasePath: string;
  networks: Partial<Record<NetworkName, NetworkConfig>>;
  rateLimit: RateLimitConfig;
  trustProxy: boolean;
  /** Explicit CORS allow-list. Empty means same-origin only (no CORS headers). */
  allowedOrigins: string[];
};

type Env = Record<string, string | undefined>;

const DEFAULT_PORT = 8787;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_DB_PATH = "./data/liquivest.sqlite";
const DEFAULT_NETWORKS = "preprod";
const DEFAULT_INDEXER_ORDER = "kupo,blockfrost,koios";
const DEFAULT_DEMO_DAILY_CAP_LOVELACE = 50_000_000;
const DEFAULT_DEMO_GLOBAL_CAP_LOVELACE = 500_000_000;
const DEFAULT_RATE_LIMIT_GET_PER_MIN = 120;
const DEFAULT_RATE_LIMIT_POST_PER_MIN = 20;

const HEX_56 = /^[0-9a-f]{56}$/i;
const BECH32_BODY = /^[02-9ac-hj-np-z]+$/;
const ADDRESS_PREFIX: Record<NetworkName, string> = {
  mainnet: "addr1",
  preprod: "addr_test1",
};

const NETWORK_VAR_PREFIX: Record<NetworkName, string> = {
  mainnet: "MAINNET",
  preprod: "PREPROD",
};

function read(env: Env, name: string): string {
  return (env[name] ?? "").trim();
}

function requireVar(env: Env, name: string): string {
  const value = read(env, name);
  if (!value) {
    throw new ConfigError(`Missing required environment variable: ${name}`);
  }
  return value;
}

function requireHex56(env: Env, name: string): string {
  const value = requireVar(env, name).toLowerCase();
  if (!HEX_56.test(value)) {
    throw new ConfigError(`${name} must be a 56-character hex hash`);
  }
  return value;
}

function requireAddress(env: Env, name: string, network: NetworkName): string {
  const value = requireVar(env, name);
  const prefix = ADDRESS_PREFIX[network];
  const rest = value.startsWith(prefix) ? value.slice(prefix.length) : "";
  if (!rest || !BECH32_BODY.test(rest)) {
    throw new ConfigError(`${name} must be a valid ${network} bech32 address`);
  }
  return value;
}

function requireHttpUrl(name: string, value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(`${name} must be a valid http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`${name} must be a valid http(s) URL`);
  }
  return value.replace(/\/+$/, "");
}

function parseIndexerOrder(env: Env): IndexerProvider[] {
  const raw = read(env, "LIQUIVEST_INDEXER_ORDER") || DEFAULT_INDEXER_ORDER;
  const order: IndexerProvider[] = [];
  for (const part of raw.split(",")) {
    const value = part.trim().toLowerCase();
    if (!value) continue;
    if (value !== "kupo" && value !== "blockfrost" && value !== "koios") {
      throw new ConfigError(
        `Unknown indexer "${value}" in LIQUIVEST_INDEXER_ORDER (expected kupo, blockfrost or koios)`,
      );
    }
    if (!order.includes(value)) order.push(value);
  }
  if (order.length === 0) {
    throw new ConfigError("LIQUIVEST_INDEXER_ORDER must list at least one indexer");
  }
  return order;
}

function koiosBaseUrl(network: NetworkName): string {
  return network === "mainnet"
    ? "https://api.koios.rest/api/v1"
    : "https://preprod.koios.rest/api/v1";
}

function buildIndexers(
  env: Env,
  network: NetworkName,
  prefix: string,
  order: IndexerProvider[],
): IndexerConfig[] {
  const indexers: IndexerConfig[] = [];
  for (const provider of order) {
    if (provider === "kupo") {
      const kupoUrl = read(env, `${prefix}_KUPO_URL`);
      if (kupoUrl) {
        indexers.push({
          provider,
          url: requireHttpUrl(`${prefix}_KUPO_URL`, kupoUrl),
        });
      }
      continue;
    }
    if (provider === "blockfrost") {
      const demeterKey = read(env, `${prefix}_DEMETER_API_KEY`);
      if (demeterKey) {
        const customUrl = read(env, `${prefix}_DEMETER_URL`);
        const url =
          customUrl || `https://${demeterKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;
        indexers.push({
          provider,
          url: requireHttpUrl(`${prefix}_DEMETER_URL`, url),
          apiKey: customUrl ? demeterKey : undefined,
        });
        continue;
      }
      const projectId = read(env, `${prefix}_BLOCKFROST_PROJECT_ID`);
      if (projectId) {
        const customUrl = read(env, `${prefix}_BLOCKFROST_URL`);
        const url = customUrl || "https://cardano-mainnet.blockfrost.io/api/v0";
        if (!customUrl && network !== "mainnet") {
          throw new ConfigError(
            `${prefix}_BLOCKFROST_URL is required for ${network} with Blockfrost`,
          );
        }
        indexers.push({
          provider,
          url: requireHttpUrl(`${prefix}_BLOCKFROST_URL`, url),
          apiKey: projectId,
        });
      }
      continue;
    }
    // Koios works without a key on public rate limits.
    indexers.push({
      provider,
      url: koiosBaseUrl(network),
      apiKey: read(env, `${prefix}_KOIOS_API_KEY`) || undefined,
    });
  }
  return indexers;
}

function parsePort(env: Env): number {
  const raw = read(env, "LIQUIVEST_PORT");
  if (!raw) return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError("LIQUIVEST_PORT must be an integer between 1 and 65535");
  }
  return port;
}

function parseEnabledNetworks(env: Env): NetworkName[] {
  const raw = read(env, "LIQUIVEST_NETWORKS") || DEFAULT_NETWORKS;
  const result: NetworkName[] = [];
  for (const part of raw.split(",")) {
    const value = part.trim().toLowerCase();
    if (!value) continue;
    if (value !== "mainnet" && value !== "preprod") {
      throw new ConfigError(
        `Unknown network "${value}" in LIQUIVEST_NETWORKS (expected mainnet or preprod)`,
      );
    }
    if (!result.includes(value)) result.push(value);
  }
  if (result.length === 0) {
    throw new ConfigError("LIQUIVEST_NETWORKS must list at least one network");
  }
  return result;
}

function parsePositiveInt(env: Env, name: string, fallback: number): number {
  const raw = read(env, name);
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ConfigError(`${name} must be a positive integer`);
  }
  return value;
}

function parseDailyCap(env: Env): number {
  return parsePositiveInt(
    env,
    "LIQUIVEST_DEMO_DAILY_CAP_LOVELACE",
    DEFAULT_DEMO_DAILY_CAP_LOVELACE,
  );
}

function parseDemoGlobalCap(env: Env): number {
  return parsePositiveInt(
    env,
    "LIQUIVEST_DEMO_GLOBAL_CAP_LOVELACE",
    DEFAULT_DEMO_GLOBAL_CAP_LOVELACE,
  );
}

function parseTrustProxy(env: Env): boolean {
  const raw = read(env, "LIQUIVEST_TRUST_PROXY").toLowerCase();
  return raw === "1" || raw === "true";
}

function parseAllowedOrigins(env: Env): string[] {
  const raw = read(env, "LIQUIVEST_ALLOWED_ORIGINS");
  if (!raw) return [];
  const origins: string[] = [];
  for (const part of raw.split(",")) {
    const value = part.trim();
    if (!value) continue;
    if (value.includes("*")) {
      throw new ConfigError(
        "LIQUIVEST_ALLOWED_ORIGINS must not contain wildcards",
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new ConfigError(
        "LIQUIVEST_ALLOWED_ORIGINS must be a comma-separated list of origins",
      );
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ConfigError(
        "LIQUIVEST_ALLOWED_ORIGINS entries must be http(s) origins",
      );
    }
    if (!origins.includes(parsed.origin)) origins.push(parsed.origin);
  }
  return origins;
}

function loadNetwork(
  env: Env,
  network: NetworkName,
  order: IndexerProvider[],
): NetworkConfig {
  const prefix = NETWORK_VAR_PREFIX[network];
  const scriptHash = requireHex56(env, `${prefix}_SCRIPT_HASH`);
  const settingsPolicyId = requireHex56(env, `${prefix}_SETTINGS_POLICY_ID`);
  const settingsAddress = requireAddress(
    env,
    `${prefix}_SETTINGS_ADDRESS`,
    network,
  );
  const indexers = buildIndexers(env, network, prefix, order);
  if (indexers.length === 0) {
    throw new ConfigError(
      `No indexer configured for ${network}: set ${prefix}_KUPO_URL, ${prefix}_DEMETER_API_KEY or ${prefix}_BLOCKFROST_PROJECT_ID`,
    );
  }

  const config: NetworkConfig = {
    network,
    networkId: NETWORK_IDS[network],
    scriptHash,
    settingsPolicyId,
    settingsAddress,
    indexers,
  };

  // Demo credentials exist on preprod only. Mainnet never reads this variable.
  if (network === "preprod") {
    const mnemonicRaw = read(env, "LIQUIVEST_DEMO_MNEMONIC");
    if (mnemonicRaw) {
      const mnemonic = mnemonicRaw.split(/\s+/);
      if (mnemonic.length < 12) {
        throw new ConfigError(
          "LIQUIVEST_DEMO_MNEMONIC must contain at least 12 words",
        );
      }
      config.demo = {
        mnemonic,
        dailyLimitLovelace: parseDailyCap(env),
        globalDailyLimitLovelace: parseDemoGlobalCap(env),
      };
    }
  }

  return config;
}

/**
 * Load and validate the full server configuration.
 * Throws `ConfigError` on the first missing or malformed value.
 */
export function loadConfig(env: Env = process.env): ServerConfig {
  const networks = parseEnabledNetworks(env);
  const order = parseIndexerOrder(env);
  const port = parsePort(env);
  const host = read(env, "LIQUIVEST_HOST") || DEFAULT_HOST;
  const databasePath = read(env, "LIQUIVEST_DB_PATH") || DEFAULT_DB_PATH;
  const rateLimit: RateLimitConfig = {
    getPerMin: parsePositiveInt(
      env,
      "LIQUIVEST_RATE_LIMIT_GET_PER_MIN",
      DEFAULT_RATE_LIMIT_GET_PER_MIN,
    ),
    postPerMin: parsePositiveInt(
      env,
      "LIQUIVEST_RATE_LIMIT_POST_PER_MIN",
      DEFAULT_RATE_LIMIT_POST_PER_MIN,
    ),
  };
  const trustProxy = parseTrustProxy(env);
  const allowedOrigins = parseAllowedOrigins(env);

  const resolved: Partial<Record<NetworkName, NetworkConfig>> = {};
  for (const network of networks) {
    resolved[network] = loadNetwork(env, network, order);
  }

  return {
    port,
    host,
    databasePath,
    networks: resolved,
    rateLimit,
    trustProxy,
    allowedOrigins,
  };
}
