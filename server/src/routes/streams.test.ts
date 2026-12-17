import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../config.js";
import { openDatabase } from "../db.js";
import { createApp } from "../index.js";

const SETTINGS_ADDRESS = `addr_test1${"q".repeat(50)}`;
const SCRIPT_HASH = "c".repeat(56);
const TX_HASH = "1".repeat(64);

function makeConfig(indexerOrder: string, extra: Record<string, string> = {}) {
  return loadConfig({
    LIQUIVEST_NETWORKS: "preprod",
    PREPROD_SCRIPT_HASH: SCRIPT_HASH,
    PREPROD_SETTINGS_POLICY_ID: "b".repeat(56),
    PREPROD_SETTINGS_ADDRESS: SETTINGS_ADDRESS,
    LIQUIVEST_INDEXER_ORDER: indexerOrder,
    ...extra,
  });
}

function makeApp(config: ReturnType<typeof loadConfig>) {
  const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
  // No injected chain: exercise the real chain adapter against the fetch mock.
  return { app: createApp({ config, db }), db };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GET /api/streams/:network", () => {
  it("uses Kupo first and maps matches with resolved datums", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json([
        {
          transaction_id: TX_HASH,
          output_index: 2,
          address: "addr_test1stream",
          value: { coins: 5_000_000, assets: { "aa.bb": 7 } },
          datum: "d87980",
        },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const config = makeConfig("kupo,blockfrost,koios", {
      PREPROD_KUPO_URL: "https://kupo.example",
      PREPROD_BLOCKFROST_PROJECT_ID: "proj",
      PREPROD_BLOCKFROST_URL: "https://bf.example/api/v0",
    });
    const { app, db } = makeApp(config);
    try {
      const res = await app.request("/api/streams/preprod");
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        count: number;
        streams: Array<{
          input: { txHash: string; outputIndex: number };
          output: {
            amount: Array<{ unit: string; quantity: string }>;
            plutusData?: string;
          };
        }>;
      };
      expect(body.count).toBe(1);
      expect(body.streams[0]!.input).toEqual({
        txHash: TX_HASH,
        outputIndex: 2,
      });
      expect(body.streams[0]!.output.amount).toEqual([
        { unit: "lovelace", quantity: "5000000" },
        { unit: "aabb", quantity: "7" },
      ]);
      expect(body.streams[0]!.output.plutusData).toBe("d87980");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]![0])).toContain(
        `/matches/${SCRIPT_HASH}/*?unspent&resolve_hashes`,
      );
    } finally {
      db.close();
    }
  });

  it("falls back to Blockfrost and walks all pages", async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("kupo.example")) {
        return new Response("down", { status: 500 });
      }
      if (url.includes("page=1")) {
        return Response.json(
          Array.from({ length: 100 }, (_, i) => ({
            tx_hash: TX_HASH,
            output_index: i,
            address: "addr_test1stream",
            amount: [{ unit: "lovelace", quantity: "2000000" }],
            inline_datum: null,
            data_hash: null,
          })),
        );
      }
      if (url.includes("page=2")) {
        return Response.json([
          {
            tx_hash: TX_HASH,
            output_index: 100,
            address: "addr_test1stream",
            amount: [{ unit: "lovelace", quantity: "2000000" }],
            inline_datum: null,
            data_hash: null,
          },
        ]);
      }
      return new Response("unexpected", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const config = makeConfig("kupo,blockfrost,koios", {
      PREPROD_KUPO_URL: "https://kupo.example",
      PREPROD_BLOCKFROST_PROJECT_ID: "proj",
      PREPROD_BLOCKFROST_URL: "https://bf.example/api/v0",
    });
    const { app, db } = makeApp(config);
    try {
      const res = await app.request("/api/streams/preprod");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { count: number };
      expect(body.count).toBe(101);
      const urls = fetchMock.mock.calls.map((c) => String(c[0]));
      expect(urls.some((u) => u.includes("page=1"))).toBe(true);
      expect(urls.some((u) => u.includes("page=2"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("returns 502/503 instead of partial results when a later page fails", async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("kupo.example")) {
        return new Response("down", { status: 500 });
      }
      if (url.includes("page=1")) {
        return Response.json(
          Array.from({ length: 100 }, (_, i) => ({
            tx_hash: TX_HASH,
            output_index: i,
            address: "addr_test1stream",
            amount: [{ unit: "lovelace", quantity: "2000000" }],
            inline_datum: null,
            data_hash: null,
          })),
        );
      }
      return new Response("down", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const config = makeConfig("kupo,blockfrost,koios", {
      PREPROD_KUPO_URL: "https://kupo.example",
      PREPROD_BLOCKFROST_PROJECT_ID: "proj",
      PREPROD_BLOCKFROST_URL: "https://bf.example/api/v0",
    });
    const { app, db } = makeApp(config);
    try {
      const res = await app.request("/api/streams/preprod");
      expect([502, 503]).toContain(res.status);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.streams).toBeUndefined();
      expect(typeof body.error).toBe("string");
    } finally {
      db.close();
    }
  });

  it("supports Koios without a key", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json([
        {
          tx_hash: TX_HASH,
          tx_index: 0,
          address: "addr_test1stream",
          value: "3000000",
          asset_list: [
            { policy_id: "aa", asset_name: "bb", quantity: "9" },
          ],
          inline_datum: { bytes: "d87980", value: {} },
        },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const config = makeConfig("koios");
    const { app, db } = makeApp(config);
    try {
      const res = await app.request("/api/streams/preprod");
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        streams: Array<{
          output: {
            amount: Array<{ unit: string; quantity: string }>;
            plutusData?: string;
          };
        }>;
      };
      expect(body.streams[0]!.output.amount).toEqual([
        { unit: "lovelace", quantity: "3000000" },
        { unit: "aabb", quantity: "9" },
      ]);
      expect(body.streams[0]!.output.plutusData).toBe("d87980");
      const [url, init] = fetchMock.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(url).toContain("/credential_utxos");
      expect((init.headers as Record<string, string>).authorization).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("coalesces two simultaneous requests into one upstream call", async () => {
    const fetchMock = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return Response.json([
        {
          tx_hash: TX_HASH,
          tx_index: 0,
          address: "addr_test1stream",
          value: "3000000",
          inline_datum: { bytes: "d87980" },
        },
      ]);
    });
    vi.stubGlobal("fetch", fetchMock);
    const config = makeConfig("koios");
    const { app, db } = makeApp(config);
    try {
      const [first, second] = await Promise.all([
        app.request("/api/streams/preprod"),
        app.request("/api/streams/preprod"),
      ]);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  it("does not cache upstream errors", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("down", { status: 500 }))
      .mockResolvedValueOnce(
        Response.json([
          {
            tx_hash: TX_HASH,
            tx_index: 0,
            address: "addr_test1stream",
            value: "3000000",
            inline_datum: { bytes: "d87980" },
          },
        ]),
      );
    vi.stubGlobal("fetch", fetchMock);
    const config = makeConfig("koios");
    const { app, db } = makeApp(config);
    try {
      const failed = await app.request("/api/streams/preprod");
      expect([502, 503]).toContain(failed.status);
      const ok = await app.request("/api/streams/preprod");
      expect(ok.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      db.close();
    }
  });

  it("returns 404 for an unknown network", async () => {
    const config = makeConfig("koios");
    const { app, db } = makeApp(config);
    try {
      const res = await app.request("/api/streams/mainnet");
      expect(res.status).toBe(404);
    } finally {
      db.close();
    }
  });
});
