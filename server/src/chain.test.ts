import { afterEach, describe, expect, it, vi } from "vitest";
import { mConStr0, mConStr1, serializeData } from "@meshsdk/core";
import {
  buildAddressFromCredentials,
  protocolSettingsData,
} from "liquivest-off-chain";

import { ChainUnavailableError, createChainAdapter } from "./chain.js";
import { loadConfig } from "./config.js";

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
});
