import { afterEach, describe, expect, it, vi } from "vitest";
import { mConStr0, mConStr1, serializeData } from "@meshsdk/core";
import {
  buildAddressFromCredentials,
  protocolSettingsData,
} from "liquivest-off-chain";

import { ChainUnavailableError, createChainAdapter } from "./chain.js";
import type { ChainUtxo } from "./chain.js";
import { loadConfig } from "./config.js";
import type { ServerConfig } from "./config.js";

const SETTINGS_ADDRESS = `addr_test1${"q".repeat(50)}`;
const SETTINGS_POLICY = "b".repeat(56);
const COLLECTOR_ADDRESS = buildAddressFromCredentials(
  { kind: "key", hash: "d".repeat(56) },
  null,
  0,
);

function settingsDatumCbor(): string {
  const params = {
    paused: false,
    buyoutFeeBps: 250,
    feeCollector: COLLECTOR_ADDRESS,
    maxValidityMs: 3_600_000,
  };
  return serializeData(
    mConStr0([protocolSettingsData(params), mConStr1([]), mConStr1([])]),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createChainAdapter", () => {
  it("reads and decodes Settings from Kupo", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json([
        {
          transaction_id: "9".repeat(64),
          output_index: 0,
          address: SETTINGS_ADDRESS,
          value: {
            coins: 2_000_000,
            assets: { [`${SETTINGS_POLICY}.73657474696e6773`]: 1 },
          },
          datum: settingsDatumCbor(),
        },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const config = loadConfig({
      LIQUIVEST_NETWORKS: "preprod",
      PREPROD_SCRIPT_HASH: "a".repeat(56),
      PREPROD_SETTINGS_POLICY_ID: SETTINGS_POLICY,
      PREPROD_SETTINGS_ADDRESS: SETTINGS_ADDRESS,
      PREPROD_KUPO_URL: "https://kupo.example",
      LIQUIVEST_INDEXER_ORDER: "kupo",
    });
    const chain = createChainAdapter(config);
    const settings = await chain.fetchSettings("preprod");
    expect(settings).toEqual({
      feeCollectorAddress: COLLECTOR_ADDRESS,
      buyoutFeeBps: 250,
      paused: false,
    });
    expect(String(fetchMock.mock.calls[0]![0])).toContain(
      `/matches/${SETTINGS_ADDRESS}?unspent&resolve_hashes`,
    );
  });

  it("throws ChainUnavailableError when every indexer fails", async () => {
    const config = loadConfig({
      LIQUIVEST_NETWORKS: "preprod",
      PREPROD_SCRIPT_HASH: "a".repeat(56),
      PREPROD_SETTINGS_POLICY_ID: SETTINGS_POLICY,
      PREPROD_SETTINGS_ADDRESS: SETTINGS_ADDRESS,
      PREPROD_KUPO_URL: "https://kupo.example",
      LIQUIVEST_INDEXER_ORDER: "kupo",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("down", { status: 503 })),
    );
    const chain = createChainAdapter(config);
    await expect(
      chain.resolveUtxos("preprod", [
        { txHash: "1".repeat(64), outputIndex: 0 },
      ]),
    ).rejects.toBeInstanceOf(ChainUnavailableError);
  });

  it("VF-16: Blockfrost ignores decoy settings UTxO without the NFT and uses the real one", async () => {
    const unit = `${SETTINGS_POLICY}${"73657474696e6773"}`;
    const decoy = {
      tx_hash: "1".repeat(64),
      output_index: 0,
      address: SETTINGS_ADDRESS,
      amount: [{ unit: "lovelace", quantity: "2000000" }],
      inline_datum: settingsDatumCbor(),
      data_hash: null,
    };
    const real = {
      tx_hash: "2".repeat(64),
      output_index: 1,
      address: SETTINGS_ADDRESS,
      amount: [
        { unit: "lovelace", quantity: "2000000" },
        { unit, quantity: "1" },
      ],
      inline_datum: settingsDatumCbor(),
      data_hash: null,
    };
    const fetchMock = vi.fn(async () => Response.json([decoy, real]));
    vi.stubGlobal("fetch", fetchMock);
    const config = loadConfig({
      LIQUIVEST_NETWORKS: "preprod",
      PREPROD_SCRIPT_HASH: "a".repeat(56),
      PREPROD_SETTINGS_POLICY_ID: SETTINGS_POLICY,
      PREPROD_SETTINGS_ADDRESS: SETTINGS_ADDRESS,
      PREPROD_BLOCKFROST_PROJECT_ID: "proj",
      PREPROD_BLOCKFROST_URL: "https://blockfrost.example",
      LIQUIVEST_INDEXER_ORDER: "blockfrost",
    });
    const chain = createChainAdapter(config);
    const settings = await chain.fetchSettings("preprod");
    expect(settings.buyoutFeeBps).toBe(250);
    expect(String(fetchMock.mock.calls[0]![0])).toContain(
      `/utxos/${unit}`,
    );
  });

  it("VF-16: Blockfrost errors when only decoy settings UTxO exists", async () => {
    const decoy = {
      tx_hash: "1".repeat(64),
      output_index: 0,
      address: SETTINGS_ADDRESS,
      amount: [{ unit: "lovelace", quantity: "2000000" }],
      inline_datum: settingsDatumCbor(),
      data_hash: null,
    };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json([decoy])));
    const config = loadConfig({
      LIQUIVEST_NETWORKS: "preprod",
      PREPROD_SCRIPT_HASH: "a".repeat(56),
      PREPROD_SETTINGS_POLICY_ID: SETTINGS_POLICY,
      PREPROD_SETTINGS_ADDRESS: SETTINGS_ADDRESS,
      PREPROD_BLOCKFROST_PROJECT_ID: "proj",
      PREPROD_BLOCKFROST_URL: "https://blockfrost.example",
      LIQUIVEST_INDEXER_ORDER: "blockfrost",
    });
    const chain = createChainAdapter(config);
    await expect(chain.fetchSettings("preprod")).rejects.toThrow(
      /Settings UTxO was not found/,
    );
  });

  it("VF-16: Blockfrost errors when Settings NFT appears in more than one UTxO", async () => {
    const unit = `${SETTINGS_POLICY}${"73657474696e6773"}`;
    const mk = (tx: string) => ({
      tx_hash: tx,
      output_index: 0,
      address: SETTINGS_ADDRESS,
      amount: [
        { unit: "lovelace", quantity: "2000000" },
        { unit, quantity: "1" },
      ],
      inline_datum: settingsDatumCbor(),
      data_hash: null,
    });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json([mk("1".repeat(64)), mk("2".repeat(64))])));
    const config = loadConfig({
      LIQUIVEST_NETWORKS: "preprod",
      PREPROD_SCRIPT_HASH: "a".repeat(56),
      PREPROD_SETTINGS_POLICY_ID: SETTINGS_POLICY,
      PREPROD_SETTINGS_ADDRESS: SETTINGS_ADDRESS,
      PREPROD_BLOCKFROST_PROJECT_ID: "proj",
      PREPROD_BLOCKFROST_URL: "https://blockfrost.example",
      LIQUIVEST_INDEXER_ORDER: "blockfrost",
    });
    const chain = createChainAdapter(config);
    await expect(chain.fetchSettings("preprod")).rejects.toThrow(
      /Settings NFT found in more than one UTxO/,
    );
  });

  it("VF-16: Kupo errors when Settings NFT appears in more than one UTxO", async () => {
    const match = (tx: string) => ({
      transaction_id: tx,
      output_index: 0,
      address: SETTINGS_ADDRESS,
      value: {
        coins: 2_000_000,
        assets: { [`${SETTINGS_POLICY}.73657474696e6773`]: 1 },
      },
      datum: settingsDatumCbor(),
    });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json([match("1".repeat(64)), match("2".repeat(64))])));
    const config = loadConfig({
      LIQUIVEST_NETWORKS: "preprod",
      PREPROD_SCRIPT_HASH: "a".repeat(56),
      PREPROD_SETTINGS_POLICY_ID: SETTINGS_POLICY,
      PREPROD_SETTINGS_ADDRESS: SETTINGS_ADDRESS,
      PREPROD_KUPO_URL: "https://kupo.example",
      LIQUIVEST_INDEXER_ORDER: "kupo",
    });
    const chain = createChainAdapter(config);
    await expect(chain.fetchSettings("preprod")).rejects.toThrow(
      /Settings NFT found in more than one UTxO/,
    );
  });

  it("VF-16: Koios errors when Settings NFT appears in more than one UTxO", async () => {
    const unit = `${SETTINGS_POLICY}73657474696e6773`;
    const mk = (tx: string) => ({
      tx_hash: tx,
      tx_index: 0,
      address: SETTINGS_ADDRESS,
      value: "2000000",
      asset_list: [
        { policy_id: SETTINGS_POLICY, asset_name: "73657474696e6773", quantity: "1" },
      ],
      inline_datum: { bytes: settingsDatumCbor() },
      datum_hash: null,
    });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json([mk("1".repeat(64)), mk("2".repeat(64))])));
    const config = loadConfig({
      LIQUIVEST_NETWORKS: "preprod",
      PREPROD_SCRIPT_HASH: "a".repeat(56),
      PREPROD_SETTINGS_POLICY_ID: SETTINGS_POLICY,
      PREPROD_SETTINGS_ADDRESS: SETTINGS_ADDRESS,
      LIQUIVEST_INDEXER_ORDER: "koios",
    });
    const chain = createChainAdapter(config);
    await expect(chain.fetchSettings("preprod")).rejects.toThrow(
      /Settings NFT found in more than one UTxO/,
    );
  });
});

