import { describe, expect, it, vi } from "vitest";
import {
  SettlementVerificationError,
  type VerifiedSettlement,
  type VerifySettlementParams,
} from "liquivest-off-chain";

import { loadConfig } from "../config.js";
import { openDatabase } from "../db.js";
import { createApp, type AppDeps } from "../index.js";
import {
  makeFakeChain,
  makeIdentity,
  makeStreamDatum,
  makeStreamUtxo,
  signedRequestHeaders,
} from "../test-support/cip8.js";

const SETTINGS_ADDRESS = `addr_test1${"q".repeat(50)}`;
const SCRIPT_HASH = "c".repeat(56);
const TX_HASH = "1".repeat(64);

function setup(options: { verifySettlement?: AppDeps["verifySettlement"] } = {}) {
  const config = loadConfig({
    LIQUIVEST_NETWORKS: "preprod",
    PREPROD_SCRIPT_HASH: SCRIPT_HASH,
    PREPROD_SETTINGS_POLICY_ID: "b".repeat(56),
    PREPROD_SETTINGS_ADDRESS: SETTINGS_ADDRESS,
    LIQUIVEST_INDEXER_ORDER: "koios",
  });
  const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
  const locker = makeIdentity(0);
  const beneficiary = makeIdentity(0);
  const outsider = makeIdentity(0);
  const collector = makeIdentity(0);
  const datum = makeStreamDatum({ locker, beneficiary });
  const stream = makeStreamUtxo({
    txHash: TX_HASH,
    scriptHash: SCRIPT_HASH,
    datum,
  });
  const settings = {
    feeCollectorAddress: collector.address,
    buyoutFeeBps: 250,
    paused: false,
  };
  const chain = makeFakeChain({ streams: [stream], settings });
  const app = createApp({
    config,
    db,
    chain,
    verifySettlement: options.verifySettlement,
  });
  return { app, db, chain, locker, beneficiary, outsider, collector, stream };
}

type Ctx = ReturnType<typeof setup>;

const REQUEST_BODY = (ctx: Ctx) => ({
  streamRef: { txHash: TX_HASH, outputIndex: 0 },
  settleAmount: "5000000",
  lockerAddress: ctx.locker.address,
});

