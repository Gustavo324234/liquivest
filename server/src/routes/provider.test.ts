import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../config.js";
import { openDatabase } from "../db.js";
import { createApp } from "../index.js";
import { makeFakeChain, makeIdentity } from "../test-support/cip8.js";

const SETTINGS_ADDRESS = `addr_test1${"q".repeat(50)}`;
const SCRIPT_HASH = "a".repeat(56);

function proxyConfig() {
  return loadConfig({
    LIQUIVEST_NETWORKS: "preprod",
    PREPROD_SCRIPT_HASH: SCRIPT_HASH,
    PREPROD_SETTINGS_POLICY_ID: "b".repeat(56),
    PREPROD_SETTINGS_ADDRESS: SETTINGS_ADDRESS,
    PREPROD_BLOCKFROST_PROJECT_ID: "proj_test",
    PREPROD_BLOCKFROST_URL: "https://blockfrost.example/api/v0",
    LIQUIVEST_INDEXER_ORDER: "blockfrost",
  });
}

function makeApp() {
  const config = proxyConfig();
  const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
  const identity = makeIdentity(0);
  const chain = makeFakeChain({
    settings: {
      feeCollectorAddress: identity.address,
      buyoutFeeBps: 250,
      paused: false,
    },
  });
  return { app: createApp({ config, db, chain }), db };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("provider proxy", () => {
  it("forwards an allow-listed route and injects the server API key", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify([{ unit: "lovelace" }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { app, db } = makeApp();
    try {
      const res = await app.request(
        "/api/provider/preprod/addresses/addr_test1abc/utxos?page=1&count=10",
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([{ unit: "lovelace" }]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [target, init] = fetchMock.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(target).toBe(
        "https://blockfrost.example/api/v0/addresses/addr_test1abc/utxos?page=1&count=10",
      );
      const headers = init.headers as Record<string, string>;
      expect(headers.project_id).toBe("proj_test");
      expect(headers["dmtr-api-key"]).toBe("proj_test");
    } finally {
      db.close();
    }
  });

  it("rejects routes outside the allow-list with 404 and does not call upstream", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { app, db } = makeApp();
    try {
      for (const path of [
        "/api/provider/preprod/addresses/addr_test1abc/delegation",
        "/api/provider/preprod/txs/abc/utxos",
        "/api/provider/preprod/../key",
      ]) {
        const res = await app.request(path);
        expect(res.status).toBe(404);
      }
      // Allowed path but wrong method.
      const wrongMethod = await app.request(
        "/api/provider/preprod/addresses/addr_test1abc/utxos",
        { method: "DELETE" },
      );
      expect(wrongMethod.status).toBe(404);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("returns 404 for an unknown network", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { app, db } = makeApp();
    try {
      const res = await app.request(
        "/api/provider/mainnet/addresses/addr1abc/utxos",
      );
      expect(res.status).toBe(404);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("returns 413 when the request body exceeds 512 KB", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { app, db } = makeApp();
    try {
      const res = await app.request("/api/provider/preprod/tx/submit", {
        method: "POST",
        headers: { "content-type": "application/cbor" },
        body: "a".repeat(512 * 1024 + 1),
      });
      expect(res.status).toBe(413);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("returns 502 when the upstream fails and 503 when it times out", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("upstream down", { status: 500 }))
      .mockRejectedValueOnce(
        Object.assign(new Error("timed out"), { name: "TimeoutError" }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const { app, db } = makeApp();
    try {
      const first = await app.request(
        "/api/provider/preprod/addresses/addr_test1abc/utxos",
      );
      expect(first.status).toBe(502);
      const second = await app.request(
        "/api/provider/preprod/addresses/addr_test1abc/utxos",
      );
      expect(second.status).toBe(503);
    } finally {
      db.close();
    }
  });
});