const UNIT = `${SETTINGS_POLICY}73657474696e6773`;

function blockfrostConfig(): ServerConfig {
  return loadConfig({
    LIQUIVEST_NETWORKS: "preprod",
    PREPROD_SCRIPT_HASH: "a".repeat(56),
    PREPROD_SETTINGS_POLICY_ID: SETTINGS_POLICY,
    PREPROD_SETTINGS_ADDRESS: SETTINGS_ADDRESS,
    PREPROD_BLOCKFROST_PROJECT_ID: "proj",
    PREPROD_BLOCKFROST_URL: "https://bf.example/api/v0",
    LIQUIVEST_INDEXER_ORDER: "blockfrost",
  });
}

function kupoConfig(): ServerConfig {
  return loadConfig({
    LIQUIVEST_NETWORKS: "preprod",
    PREPROD_SCRIPT_HASH: "a".repeat(56),
    PREPROD_SETTINGS_POLICY_ID: SETTINGS_POLICY,
    PREPROD_SETTINGS_ADDRESS: SETTINGS_ADDRESS,
    PREPROD_KUPO_URL: "https://kupo.example",
    LIQUIVEST_INDEXER_ORDER: "kupo",
  });
}

function koiosConfig(): ServerConfig {
  return loadConfig({
    LIQUIVEST_NETWORKS: "preprod",
    PREPROD_SCRIPT_HASH: "a".repeat(56),
    PREPROD_SETTINGS_POLICY_ID: SETTINGS_POLICY,
    PREPROD_SETTINGS_ADDRESS: SETTINGS_ADDRESS,
    LIQUIVEST_INDEXER_ORDER: "koios",
  });
}

