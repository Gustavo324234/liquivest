import { describe, expect, it } from "vitest";
import type { IFetcher, UTxO } from "@meshsdk/core";

import {
  PROVIDER_TIMEOUT_MS,
  ProviderError,
  strictUtxoReads,
} from "./strict-provider.js";

type MockAxios = {
  defaults: { timeout?: number };
  interceptors: {
    response: {
      handlers: Array<{
        onFulfilled: (res: unknown) => unknown;
        onRejected: (err: unknown) => unknown;
      }>;
      use: (
        onFulfilled: (res: unknown) => unknown,
        onRejected: (err: unknown) => unknown,
      ) => number;
    };
  };
  simulateError: (err: unknown) => Promise<never>;
};

function makeMockAxios(): MockAxios {
  const handlers: MockAxios["interceptors"]["response"]["handlers"] = [];
  return {
    defaults: {},
    interceptors: {
      response: {
        handlers,
        use(onFulfilled, onRejected) {
          handlers.push({ onFulfilled, onRejected });
          return handlers.length - 1;
        },
      },
    },
    async simulateError(err: unknown) {
      let current = err;
      for (const h of handlers) {
        try {
          await h.onRejected(current);
        } catch (next) {
          current = next;
        }
      }
      throw current;
    },
  };
}

function makeFakeProvider(
  impl: Partial<IFetcher> & { _axiosInstance?: MockAxios },
): IFetcher {
  return {
    fetchAccountInfo: async () => ({}) as never,
    fetchAddressUTxOs: async () => [],
    fetchAssetAddresses: async () => [],
    fetchAssetMetadata: async () => ({}) as never,
    fetchBlockInfo: async () => ({}) as never,
    fetchCollectionAssets: async () => ({ assets: [], next: null }),
    fetchProtocolParameters: async () => ({}) as never,
    fetchTxInfo: async () => ({}) as never,
    fetchUTxOs: async () => [],
    get: async () => ({}),
    ...impl,
  } as unknown as IFetcher;
}