function post(
  app: Ctx["app"],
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

async function createRequest(ctx: Ctx, signer = ctx.locker) {
  const body = REQUEST_BODY(ctx);
  const { headers } = await signedRequestHeaders({
    identity: signer,
    action: "settlement:request",
    network: "preprod",
    body,
  });
  const res = await post(ctx.app, "/api/settlements/preprod", headers, body);
  const json = (await res.json()) as {
    settlement?: {
      id: string;
      status: string;
      settleAmount: string;
      beneficiaryAddress: string;
      lockerAddress: string;
      streamRef: { txHash: string; outputIndex: number };
    };
  };
  return { res, body, json, id: json.settlement?.id ?? "" };
}

async function offer(
  ctx: Ctx,
  id: string,
  signer: Ctx["beneficiary"],
  txCbor = "abcd",
) {
  const body = { txCbor, lockerAddress: ctx.locker.address };
  const { headers } = await signedRequestHeaders({
    identity: signer,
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
  return { res, body };
}

async function transition(
  ctx: Ctx,
  id: string,
  action: string,
  signer: Ctx["beneficiary"],
  suffix: string,
  body: Record<string, unknown> = {},
) {
  const { headers } = await signedRequestHeaders({
    identity: signer,
    action,
    network: "preprod",
    body,
  });
  return post(
    ctx.app,
    `/api/settlements/preprod/${id}/${suffix}`,
    headers,
    body,
  );
}

function verifiedStub(params: VerifySettlementParams): VerifiedSettlement {
  return {
    txHash: "f".repeat(64),
    settleAmount: params.settleAmount,
    sellerNet: params.settleAmount - 1_000_000n,
    fee: 1_000_000n,
    lockerSavings: 5_000_000n,
    beneficiaryAddress: "addr_test1beneficiary",
    feeCollectorAddress: params.feeCollectorAddress,
    assetUnit: "lovelace",
  };
}

describe("settlement hand-off API", () => {
  it("creates a requested settlement for a stream party", async () => {
    const ctx = setup();
    try {
      const { res, id, json: created } = await createRequest(ctx);
      expect(res.status).toBe(201);
      expect(created.settlement!.id).toBe(id);
      expect(created.settlement!.status).toBe("requested");
      expect(created.settlement!.settleAmount).toBe("5000000");
      expect(created.settlement!.lockerAddress).toBe(ctx.locker.address);
      expect(created.settlement!.beneficiaryAddress).toBe(ctx.beneficiary.address);
      expect(created.settlement!.streamRef).toEqual({
        txHash: TX_HASH,
        outputIndex: 0,
      });

      const read = await ctx.app.request(`/api/settlements/preprod/${id}`);
      expect(read.status).toBe(200);
    } finally {
      ctx.db.close();
    }
  });

  it("rejects a non-party with 403 and a foreign lockerAddress with 400", async () => {
    const ctx = setup();
    try {
      const outsider = await createRequest(ctx, ctx.outsider);
      expect(outsider.res.status).toBe(403);

      const body = { ...REQUEST_BODY(ctx), lockerAddress: ctx.outsider.address };
      const { headers } = await signedRequestHeaders({
        identity: ctx.locker,
        action: "settlement:request",
        network: "preprod",
        body,
      });
      const res = await post(ctx.app, "/api/settlements/preprod", headers, body);
      expect(res.status).toBe(400);
    } finally {
      ctx.db.close();
    }
  });

  it("requires valid signed-request headers and rejects nonce replay", async () => {
    const ctx = setup();
    try {
      const missing = await ctx.app.request("/api/settlements/preprod", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(REQUEST_BODY(ctx)),
      });
      expect(missing.status).toBe(401);

      const body = REQUEST_BODY(ctx);
      const { headers } = await signedRequestHeaders({
        identity: ctx.locker,
        action: "settlement:request",
        network: "preprod",
        body,
        nonce: "a".repeat(32),
      });
      const first = await post(ctx.app, "/api/settlements/preprod", headers, body);
      expect(first.status).toBe(201);
      const replay = await post(ctx.app, "/api/settlements/preprod", headers, body);
      expect(replay.status).toBe(401);
    } finally {
      ctx.db.close();
    }
  });

  it("verifies an offer with verifySettlementTx parameters from chain state", async () => {
    const captured: VerifySettlementParams[] = [];
    const ctx = setup({
      verifySettlement: vi.fn(async (params) => {
        captured.push(params);
        return verifiedStub(params);
      }),
    });
    try {
      const { id } = await createRequest(ctx);
      const { res } = await offer(ctx, id, ctx.beneficiary);
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        settlement: { status: string; txCbor: string };
        verification: { settleAmount: string; fee: string };
      };
      expect(json.settlement.status).toBe("offered");
      expect(json.settlement.txCbor).toBe("abcd");
      expect(json.verification.settleAmount).toBe("5000000");
      expect(json.verification.fee).toBe("1000000");

      expect(captured).toHaveLength(1);
      const params = captured[0]!;
      expect(params.cosignerRole).toBe("locker");
      expect(params.feeCollectorAddress).toBe(ctx.collector.address);
      expect(params.buyoutFeeBps).toBe(250);
      expect(params.networkId).toBe(0);
      expect(params.settleAmount).toBe(5_000_000n);
      expect(params.txCbor).toBe("abcd");
      expect(params.lockerAddress).toBe(ctx.locker.address);
      expect(params.streamUtxo.input).toEqual({
        txHash: TX_HASH,
        outputIndex: 0,
      });
    } finally {
      ctx.db.close();
    }
  });

  it("rejects malformed CBOR with 400 using the real verifier", async () => {
    const ctx = setup();
    try {
      const { id } = await createRequest(ctx);
      const { res } = await offer(ctx, id, ctx.beneficiary, "00");
      expect(res.status).toBe(400);
      const row = ctx.db.getSettlement(id);
      expect(row?.status).toBe("requested");
      expect(row?.tx_cbor).toBeNull();
    } finally {
      ctx.db.close();
    }
  });

  it("maps settlement verification errors to 400 and unavailable chain to 503", async () => {
    const ctx = setup({
      verifySettlement: vi
        .fn()
        .mockRejectedValueOnce(
          new SettlementVerificationError("Transaction attempts to spend a UTxO belonging to the co-signer"),
        )
        .mockRejectedValueOnce(
          new SettlementVerificationError("Failed to resolve inputs", true),
        ),
    });
    try {
      const first = await createRequest(ctx, ctx.beneficiary);
      // Offer must be signed by a party; use locker.
      const firstOffer = await offer(ctx, first.id, ctx.locker);
      expect(firstOffer.res.status).toBe(400);
      expect(((await firstOffer.res.json()) as { error: string }).error).toMatch(
        /co-signer/,
      );

      const second = await createRequest(ctx, ctx.beneficiary);
      const secondOffer = await offer(ctx, second.id, ctx.locker);
      expect(secondOffer.res.status).toBe(503);
    } finally {
      ctx.db.close();
    }
  });

  it("completes only from offered and only by the counterparty", async () => {
    const ctx = setup({
      verifySettlement: vi.fn(async (params) => verifiedStub(params)),
    });
    try {
      const { id } = await createRequest(ctx);
      await offer(ctx, id, ctx.beneficiary);
      const completed = await transition(ctx, id, "settlement:complete", ctx.locker, "complete");
      expect(completed.status).toBe(200);
      const body = (await completed.json()) as { settlement: { status: string } };
      expect(body.settlement.status).toBe("completed");
      const again = await transition(ctx, id, "settlement:complete", ctx.locker, "complete");
      expect(again.status).toBe(409);

      // Same wallet that made the offer cannot complete it.
      const second = await createRequest(ctx);
      await offer(ctx, second.id, ctx.locker);
      const selfComplete = await transition(
        ctx,
        second.id,
        "settlement:complete",
        ctx.locker,
        "complete",
      );
      expect(selfComplete.status).toBe(403);

      // Outsider cannot complete either.
      const third = await createRequest(ctx);
      await offer(ctx, third.id, ctx.beneficiary);
      const outsiderComplete = await transition(
        ctx,
        third.id,
        "settlement:complete",
        ctx.outsider,
        "complete",
      );
      expect(outsiderComplete.status).toBe(403);
    } finally {
      ctx.db.close();
    }
  });

  it("cancels an open settlement and rejects outsider or repeated cancels", async () => {
    const ctx = setup();
    try {
      const { id } = await createRequest(ctx);
      const outsider = await transition(
        ctx,
        id,
        "settlement:cancel",
        ctx.outsider,
        "cancel",
      );
      expect(outsider.status).toBe(403);
      const cancelled = await transition(
        ctx,
        id,
        "settlement:cancel",
        ctx.locker,
        "cancel",
      );
      expect(cancelled.status).toBe(200);
      const body = (await cancelled.json()) as { settlement: { status: string } };
      expect(body.settlement.status).toBe("cancelled");
      const again = await transition(
        ctx,
        id,
        "settlement:cancel",
        ctx.locker,
        "cancel",
      );
      expect(again.status).toBe(409);
    } finally {
      ctx.db.close();
    }
  });

  it("limits open settlements per stream and CBOR size", async () => {
    const ctx = setup({
      verifySettlement: vi.fn(async (params) => verifiedStub(params)),
    });
    try {
      for (let i = 0; i < 3; i++) {
        const created = await createRequest(ctx);
        expect(created.res.status).toBe(201);
      }
      const limited = await createRequest(ctx);
      expect(limited.res.status).toBe(429);

      // Cancel one so an offer can be exercised on the same stream.
      const open = ctx.db.listOpenSettlements("preprod")[0]!;
      await transition(ctx, open.id, "settlement:cancel", ctx.locker, "cancel");
      const fresh = await createRequest(ctx);
      expect(fresh.res.status).toBe(201);

      const tooBig = "ab".repeat(64 * 1024 + 1);
      const bigOffer = await offer(ctx, fresh.id, ctx.beneficiary, tooBig);
      expect(bigOffer.res.status).toBe(413);
    } finally {
      ctx.db.close();
    }
  });
});