function blockfrostUtxo(tx: string, withNft: boolean) {
  return {
    tx_hash: tx.repeat(64).slice(0, 64),
    output_index: 0,
    address: SETTINGS_ADDRESS,
    amount: withNft
      ? [
          { unit: "lovelace", quantity: "2000000" },
          { unit: UNIT, quantity: "1" },
        ]
      : [{ unit: "lovelace", quantity: "2000000" }],
    inline_datum: settingsDatumCbor(),
    data_hash: null,
  };
}

function kupoUtxo(tx: string, withNft: boolean) {
  return {
    transaction_id: tx.repeat(64).slice(0, 64),
    output_index: 0,
    address: SETTINGS_ADDRESS,
    value: {
      coins: 2_000_000,
      assets: withNft ? { [`${SETTINGS_POLICY}.73657474696e6773`]: 1 } : {},
    },
    datum: settingsDatumCbor(),
  };
}

function koiosUtxo(tx: string, withNft: boolean) {
  return {
    tx_hash: tx.repeat(64).slice(0, 64),
    tx_index: 0,
    address: SETTINGS_ADDRESS,
    value: "2000000",
    asset_list: withNft
      ? [
          {
            policy_id: SETTINGS_POLICY,
            asset_name: "73657474696e6773",
            quantity: "1",
          },
        ]
      : [],
    inline_datum: { bytes: settingsDatumCbor() },
  };
}