describe("strictUtxoReads (LV-10)", () => {
  it("exports PROVIDER_TIMEOUT_MS = 30_000", () => {
    expect(PROVIDER_TIMEOUT_MS).toBe(30_000);
  });

  it("returns UTxOs normally on success", async () => {
    const sample: UTxO = {
      input: { txHash: "aa".repeat(32), outputIndex: 0 },
      output: {
        address: "addr_test1...",
        amount: [{ unit: "lovelace", quantity: "5000000" }],
      },
    };
    const provider = strictUtxoReads(
      makeFakeProvider({
        fetchAddressUTxOs: async () => [sample],
      }),
    );

    const utxos = await provider.fetchAddressUTxOs("addr_test1...");
    expect(utxos).toEqual([sample]);
  });

  it("throws ProviderError instead of returning [] when axios receives HTTP 500", async () => {
    const axios = makeMockAxios();
    // Simulate Mesh's BlockfrostProvider swallowing an axios 500 and returning [].
    const raw = makeFakeProvider({
      _axiosInstance: axios,
      fetchAddressUTxOs: async () => {
        try {
          await axios.simulateError({
            message: "Request failed with status code 500",
            response: { status: 500 },
          });
        } catch {
          return [];
        }
        return [];
      },
    });

    const provider = strictUtxoReads(raw);
    await expect(provider.fetchAddressUTxOs("addr_test1...")).rejects.toThrow(
      ProviderError,
    );
    await expect(provider.fetchAddressUTxOs("addr_test1...")).rejects.toMatchObject({
      status: 500,
    });
  });

  it("throws ProviderError on HTTP 401 / 403 / 429", async () => {
    for (const status of [401, 403, 429]) {
      const axios = makeMockAxios();
      const raw = makeFakeProvider({
        _axiosInstance: axios,
        fetchAddressUTxOs: async () => {
          try {
            await axios.simulateError({
              message: `HTTP ${status}`,
              response: { status },
            });
          } catch {
            return [];
          }
          return [];
        },
      });
      const provider = strictUtxoReads(raw);
      await expect(provider.fetchAddressUTxOs("addr_test1...")).rejects.toMatchObject({
        name: "ProviderError",
        status,
      });
    }
  });

  it("still allows legitimate HTTP 404 on fetchAddressUTxOs to return []", async () => {
    const axios = makeMockAxios();
    const raw = makeFakeProvider({
      _axiosInstance: axios,
      fetchAddressUTxOs: async () => {
        try {
          await axios.simulateError({
            message: "Not Found",
            response: { status: 404 },
          });
        } catch {
          return [];
        }
        return [];
      },
    });
    const provider = strictUtxoReads(raw);
    await expect(provider.fetchAddressUTxOs("addr_test1...")).resolves.toEqual([]);
  });

  it("throws ProviderError on hung requests exceeding timeoutMs", async () => {
    const raw = makeFakeProvider({
      fetchAddressUTxOs: () => new Promise<UTxO[]>(() => {}),
    });
    const provider = strictUtxoReads(raw, { timeoutMs: 40 });
    await expect(provider.fetchAddressUTxOs("addr_test1...")).rejects.toMatchObject({
      name: "ProviderError",
      code: "ETIMEDOUT",
    });
  });

  it("wraps rejected provider calls into ProviderError", async () => {
    const raw = makeFakeProvider({
      fetchUTxOs: async () => {
        throw new Error("ECONNRESET");
      },
    });
    const provider = strictUtxoReads(raw);
    await expect(provider.fetchUTxOs("bb".repeat(32))).rejects.toThrow(
      /Provider\.fetchUTxOs failed.*ECONNRESET/,
    );
  });


  it("isolates errors across concurrent calls (no cross-call leakage)", async () => {
    const axios = makeMockAxios();
    let calls = 0;
    const raw = makeFakeProvider({
      _axiosInstance: axios,
      fetchAddressUTxOs: async (addr: string) => {
        calls += 1;
        const n = calls;
        // Small stagger so both calls overlap in flight.
        await new Promise((r) => setTimeout(r, n === 1 ? 30 : 5));
        if (addr === "fail") {
          try {
            await axios.simulateError({
              message: "HTTP 500",
              response: { status: 500 },
            });
          } catch {
            return [];
          }
        }
        return [
          {
            input: { txHash: "bb".repeat(32), outputIndex: 0 },
            output: { address: addr, amount: [{ unit: "lovelace", quantity: "1" }] },
          } as UTxO,
        ];
      },
    });

    const provider = strictUtxoReads(raw);
    const [a, b] = await Promise.allSettled([
      provider.fetchAddressUTxOs("fail"),
      provider.fetchAddressUTxOs("ok"),
    ]);

    expect(a.status).toBe("rejected");
    if (a.status === "rejected") {
      expect(a.reason).toMatchObject({ name: "ProviderError", status: 500 });
    }
    expect(b.status).toBe("fulfilled");
    if (b.status === "fulfilled") {
      expect(b.value).toHaveLength(1);
      expect((b.value[0] as UTxO).output.address).toBe("ok");
    }
  });

  it("keeps 50 alternating ok/500 calls isolated and in order", async () => {
    const axios = makeMockAxios();
    const raw = makeFakeProvider({
      _axiosInstance: axios,
      fetchAddressUTxOs: async (addr: string) => {
        const shouldFail = addr.startsWith("fail-");
        await new Promise((r) => setTimeout(r, shouldFail ? 2 : 1));
        if (shouldFail) {
          try {
            await axios.simulateError({
              message: "HTTP 500",
              response: { status: 500 },
            });
          } catch {
            return [];
          }
        }
        return [
          {
            input: { txHash: "cc".repeat(32), outputIndex: 0 },
            output: { address: addr, amount: [{ unit: "lovelace", quantity: "2" }] },
          } as UTxO,
        ];
      },
    });

    const provider = strictUtxoReads(raw);
    const addrs = Array.from({ length: 50 }, (_, i) => (i % 2 === 0 ? `ok-${i}` : `fail-${i}`));
    const results = await Promise.allSettled(addrs.map((a) => provider.fetchAddressUTxOs(a)));

    let ok = 0;
    let failed = 0;
    results.forEach((r, i) => {
      if (i % 2 === 0) {
        expect(r.status).toBe("fulfilled");
        if (r.status === "fulfilled") {
          expect((r.value[0] as UTxO).output.address).toBe(`ok-${i}`);
          ok += 1;
        }
      } else {
        expect(r.status).toBe("rejected");
        if (r.status === "rejected") {
          expect(r.reason).toMatchObject({ name: "ProviderError", status: 500 });
          failed += 1;
        }
      }
    });
    expect(ok).toBe(25);
    expect(failed).toBe(25);
  });

  it("a timed-out call does not block subsequent calls", async () => {
    let calls = 0;
    const raw = makeFakeProvider({
      fetchAddressUTxOs: async (addr: string) => {
        calls += 1;
        if (calls === 1) {
          return new Promise<UTxO[]>(() => {});
        }
        return [
          {
            input: { txHash: "dd".repeat(32), outputIndex: 0 },
            output: { address: addr, amount: [{ unit: "lovelace", quantity: "3" }] },
          } as UTxO,
        ];
      },
    });
    const provider = strictUtxoReads(raw, { timeoutMs: 30 });

    const first = provider.fetchAddressUTxOs("hang");
    const second = provider.fetchAddressUTxOs("next");

    await expect(first).rejects.toMatchObject({ name: "ProviderError", code: "ETIMEDOUT" });
    await expect(second).resolves.toHaveLength(1);
  });
});
