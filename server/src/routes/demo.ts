/**
 * LV-16: Preprod demo sandbox endpoints `/api/demo/:action`.
 *
 * Disabled unless the preprod profile has `LIQUIVEST_DEMO_MNEMONIC`. In every
 * other case (including any mainnet config) all demo routes return 404.
 *
 * Concurrency lock, per-wallet in-flight reservation and the daily faucet cap
 * are stored in SQLite (`demo_state`), so they survive process restarts.
 */
import type { Context, Hono } from "hono";
import { extractAddressCredentials } from "liquivest-off-chain";

import { authenticateSignedRequest } from "../auth/cip8.js";
import type { OutRef } from "../chain.js";
import type { ServerConfig } from "../config.js";
import type { LiquiVestDb } from "../db.js";
import { DemoValidationError, type DemoService } from "../demo.js";

const LOCK_TTL_MS = 120_000;
const MAX_DEMO_BODY_BYTES = 64 * 1024;
/** VF-19 / VF-24c: fixed daily-cap charges per demo action. */
const DEMO_FUND_CHARGE_LOVELACE = 25_000_000;
const DEMO_STREAM_CHARGE_LOVELACE = 12_000_000;
const DEMO_SETTLE_CHARGE_LOVELACE = 1_000_000;

type DemoAction = "fund" | "stream" | "settle";

type JsonResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: 400 | 413; error: string };

async function readJsonBody(c: Context): Promise<JsonResult> {
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    return { ok: false, status: 400, error: "Request body could not be read" };
  }
  if (Buffer.byteLength(text, "utf8") > MAX_DEMO_BODY_BYTES) {
    return { ok: false, status: 413, error: "Payload too large" };
  }
  if (!text.trim()) return { ok: true, body: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, error: "Request body must be valid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: "Request body must be a JSON object" };
  }
  return { ok: true, body: parsed as Record<string, unknown> };
}

function addressOwnedBySigner(address: string, signerKeyHash: string): boolean {
  try {
    const { payment } = extractAddressCredentials(address);
    return (
      payment.kind === "key" &&
      payment.hash.toLowerCase() === signerKeyHash.toLowerCase()
    );
  } catch {
    return false;
  }
}

function parseStreamRef(value: unknown): OutRef | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as { txHash?: unknown; outputIndex?: unknown };
  if (typeof obj.txHash !== "string" || !/^[0-9a-f]{64}$/i.test(obj.txHash)) {
    return null;
  }
  if (
    typeof obj.outputIndex !== "number" ||
    !Number.isInteger(obj.outputIndex) ||
    obj.outputIndex < 0
  ) {
    return null;
  }
  return { txHash: obj.txHash.toLowerCase(), outputIndex: obj.outputIndex };
}

function acquireLock(
  db: LiquiVestDb,
  key: string,
  nowMs: number,
): boolean {
  const current = db.getDemoState("preprod", key);
  if (current !== undefined && Number(current) > nowMs) return false;
  db.setDemoState("preprod", key, String(nowMs + LOCK_TTL_MS), nowMs);
  return true;
}