describe("VF-16 Settings NFT selection", () => {
  it("Blockfrost ignores a decoy UTxO without the NFT and reads the NFT UTxO", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json([blockfrostUtxo("1", false), blockfrostUtxo("2", true)]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const chain = createChainAdapter(blockfrostConfig());
    const settings = await chain.fetchSettings("preprod");
    expect(settings.buyoutFeeBps).toBe(250);
    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toContain(`/addresses/${SETTINGS_ADDRESS}/utxos/${UNIT}`);
  });

  it("Blockfrost returns 502 when only a decoy UTxO exists", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json([blockfrostUtxo("1", false)])),
    );
    const chain = createChainAdapter(blockfrostConfig());
    await expect(chain.fetchSettings("preprod")).rejects.toMatchObject({
      status: 502,
      message: "Settings UTxO was not found",
    });
  });

  it("Blockfrost returns 502 when two UTxOs carry the Settings NFT", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json([
          blockfrostUtxo("1", true),
          blockfrostUtxo("2", true),
        ]),
      ),
    );
    const chain = createChainAdapter(blockfrostConfig());
    await expect(chain.fetchSettings("preprod")).rejects.toMatchObject({
      status: 502,
      message: "Settings NFT found in more than one UTxO",
    });
  });

  it("Kupo ignores a decoy UTxO and rejects two NFT UTxOs", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json([kupoUtxo("1", false), kupoUtxo("2", true)]),
      )
      .mockResolvedValueOnce(
        Response.json([kupoUtxo("1", true), kupoUtxo("2", true)]),
      );
    vi.stubGlobal("fetch", fetchMock);
    const settings = await createChainAdapter(kupoConfig()).fetchSettings("preprod");
    expect(settings.buyoutFeeBps).toBe(250);
    // A fresh adapter has an empty cache, so the second upstream response is used.
    await expect(
      createChainAdapter(kupoConfig()).fetchSettings("preprod"),
    ).rejects.toMatchObject({
      status: 502,
      message: "Settings NFT found in more than one UTxO",
    });
  });

  it("Kupo returns 502 when only a decoy UTxO exists", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json([kupoUtxo("1", false)])),
    );
    const chain = createChainAdapter(kupoConfig());
    await expect(chain.fetchSettings("preprod")).rejects.toMatchObject({
      status: 502,
      message: "Settings UTxO was not found",
    });
  });

  it("Koios ignores a decoy UTxO and rejects two NFT UTxOs", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json([koiosUtxo("1", false), koiosUtxo("2", true)]),
      )
      .mockResolvedValueOnce(
        Response.json([koiosUtxo("1", true), koiosUtxo("2", true)]),
      );
    vi.stubGlobal("fetch", fetchMock);
    const settings = await createChainAdapter(koiosConfig()).fetchSettings("preprod");
    expect(settings.buyoutFeeBps).toBe(250);
    // A fresh adapter has an empty cache, so the second upstream response is used.
    await expect(
      createChainAdapter(koiosConfig()).fetchSettings("preprod"),
    ).rejects.toMatchObject({
      status: 502,
      message: "Settings NFT found in more than one UTxO",
    });
  });

  it("Koios returns 502 when only a decoy UTxO exists", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json([koiosUtxo("1", false)])),
    );
    const chain = createChainAdapter(koiosConfig());
    await expect(chain.fetchSettings("preprod")).rejects.toMatchObject({
      status: 502,
      message: "Settings UTxO was not found",
    });
  });

  it("VF-24a: Koios paginates past decoy UTxOs to find the real Settings NFT", async () => {
    const page1 = Array.from({ length: 50 }, (_, i) =>
      koiosUtxo(i.toString(16).padStart(64, "0"), false),
    );
    const page2 = [
      ...Array.from({ length: 10 }, (_, i) =>
        koiosUtxo((i + 50).toString(16).padStart(64, "0"), false),
      ),
      koiosUtxo("f".repeat(64), true),
    ];
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json(page1))
      .mockResolvedValueOnce(Response.json(page2));
    vi.stubGlobal("fetch", fetchMock);
    const settings = await createChainAdapter(koiosConfig()).fetchSettings("preprod");
    expect(settings.buyoutFeeBps).toBe(250);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("offset=0");
    expect(String(fetchMock.mock.calls[1]![0])).toContain("offset=50");
  });

  it("VF-24a: Koios returns 502 when settings pages exceed the limit", async () => {
    const fullPage = Array.from({ length: 50 }, (_, i) =>
      koiosUtxo(i.toString(16).padStart(64, "0"), false),
    );
    const fetchMock = vi.fn(async () => Response.json(fullPage));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      createChainAdapter(koiosConfig()).fetchSettings("preprod"),
    ).rejects.toMatchObject({
      status: 502,
      message: "Koios settings exceeded the page limit",
    });
    expect(fetchMock).toHaveBeenCalledTimes(10);
  });
});
