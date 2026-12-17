import { describe, expect, it } from "vitest";

import { ConfigError, loadConfig } from "./config.js";

const SCRIPT_HASH = "a".repeat(56);
const SETTINGS_POLICY = "b".repeat(56);
const MAINNET_ADDRESS = `addr1${"q".repeat(50)}`;
const PREPROD_ADDRESS = `addr_test1${"q".repeat(50)}`;

function baseEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    LIQUIVEST_NETWORKS: "preprod",
    PREPROD_SCRIPT_HASH: SCRIPT_HASH,
    PREPROD_SETTINGS_POLICY_ID: SETTINGS_POLICY,
    PREPROD_SETTINGS_ADDRESS: PREPROD_ADDRESS,
    ...overrides,
  };
}

describe("loadConfig", () => {
  it("loads the preprod profile with a koios fallback and default host/port/db", () => {
    const config = loadConfig(baseEnv());
    expect(config.port).toBe(8787);
    expect(config.host).toBe("127.0.0.1");
    expect(config.databasePath).toBe("./data/liquivest.sqlite");
    const preprod = config.networks.preprod;
    expect(preprod).toBeDefined();
    expect(preprod!.networkId).toBe(0);
    expect(preprod!.scriptHash).toBe(SCRIPT_HASH);
    expect(preprod!.settingsPolicyId).toBe(SETTINGS_POLICY);
    expect(preprod!.indexers).toHaveLength(1);
    expect(preprod!.indexers[0]!.provider).toBe("koios");
    expect(preprod!.demo).toBeUndefined();
    expect(config.networks.mainnet).toBeUndefined();
  });

  it("sorts indexers by LIQUIVEST_INDEXER_ORDER and includes only configured sources", () => {
    const config = loadConfig(
      baseEnv({
        LIQUIVEST_INDEXER_ORDER: "blockfrost,kupo,koios",
        PREPROD_KUPO_URL: "https://kupo.example.com/api/v1/",
        PREPROD_BLOCKFROST_PROJECT_ID: "preprod123",
        PREPROD_BLOCKFROST_URL: "https://cardano-preprod.blockfrost.io/api/v0",
        PREPROD_KOIOS_API_KEY: "koios-key",
      }),
    );
    const indexers = config.networks.preprod!.indexers;
    expect(indexers.map((i) => i.provider)).toEqual([
      "blockfrost",
      "kupo",
      "koios",
    ]);
    expect(indexers[0]!.apiKey).toBe("preprod123");
    expect(indexers[1]!.url).toBe("https://kupo.example.com/api/v1");
    expect(indexers[2]!.apiKey).toBe("koios-key");
  });

  it("loads mainnet and preprod independently", () => {
    const config = loadConfig(
      baseEnv({
        LIQUIVEST_NETWORKS: "mainnet,preprod",
        MAINNET_SCRIPT_HASH: "c".repeat(56),
        MAINNET_SETTINGS_POLICY_ID: "d".repeat(56),
        MAINNET_SETTINGS_ADDRESS: MAINNET_ADDRESS,
        MAINNET_KUPO_URL: "https://kupo.mainnet.example",
      }),
    );
    expect(Object.keys(config.networks).sort()).toEqual(["mainnet", "preprod"]);
    expect(config.networks.mainnet!.networkId).toBe(1);
    expect(config.networks.mainnet!.scriptHash).toBe("c".repeat(56));
    expect(config.networks.mainnet!.indexers[0]!.provider).toBe("kupo");
    expect(config.networks.preprod!.networkId).toBe(0);
  });

  it("aborts when a required variable is missing", () => {
    expect(() => loadConfig(baseEnv({ PREPROD_SCRIPT_HASH: undefined }))).toThrow(
      /PREPROD_SCRIPT_HASH/,
    );
    expect(() =>
      loadConfig(baseEnv({ PREPROD_SETTINGS_ADDRESS: undefined })),
    ).toThrow(ConfigError);
  });

  it("rejects malformed hashes and addresses", () => {
    expect(() => loadConfig(baseEnv({ PREPROD_SCRIPT_HASH: "xyz" }))).toThrow(
      ConfigError,
    );
    // Mainnet address in the preprod profile is rejected.
    expect(() =>
      loadConfig(baseEnv({ PREPROD_SETTINGS_ADDRESS: MAINNET_ADDRESS })),
    ).toThrow(/PREPROD_SETTINGS_ADDRESS/);
  });

  it("never reads the demo mnemonic for the mainnet profile", () => {
    const config = loadConfig(
      baseEnv({
        LIQUIVEST_NETWORKS: "mainnet",
        LIQUIVEST_DEMO_MNEMONIC: Array(12).fill("word").join(" "),
        MAINNET_SCRIPT_HASH: SCRIPT_HASH,
        MAINNET_SETTINGS_POLICY_ID: SETTINGS_POLICY,
        MAINNET_SETTINGS_ADDRESS: MAINNET_ADDRESS,
      }),
    );
    expect(config.networks.mainnet!.demo).toBeUndefined();
    expect(config.networks.preprod).toBeUndefined();
  });

  it("enables the demo sandbox on preprod when the mnemonic is set", () => {
    const config = loadConfig(
      baseEnv({
        LIQUIVEST_DEMO_MNEMONIC: Array(12).fill("word").join(" "),
        LIQUIVEST_DEMO_DAILY_CAP_LOVELACE: "25000000",
      }),
    );
    expect(config.networks.preprod!.demo).toEqual({
      mnemonic: Array(12).fill("word"),
      dailyLimitLovelace: 25_000_000,
      globalDailyLimitLovelace: 500_000_000,
    });
  });

  it("parses rate limits, proxy trust and the CORS allow-list", () => {
    const config = loadConfig(
      baseEnv({
        LIQUIVEST_RATE_LIMIT_GET_PER_MIN: "60",
        LIQUIVEST_RATE_LIMIT_POST_PER_MIN: "5",
        LIQUIVEST_TRUST_PROXY: "1",
        LIQUIVEST_ALLOWED_ORIGINS: "https://app.example, https://app.example/",
      }),
    );
    expect(config.rateLimit).toEqual({ getPerMin: 60, postPerMin: 5 });
    expect(config.trustProxy).toBe(true);
    expect(config.allowedOrigins).toEqual(["https://app.example"]);
  });

  it("rejects wildcard CORS origins", () => {
    expect(() =>
      loadConfig(baseEnv({ LIQUIVEST_ALLOWED_ORIGINS: "*" })),
    ).toThrow(ConfigError);
  });

  it("rejects unknown networks and indexers", () => {
    expect(() => loadConfig(baseEnv({ LIQUIVEST_NETWORKS: "preview" }))).toThrow(
      ConfigError,
    );
    expect(() =>
      loadConfig(baseEnv({ LIQUIVEST_INDEXER_ORDER: "kupo,espresso" })),
    ).toThrow(ConfigError);
  });
});