export function registerDemoRoutes(
  app: Hono,
  deps: { config: ServerConfig; db: LiquiVestDb; service: DemoService },
): void {
  const { config, db, service } = deps;

  app.all("/api/demo/*", async (c) => {
    const preprod = config.networks.preprod;
    const demo = preprod?.demo;
    // Demo is strictly Preprod-only. No mnemonic or no preprod profile = 404.
    if (!preprod || !demo) {
      return c.json({ error: "Not found" }, 404);
    }
    if (c.req.method.toUpperCase() !== "POST") {
      return c.json({ error: "Not found" }, 404);
    }

    const url = new URL(c.req.url);
    const action = url.pathname.slice("/api/demo/".length);
    if (action !== "fund" && action !== "stream" && action !== "settle") {
      return c.json({ error: "Not found" }, 404);
    }
    const demoAction = action as DemoAction;

    const parsed = await readJsonBody(c);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const body = parsed.body;

    const auth = await authenticateSignedRequest({
      headers: c.req.raw.headers,
      network: "preprod",
      networkId: 0,
      allowedAction: `demo:${demoAction}`,
      body,
      db,
    });
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);

    const address = body.address;
    if (
      typeof address !== "string" ||
      !address.startsWith("addr_test1") ||
      !addressOwnedBySigner(address, auth.auth.signerKeyHash)
    ) {
      return c.json(
        { error: "address must be a preprod address owned by the signer" },
        400,
      );
    }

    const nowMs = Date.now();
    const inflightKey = `inflight:${address}`;
    if (!acquireLock(db, inflightKey, nowMs)) {
      return c.json({ error: "Another demo action is in flight for this wallet" }, 429);
    }
    const actionKey = "lock:demo";
    if (!acquireLock(db, actionKey, nowMs)) {
      db.deleteDemoState("preprod", inflightKey);
      return c.json({ error: "Demo sandbox is busy, retry shortly" }, 429);
    }

    try {
      const date = new Date(nowMs).toISOString().slice(0, 10);
      const addressKey = `daily:${date}:${address}`;
      const globalKey = `daily:${date}:global`;
      const addressUsed = Number(db.getDemoState("preprod", addressKey) ?? "0");
      const globalUsed = Number(db.getDemoState("preprod", globalKey) ?? "0");

      if (demoAction === "fund") {
        if (addressUsed + DEMO_FUND_CHARGE_LOVELACE > demo.dailyLimitLovelace) {
          return c.json({ error: "Daily faucet cap reached for this wallet" }, 429);
        }
        if (globalUsed + DEMO_FUND_CHARGE_LOVELACE > demo.globalDailyLimitLovelace) {
          return c.json({ error: "Daily demo cap reached" }, 429);
        }
        const result = await service.fund({ network: "preprod", address });
        const now = Date.now();
        db.setDemoState(
          "preprod",
          addressKey,
          String(addressUsed + DEMO_FUND_CHARGE_LOVELACE),
          now,
        );
        db.setDemoState(
          "preprod",
          globalKey,
          String(globalUsed + DEMO_FUND_CHARGE_LOVELACE),
          now,
        );
        return c.json(result);
      }

      if (demoAction === "stream") {
        if (addressUsed + DEMO_STREAM_CHARGE_LOVELACE > demo.dailyLimitLovelace) {
          return c.json({ error: "Daily stream cap reached for this wallet" }, 429);
        }
        if (globalUsed + DEMO_STREAM_CHARGE_LOVELACE > demo.globalDailyLimitLovelace) {
          return c.json({ error: "Daily demo cap reached" }, 429);
        }
        const result = await service.stream({
          network: "preprod",
          beneficiaryAddress: address,
        });
        const now = Date.now();
        db.setDemoState(
          "preprod",
          addressKey,
          String(addressUsed + DEMO_STREAM_CHARGE_LOVELACE),
          now,
        );
        db.setDemoState(
          "preprod",
          globalKey,
          String(globalUsed + DEMO_STREAM_CHARGE_LOVELACE),
          now,
        );
        return c.json(result);
      }

      const streamRef = parseStreamRef(body.streamRef);
      if (!streamRef) {
        return c.json(
          { error: "streamRef must include a 64-hex txHash and a non-negative integer outputIndex" },
          400,
        );
      }
      let settleAmount: bigint | undefined;
      if (body.settleAmount !== undefined) {
        if (
          typeof body.settleAmount !== "string" ||
          !/^\d+$/.test(body.settleAmount)
        ) {
          return c.json({ error: "settleAmount must be a positive integer string" }, 400);
        }
        settleAmount = BigInt(body.settleAmount);
        if (settleAmount <= 0n) {
          return c.json({ error: "settleAmount must be positive" }, 400);
        }
      }
      if (addressUsed + DEMO_SETTLE_CHARGE_LOVELACE > demo.dailyLimitLovelace) {
        return c.json({ error: "Daily settle cap reached for this wallet" }, 429);
      }
      if (globalUsed + DEMO_SETTLE_CHARGE_LOVELACE > demo.globalDailyLimitLovelace) {
        return c.json({ error: "Daily demo cap reached" }, 429);
      }
      const result = await service.settle({
        network: "preprod",
        streamRef,
        beneficiaryAddress: address,
        settleAmount,
      });
      const now = Date.now();
      db.setDemoState(
        "preprod",
        addressKey,
        String(addressUsed + DEMO_SETTLE_CHARGE_LOVELACE),
        now,
      );
      db.setDemoState(
        "preprod",
        globalKey,
        String(globalUsed + DEMO_SETTLE_CHARGE_LOVELACE),
        now,
      );
      return c.json(result);
    } catch (err) {
      if (err instanceof DemoValidationError) {
        return c.json({ error: err.message }, 400);
      }
      return c.json(
        { error: err instanceof Error ? err.message : "Demo action failed" },
        502,
      );
    } finally {
      db.deleteDemoState("preprod", actionKey);
      db.deleteDemoState("preprod", inflightKey);
    }
  });
}
