import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserWallet } from "@meshsdk/core";

import {
  callDemoFund,
  callDemoSettle,
  callDemoStream,
  fetchBackendConfig,
  isDemoSandboxEnabled,
} from "./demo.ts";

describe("demo client", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("never enables demo sandbox on mainnet regardless of server flags", () => {
    expect(
      isDemoSandboxEnabled("mainnet", {
        networks: {
          mainnet: { demoEnabled: true },
          preprod: { demoEnabled: true },
        },
      }),
    ).toBe(false);

    expect(
      isDemoSandboxEnabled("preprod", {
        networks: { preprod: { demoEnabled: true } },
      }),
    ).toBe(true);

    expect(
      isDemoSandboxEnabled("preprod", {
        networks: { preprod: { demoEnabled: false } },
      }),
    ).toBe(false);

    expect(isDemoSandboxEnabled("preprod", null)).toBe(false);
  });

  it("fetchBackendConfig fails closed on errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ networks: { preprod: { demoEnabled: true } } }),
      })),
    );
    expect(await fetchBackendConfig("http://localhost:8787")).toEqual({
      networks: { preprod: { demoEnabled: true } },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 500,
        json: async () => ({}),
      })),
    );
    expect(await fetchBackendConfig("http://localhost:8787")).toEqual({
      networks: {},
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    expect(await fetchBackendConfig("http://localhost:8787")).toEqual({
      networks: {},
    });
  });

  it("rejects mainnet calls before signing or calling fetch", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const signData = vi.fn();
    const wallet = { signData } as unknown as BrowserWallet;

    await expect(
      callDemoFund({
        apiBase: "http://localhost:8787",
        network: "mainnet",
        wallet,
        address: "addr1mainnet",
      }),
    ).rejects.toThrow(/Preprod/i);

    await expect(
      callDemoStream({
        apiBase: "http://localhost:8787",
        network: "preprod",
        wallet,
        address: "addr1wrongnetwork",
      }),
    ).rejects.toThrow(/addr_test1/i);

    expect(signData).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("signs preprod demo requests with CIP-8 headers", async () => {
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          txHash: "a".repeat(64),
          txCbor: "84a0",
          settleAmount: "5000000",
        }),
    }));
    vi.stubGlobal("fetch", fetchSpy);

    const signData = vi.fn(async () => ({
      signature: "deadbeef",
      key: "cafebabe",
    }));
    const wallet = { signData } as unknown as BrowserWallet;

    const result = await callDemoSettle({
      apiBase: "http://localhost:8787",
      network: "preprod",
      wallet,
      address: "addr_test1abc",
      streamRef: { txHash: "b".repeat(64), outputIndex: 0 },
      settleAmount: "5000000",
    });

    expect(result.settleAmount).toBe("5000000");
    expect(signData).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://localhost:8787/api/demo/settle");
    const headers = init.headers as Record<string, string>;
    expect(headers["x-liquivest-signature"]).toBe("deadbeef");
    expect(headers["x-liquivest-key"]).toBe("cafebabe");
    expect(headers["x-liquivest-message-hex"]).toMatch(/^[0-9a-f]+$/);
  });
});
