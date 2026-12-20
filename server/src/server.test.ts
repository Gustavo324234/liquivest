/**
 * LV-16 cross-cutting server tests: real CIP-8 replay protection, foreign
 * wallet rejection, malicious CBOR rejection (VF-11 / VF-12), proxy whitelist,
 * and the Preprod-only demo sandbox with faucet daily caps.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cst, mConStr, mOutputReference, serializeData } from "@meshsdk/core";

import type { OutRef } from "./chain.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db.js";
import {
  DemoValidationError,
  validateDemoSettleTarget,
  type DemoService,
} from "./demo.js";
import { createApp } from "./index.js";
import {
  makeFakeChain,
  makeIdentity,
  makeStreamDatum,
  makeStreamUtxo,
  scriptAddress,
  signedRequestHeaders,
  type TestIdentity,
} from "./test-support/cip8.js";

const SETTINGS_ADDRESS = `addr_test1${"q".repeat(50)}`;
const SCRIPT_HASH = "c".repeat(56);
const TX_HASH = "1".repeat(64);

function preprodConfig(extra: Record<string, string> = {}) {
  return loadConfig({
    LIQUIVEST_NETWORKS: "preprod",
    PREPROD_SCRIPT_HASH: SCRIPT_HASH,
    PREPROD_SETTINGS_POLICY_ID: "b".repeat(56),
    PREPROD_SETTINGS_ADDRESS: SETTINGS_ADDRESS,
    LIQUIVEST_INDEXER_ORDER: "koios",
    ...extra,
  });
}

function post(
  app: ReturnType<typeof createApp>,
  path: string,
  headers: Record<string, string>,
  body: unknown,
) {
  return app.request(path, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

type TxOutputSpec = {
  address: string;
  coin: bigint;
  inlineDatumCbor?: string;
};

function buildRawTxCbor(spec: {
  inputs: OutRef[];
  outputs: TxOutputSpec[];
  fee: bigint;
  redeemers: Array<{ purpose: string; index: number; settleAmount: bigint; constr?: number }>;
}): string {
  const bodyCore: Record<string, unknown> = {
    inputs: spec.inputs.map((r) => ({ txId: r.txHash, index: r.outputIndex })),
    outputs: spec.outputs.map((o) => {
      const out: Record<string, unknown> = {
        address: o.address,
        value: { coins: o.coin },
      };
      if (o.inlineDatumCbor) {
        out.datum = cst.PlutusData.fromCbor(
          cst.HexBlob(o.inlineDatumCbor),
        ).toCore();
      }
      return out;
    }),
    fee: spec.fee,
  };

  const witnessCore: Record<string, unknown> = { signatures: new Map() };
  witnessCore.redeemers = spec.redeemers.map((r) => ({
    purpose: r.purpose,
    index: BigInt(r.index),
    data: cst.PlutusData.fromCbor(
      cst.HexBlob(
        serializeData(mConStr(r.constr ?? 9, [r.settleAmount])),
      ),
    ).toCore(),
    executionUnits: { memory: 1n, steps: 1n },
  }));

  const tx = cst.Transaction.fromCore({
    body: bodyCore as never,
    witness: witnessCore as never,
    isValid: true,
  } as never);
  return tx.toCbor();
}

function settlementSetup() {
  const config = preprodConfig();
  const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
  const locker = makeIdentity(0);
  const beneficiary = makeIdentity(0);
  const outsider = makeIdentity(0);
  const collector = makeIdentity(0);
  const datum = makeStreamDatum({
    locker,
    beneficiary,
    total: 100_000_000n,
  });
  const stream = makeStreamUtxo({
    txHash: TX_HASH,
    scriptHash: SCRIPT_HASH,
    datum,
    totalLovelace: 100_000_000n,
  });
  const chain = makeFakeChain({
    streams: [stream],
    settings: {
      feeCollectorAddress: collector.address,
      buyoutFeeBps: 250,
      paused: false,
    },
  });
  const app = createApp({ config, db, chain });
  return { app, db, chain, locker, beneficiary, outsider, collector };
}

type SettlementCtx = ReturnType<typeof settlementSetup>;

function honestSettlementCbor(
  ctx: SettlementCtx,
  overrides: {
    redeemerAmount?: bigint;
    redeemerConstr?: number;
    lockerOutputAddress?: string;
  } = {},
): string {
  const ownRef = serializeData(mOutputReference(TX_HASH, 0));
  return buildRawTxCbor({
    inputs: [{ txHash: TX_HASH, outputIndex: 0 }],
    outputs: [
      {
        address: ctx.beneficiary.address,
        coin: 78_000_000n,
        inlineDatumCbor: ownRef,
      },
      {
        address: ctx.collector.address,
        coin: 2_000_000n,
        inlineDatumCbor: ownRef,
      },
      {
        address: overrides.lockerOutputAddress ?? ctx.locker.address,
        coin: 20_000_000n,
        inlineDatumCbor: ownRef,
      },
    ],
    fee: 500_000n,
    redeemers: [
      {
        purpose: "spend",
        index: 0,
        settleAmount: overrides.redeemerAmount ?? 80_000_000n,
        constr: overrides.redeemerConstr,
      },
    ],
  });
}

async function openSettlementRequest(
  ctx: SettlementCtx,
  signer: TestIdentity = ctx.locker,
): Promise<string> {
  const body = {
    streamRef: { txHash: TX_HASH, outputIndex: 0 },
    settleAmount: "80000000",
    lockerAddress: ctx.locker.address,
  };
  const { headers } = await signedRequestHeaders({
    identity: signer,
    action: "settlement:request",
    network: "preprod",
    body,
  });
  const res = await post(ctx.app, "/api/settlements/preprod", headers, body);
  expect(res.status).toBe(201);
  const json = (await res.json()) as { settlement: { id: string } };
  return json.settlement.id;
}

async function offerSettlement(
  ctx: SettlementCtx,
  id: string,
  txCbor: string,
  lockerAddress: string = ctx.locker.address,
) {
  const body = { settlementId: id, txCbor, lockerAddress };
  const { headers } = await signedRequestHeaders({
    identity: ctx.beneficiary,
    action: "settlement:offer",
    network: "preprod",
    body,
  });
  const res = await post(
    ctx.app,
    `/api/settlements/preprod/${id}/offer`,
    headers,
    body,
  );
  return res;
}

describe("settlement server security (LV-16)", () => {
  it("rejects a replayed signed request and a signature from a foreign wallet", async () => {
    const ctx = settlementSetup();
    try {
      const body = {
        streamRef: { txHash: TX_HASH, outputIndex: 0 },
        settleAmount: "80000000",
        lockerAddress: ctx.locker.address,
      };
      const { headers } = await signedRequestHeaders({
        identity: ctx.locker,
        action: "settlement:request",
        network: "preprod",
        body,
        nonce: "b".repeat(32),
      });
      const first = await post(ctx.app, "/api/settlements/preprod", headers, body);
      expect(first.status).toBe(201);
      const replay = await post(ctx.app, "/api/settlements/preprod", headers, body);
      expect(replay.status).toBe(401);

      const outsider = await signedRequestHeaders({
        identity: ctx.outsider,
        action: "settlement:request",
        network: "preprod",
        body,
      });
      const foreign = await post(
        ctx.app,
        "/api/settlements/preprod",
        outsider.headers,
        body,
      );
      expect(foreign.status).toBe(403);
    } finally {
      ctx.db.close();
    }
  });

  it("accepts an honest MutualEarlySettle CBOR via the real verifySettlementTx", async () => {
    const ctx = settlementSetup();
    try {
      const id = await openSettlementRequest(ctx);
      const res = await offerSettlement(ctx, id, honestSettlementCbor(ctx));
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        settlement: { status: string };
        verification: { sellerNet: string; fee: string };
      };
      expect(json.settlement.status).toBe("offered");
      expect(json.verification.sellerNet).toBe("78000000");
      expect(json.verification.fee).toBe("2000000");
    } finally {
      ctx.db.close();
    }
  });

  it("rejects a foreign lockerAddress (VF-11) with 400", async () => {
    const ctx = settlementSetup();
    try {
      const id = await openSettlementRequest(ctx);
      const res = await offerSettlement(
        ctx,
        id,
        honestSettlementCbor(ctx),
        ctx.outsider.address,
      );
      expect(res.status).toBe(400);
      const json = (await res.json()) as { error: string };
      expect(json.error).toMatch(/lockerAddress/i);
      expect(ctx.db.getSettlement(id)?.status).toBe("requested");
    } finally {
      ctx.db.close();
    }
  });

  it("rejects a CBOR whose redeemer does not match the agreed settleAmount (VF-12)", async () => {
    const ctx = settlementSetup();
    try {
      const id = await openSettlementRequest(ctx);
      const wrongAmount = await offerSettlement(
        ctx,
        id,
        honestSettlementCbor(ctx, { redeemerAmount: 79_000_000n }),
      );
      expect(wrongAmount.status).toBe(400);

      const wrongRedeemer = await offerSettlement(
        ctx,
        id,
        honestSettlementCbor(ctx, { redeemerConstr: 8 }),
      );
      expect(wrongRedeemer.status).toBe(400);
      const json = (await wrongRedeemer.json()) as { error: string };
      expect(json.error).toMatch(/redeemer/i);
      expect(ctx.db.getSettlement(id)?.status).toBe("requested");
    } finally {
      ctx.db.close();
    }
  });
});

describe("provider proxy whitelist (LV-16)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("allows a known route and rejects a route outside the whitelist", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json([{ unit: "lovelace", quantity: "1" }]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const config = preprodConfig({
      PREPROD_SCRIPT_HASH: "a".repeat(56),
      PREPROD_SETTINGS_POLICY_ID: "b".repeat(56),
      PREPROD_SETTINGS_ADDRESS: `addr_test1${"q".repeat(50)}`,
      PREPROD_BLOCKFROST_PROJECT_ID: "proj_test",
      PREPROD_BLOCKFROST_URL: "https://blockfrost.example/api/v0",
      LIQUIVEST_INDEXER_ORDER: "blockfrost",
    });
    const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    try {
      const app = createApp({ config, db });
      const allowed = await app.request(
        "/api/provider/preprod/addresses/addr_test1abc/utxos",
      );
      expect(allowed.status).toBe(200);
      const rejected = await app.request(
        "/api/provider/preprod/addresses/addr_test1abc/delegation",
      );
      expect(rejected.status).toBe(404);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });
});

describe("demo sandbox (LV-16)", () => {
  const MNEMONIC = Array(12).fill("word").join(" ");

  function demoServiceStub(): DemoService & {
    fund: ReturnType<typeof vi.fn>;
    stream: ReturnType<typeof vi.fn>;
    settle: ReturnType<typeof vi.fn>;
  } {
    return {
      fund: vi.fn(async () => ({
        txHash: "f".repeat(64),
        fundedLovelace: 20_000_000,
        collateralLovelace: 5_000_000,
      })),
      stream: vi.fn(async () => ({
        txHash: "e".repeat(64),
        streamRef: { txHash: "e".repeat(64), outputIndex: 1 },
      })),
      settle: vi.fn(async () => ({
        txHash: "d".repeat(64),
        txCbor: "abcd",
        settleAmount: "6000000",
      })),
    } as never;
  }

  it("returns 404 on mainnet even with a mnemonic and reports demoEnabled false", async () => {
    const config = loadConfig({
      LIQUIVEST_NETWORKS: "mainnet",
      MAINNET_SCRIPT_HASH: "c".repeat(56),
      MAINNET_SETTINGS_POLICY_ID: "d".repeat(56),
      MAINNET_SETTINGS_ADDRESS: `addr1${"q".repeat(50)}`,
      MAINNET_KUPO_URL: "https://kupo.example",
      LIQUIVEST_INDEXER_ORDER: "kupo",
      LIQUIVEST_DEMO_MNEMONIC: MNEMONIC,
    });
    expect(config.networks.mainnet!.demo).toBeUndefined();
    const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    try {
      const app = createApp({ config, db, demoService: demoServiceStub() });
      const configRes = await app.request("/api/config");
      expect(await configRes.json()).toEqual({
        networks: { mainnet: { demoEnabled: false } },
      });
      const res = await app.request("/api/demo/fund", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address: `addr1${"q".repeat(50)}` }),
      });
      expect(res.status).toBe(404);
    } finally {
      db.close();
    }
  });

  it("returns 404 on preprod when no demo mnemonic is configured", async () => {
    const config = preprodConfig();
    const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    try {
      const app = createApp({ config, db, demoService: demoServiceStub() });
      const res = await app.request("/api/demo/fund", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(404);
      const configRes = await app.request("/api/config");
      expect(await configRes.json()).toEqual({
        networks: { preprod: { demoEnabled: false } },
      });
    } finally {
      db.close();
    }
  });

  it("enforces the daily faucet cap and serves stream/settle in preprod", async () => {
    const config = preprodConfig({
      LIQUIVEST_DEMO_MNEMONIC: MNEMONIC,
      LIQUIVEST_DEMO_DAILY_CAP_LOVELACE: "70000000",
    });
    const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    const service = demoServiceStub();
    const identity = makeIdentity(0);
    const outsider = makeIdentity(0);
    try {
      const app = createApp({ config, db, demoService: service });
      const configRes = await app.request("/api/config");
      expect(await configRes.json()).toEqual({
        networks: { preprod: { demoEnabled: true } },
      });

      const fundOnce = async () => {
        const body = { address: identity.address };
        const { headers } = await signedRequestHeaders({
          identity,
          action: "demo:fund",
          network: "preprod",
          body,
        });
        return post(app, "/api/demo/fund", headers, body);
      };

      const first = await fundOnce();
      expect(first.status).toBe(200);
      const second = await fundOnce();
      expect(second.status).toBe(200);
      const third = await fundOnce();
      expect(third.status).toBe(429);
      expect(service.fund).toHaveBeenCalledTimes(2);

      const streamBody = { address: identity.address };
      const streamHeaders = await signedRequestHeaders({
        identity,
        action: "demo:stream",
        network: "preprod",
        body: streamBody,
      });
      const streamRes = await post(
        app,
        "/api/demo/stream",
        streamHeaders.headers,
        streamBody,
      );
      expect(streamRes.status).toBe(200);
      expect(await streamRes.json()).toEqual({
        txHash: "e".repeat(64),
        streamRef: { txHash: "e".repeat(64), outputIndex: 1 },
      });

      const settleBody = {
        address: identity.address,
        streamRef: { txHash: "e".repeat(64), outputIndex: 1 },
        settleAmount: "6000000",
      };
      const settleHeaders = await signedRequestHeaders({
        identity,
        action: "demo:settle",
        network: "preprod",
        body: settleBody,
      });
      const settleRes = await post(
        app,
        "/api/demo/settle",
        settleHeaders.headers,
        settleBody,
      );
      expect(settleRes.status).toBe(200);
      expect(service.settle).toHaveBeenCalledWith({
        network: "preprod",
        streamRef: { txHash: "e".repeat(64), outputIndex: 1 },
        beneficiaryAddress: identity.address,
        settleAmount: 6_000_000n,
      });

      // Another wallet's address cannot be funded by this signer.
      const foreignBody = { address: outsider.address };
      const foreignHeaders = await signedRequestHeaders({
        identity,
        action: "demo:fund",
        network: "preprod",
        body: foreignBody,
      });
      const foreign = await post(
        app,
        "/api/demo/fund",
        foreignHeaders.headers,
        foreignBody,
      );
      expect(foreign.status).toBe(400);

      const unknown = await app.request("/api/demo/unknown", { method: "POST" });
      expect(unknown.status).toBe(404);
    } finally {
      db.close();
    }
  });
  it("enforces the global daily demo cap across distinct wallets (VF-19)", async () => {
    const config = preprodConfig({
      LIQUIVEST_DEMO_MNEMONIC: MNEMONIC,
      LIQUIVEST_DEMO_DAILY_CAP_LOVELACE: "50000000",
      LIQUIVEST_DEMO_GLOBAL_CAP_LOVELACE: "30000000",
    });
    const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    const service = demoServiceStub();
    const first = makeIdentity(0);
    const second = makeIdentity(0);
    try {
      const app = createApp({ config, db, demoService: service });
      const fund = async (identity: TestIdentity) => {
        const body = { address: identity.address };
        const { headers } = await signedRequestHeaders({
          identity,
          action: "demo:fund",
          network: "preprod",
          body,
        });
        return post(app, "/api/demo/fund", headers, body);
      };
      expect((await fund(first)).status).toBe(200);
      expect((await fund(second)).status).toBe(429);
      expect(service.fund).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  it("counts demo stream against the daily cap (VF-19)", async () => {
    const config = preprodConfig({
      LIQUIVEST_DEMO_MNEMONIC: MNEMONIC,
      LIQUIVEST_DEMO_DAILY_CAP_LOVELACE: "30000000",
      LIQUIVEST_DEMO_GLOBAL_CAP_LOVELACE: "500000000",
    });
    const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    const service = demoServiceStub();
    const identity = makeIdentity(0);
    try {
      const app = createApp({ config, db, demoService: service });
      const fundBody = { address: identity.address };
      const fundHeaders = await signedRequestHeaders({
        identity,
        action: "demo:fund",
        network: "preprod",
        body: fundBody,
      });
      expect((await post(app, "/api/demo/fund", fundHeaders.headers, fundBody)).status).toBe(200);

      const streamBody = { address: identity.address };
      const streamHeaders = await signedRequestHeaders({
        identity,
        action: "demo:stream",
        network: "preprod",
        body: streamBody,
      });
      const streamRes = await post(
        app,
        "/api/demo/stream",
        streamHeaders.headers,
        streamBody,
      );
      expect(streamRes.status).toBe(429);
      expect(service.stream).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("rejects a demo settle on a foreign stream (VF-19)", async () => {
    const demo = makeIdentity(0);
    const beneficiary = makeIdentity(0);
    const stranger = makeIdentity(0);
    const datum = makeStreamDatum({ locker: demo, beneficiary });
    const script = scriptAddress(SCRIPT_HASH);

    expect(() =>
      validateDemoSettleTarget({
        datum,
        streamAddress: script,
        demoAddress: demo.address,
        beneficiaryAddress: beneficiary.address,
        scriptHash: SCRIPT_HASH,
      }),
    ).not.toThrow();
    expect(() =>
      validateDemoSettleTarget({
        datum,
        streamAddress: script,
        demoAddress: demo.address,
        beneficiaryAddress: stranger.address,
        scriptHash: SCRIPT_HASH,
      }),
    ).toThrow(DemoValidationError);
    expect(() =>
      validateDemoSettleTarget({
        datum,
        streamAddress: beneficiary.address,
        demoAddress: demo.address,
        beneficiaryAddress: beneficiary.address,
        scriptHash: SCRIPT_HASH,
      }),
    ).toThrow(DemoValidationError);
    expect(() =>
      validateDemoSettleTarget({
        datum,
        streamAddress: script,
        demoAddress: stranger.address,
        beneficiaryAddress: beneficiary.address,
        scriptHash: SCRIPT_HASH,
      }),
    ).toThrow(DemoValidationError);

    const config = preprodConfig({ LIQUIVEST_DEMO_MNEMONIC: MNEMONIC });
    const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    const service = demoServiceStub();
    service.settle.mockRejectedValueOnce(
      new DemoValidationError(
        "Stream beneficiary does not match beneficiaryAddress",
      ),
    );
    try {
      const app = createApp({ config, db, demoService: service });
      const body = {
        address: beneficiary.address,
        streamRef: { txHash: TX_HASH, outputIndex: 0 },
        settleAmount: "6000000",
      };
      const { headers } = await signedRequestHeaders({
        identity: beneficiary,
        action: "demo:settle",
        network: "preprod",
        body,
      });
      const res = await post(app, "/api/demo/settle", headers, body);
      expect(res.status).toBe(400);
    } finally {
      db.close();
    }
  });

  it("uses a single lock:demo across fund, stream and settle (VF-24b)", async () => {
    const config = preprodConfig({ LIQUIVEST_DEMO_MNEMONIC: MNEMONIC });
    const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    const service = demoServiceStub();
    const identity = makeIdentity(0);
    try {
      db.setDemoState("preprod", "lock:demo", String(Date.now() + 60_000), Date.now());
      const app = createApp({ config, db, demoService: service });

      const fundBody = { address: identity.address };
      const fundAuth = await signedRequestHeaders({
        identity,
        action: "demo:fund",
        network: "preprod",
        body: fundBody,
      });
      const fundRes = await post(app, "/api/demo/fund", fundAuth.headers, fundBody);
      expect(fundRes.status).toBe(429);
      expect(((await fundRes.json()) as { error: string }).error).toBe(
        "Demo sandbox is busy, retry shortly",
      );

      const streamBody = { address: identity.address };
      const streamAuth = await signedRequestHeaders({
        identity,
        action: "demo:stream",
        network: "preprod",
        body: streamBody,
      });
      const streamRes = await post(app, "/api/demo/stream", streamAuth.headers, streamBody);
      expect(streamRes.status).toBe(429);
      expect(((await streamRes.json()) as { error: string }).error).toBe(
        "Demo sandbox is busy, retry shortly",
      );

      const settleBody = {
        address: identity.address,
        streamRef: { txHash: TX_HASH, outputIndex: 0 },
        settleAmount: "6000000",
      };
      const settleAuth = await signedRequestHeaders({
        identity,
        action: "demo:settle",
        network: "preprod",
        body: settleBody,
      });
      const settleRes = await post(app, "/api/demo/settle", settleAuth.headers, settleBody);
      expect(settleRes.status).toBe(429);
      expect(((await settleRes.json()) as { error: string }).error).toBe(
        "Demo sandbox is busy, retry shortly",
      );
    } finally {
      db.close();
    }
  });

  it("charges settle against the global daily cap and ignores failed validation (VF-24c)", async () => {
    const config = preprodConfig({
      LIQUIVEST_DEMO_MNEMONIC: MNEMONIC,
      LIQUIVEST_DEMO_DAILY_CAP_LOVELACE: "50000000",
      LIQUIVEST_DEMO_GLOBAL_CAP_LOVELACE: "1000000",
    });
    const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    const service = demoServiceStub();
    const first = makeIdentity(0);
    const second = makeIdentity(0);
    try {
      const app = createApp({ config, db, demoService: service });

      // Failed validation must not increment the counter.
      service.settle.mockRejectedValueOnce(new DemoValidationError("Foreign stream"));
      const badBody = {
        address: first.address,
        streamRef: { txHash: TX_HASH, outputIndex: 0 },
        settleAmount: "6000000",
      };
      const badAuth = await signedRequestHeaders({
        identity: first,
        action: "demo:settle",
        network: "preprod",
        body: badBody,
      });
      expect((await post(app, "/api/demo/settle", badAuth.headers, badBody)).status).toBe(400);

      // First valid settle consumes the 1 ADA global cap.
      const okBody = {
        address: first.address,
        streamRef: { txHash: TX_HASH, outputIndex: 0 },
        settleAmount: "6000000",
      };
      const okAuth = await signedRequestHeaders({
        identity: first,
        action: "demo:settle",
        network: "preprod",
        body: okBody,
      });
      expect((await post(app, "/api/demo/settle", okAuth.headers, okBody)).status).toBe(200);

      // Next settle from a different wallet exceeds the global daily cap.
      const secondBody = {
        address: second.address,
        streamRef: { txHash: TX_HASH, outputIndex: 1 },
        settleAmount: "6000000",
      };
      const secondAuth = await signedRequestHeaders({
        identity: second,
        action: "demo:settle",
        network: "preprod",
        body: secondBody,
      });
      const capRes = await post(app, "/api/demo/settle", secondAuth.headers, secondBody);
      expect(capRes.status).toBe(429);
      expect(((await capRes.json()) as { error: string }).error).toBe(
        "Daily demo cap reached",
      );
    } finally {
      db.close();
    }
  });
});

describe("server hardening (VF-18, VF-21)", () => {
  const settings = {
    feeCollectorAddress: "addr_test1collector",
    buyoutFeeBps: 0,
    paused: false,
  };

  it("returns 429 on request 121 for the same IP and leaves other IPs alone", async () => {
    const config = preprodConfig();
    const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    try {
      const app = createApp({ config, db, chain: makeFakeChain({ settings }) });
      const env = (ip: string) => ({
        incoming: { socket: { remoteAddress: ip } },
      });
      for (let i = 0; i < 120; i++) {
        const res = await app.request("/api/config", {}, env("1.1.1.1"));
        expect(res.status).toBe(200);
      }
      const limited = await app.request("/api/config", {}, env("1.1.1.1"));
      expect(limited.status).toBe(429);
      expect(limited.headers.get("retry-after")).toBeTruthy();
      const other = await app.request("/api/config", {}, env("2.2.2.2"));
      expect(other.status).toBe(200);
    } finally {
      db.close();
    }
  });

  it("sets CORS only for allow-listed origins and adds security headers", async () => {
    const config = preprodConfig({
      LIQUIVEST_ALLOWED_ORIGINS: "https://app.example",
    });
    const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    try {
      const app = createApp({ config, db, chain: makeFakeChain({ settings }) });
      const good = await app.request("/api/config", {
        headers: { origin: "https://app.example" },
      });
      expect(good.headers.get("access-control-allow-origin")).toBe(
        "https://app.example",
      );
      expect(good.headers.get("x-content-type-options")).toBe("nosniff");

      const bad = await app.request("/api/config", {
        headers: { origin: "https://evil.example" },
      });
      expect(bad.headers.get("access-control-allow-origin")).toBeNull();

      const preflight = await app.request("/api/settlements/preprod/abc", {
        method: "OPTIONS",
        headers: { origin: "https://app.example" },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe(
        "https://app.example",
      );

      const settlement = await app.request("/api/settlements/preprod/abc");
      expect(settlement.headers.get("cache-control")).toBe("no-store");
    } finally {
      db.close();
    }
  });
});
