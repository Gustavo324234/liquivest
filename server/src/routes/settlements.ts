/**
 * LV-15: `/api/settlements/:network` co-sign hand-off API.
 *
 * State machine: `requested -> offered -> completed`, plus `cancelled` from
 * `requested` or `offered`. Every mutation requires a CIP-8 signed request
 * bound to its canonical JSON body, a fresh single-use nonce and a signer that
 * is a party of the on-chain stream (never trusted from the request body).
 *
 * Server-side `verifySettlementTx` is defense in depth: the co-signing client
 * MUST run `verifySettlementTx` locally again before it signs the transaction
 * (implemented in LV-18).
 */
import { randomUUID } from "node:crypto";

import type { Context, Hono } from "hono";
import { cst } from "@meshsdk/core";
import {
  buildAddressFromCredentials,
  decodeStreamDatum,
  extractAddressCredentials,
  SettlementVerificationError,
  verifySettlementTx,
  type ResolvedUtxo,
  type StreamDatum,
  type VerifiedSettlement,
  type VerifySettlementParams,
} from "liquivest-off-chain";

import { authenticateSignedRequest } from "../auth/cip8.js";
import {
  ChainUnavailableError,
  type ChainAdapter,
  type ChainUtxo,
  type OutRef,
} from "../chain.js";
import type { NetworkConfig, NetworkName, ServerConfig } from "../config.js";
import type { LiquiVestDb, SettlementRow, SettlementStatus } from "../db.js";

export const MAX_SETTLEMENT_BODY_BYTES = 256 * 1024;
export const MAX_SETTLEMENT_CBOR_BYTES = 64 * 1024;
export const MAX_OPEN_SETTLEMENTS_PER_WALLET = 5;
export const MAX_OPEN_SETTLEMENTS_PER_STREAM = 3;

type Credential = { kind: "key" | "script"; hash: string };

export type SettlementVerifier = (
  params: VerifySettlementParams,
) => Promise<VerifiedSettlement>;

export type SettlementRouteDeps = {
  config: ServerConfig;
  db: LiquiVestDb;
  chain: ChainAdapter;
  verifySettlement?: SettlementVerifier;
};

type JsonResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: 400 | 413; error: string };

async function readJsonBody(c: Context): Promise<JsonResult> {
  const contentLength = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_SETTLEMENT_BODY_BYTES) {
    return { ok: false, status: 413, error: "Payload too large" };
  }
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    return { ok: false, status: 400, error: "Request body could not be read" };
  }
  if (Buffer.byteLength(text, "utf8") > MAX_SETTLEMENT_BODY_BYTES) {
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

function networkOf(
  c: Context,
  config: ServerConfig,
): { network: NetworkName; netConfig: NetworkConfig } | null {
  const network = c.req.param("network") as NetworkName;
  const netConfig = config.networks[network];
  if (!netConfig) return null;
  return { network, netConfig };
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
  return {
    txHash: obj.txHash.toLowerCase(),
    outputIndex: obj.outputIndex,
  };
}

function streamRefKey(ref: OutRef): string {
  return `${ref.txHash.toLowerCase()}#${ref.outputIndex}`;
}

function parseStreamRefKey(value: string): OutRef | null {
  const sep = value.lastIndexOf("#");
  if (sep < 0) return null;
  const txHash = value.slice(0, sep);
  const outputIndex = Number(value.slice(sep + 1));
  if (!/^[0-9a-f]{64}$/i.test(txHash) || !Number.isInteger(outputIndex) || outputIndex < 0) {
    return null;
  }
  return { txHash: txHash.toLowerCase(), outputIndex };
}

function parseHexCbor(value: unknown): { ok: true; hex: string } | { ok: false; status: 400 | 413; error: string } {
  if (typeof value !== "string" || value.length === 0 || value.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(value)) {
    return { ok: false, status: 400, error: "txCbor must be a non-empty hex string" };
  }
  if (value.length / 2 > MAX_SETTLEMENT_CBOR_BYTES) {
    return { ok: false, status: 413, error: "txCbor exceeds the 64 KB limit" };
  }
  return { ok: true, hex: value };
}

function addressPaymentKeyHash(address: string): string {
  try {
    const { payment } = extractAddressCredentials(address);
    return payment.kind === "key" ? payment.hash.toLowerCase() : "";
  } catch {
    return "";
  }
}

function addressBelongsToCred(address: string, cred: Credential): boolean {
  try {
    const { payment } = extractAddressCredentials(address);
    return payment.kind === cred.kind && payment.hash.toLowerCase() === cred.hash.toLowerCase();
  } catch {
    return false;
  }
}

function settlementIdError(
  body: Record<string, unknown>,
  id: string,
): string | null {
  const value = body.settlementId;
  if (typeof value !== "string" || !value) return "settlementId is required";
  if (value !== id) return "settlementId does not match the route id";
  return null;
}

function transactionId(cborHex: string): string | null {
  try {
    return cst.Transaction.fromCbor(cst.TxCBOR(cborHex)).getId().toLowerCase();
  } catch {
    return null;
  }
}

function matchesCred(cred: Credential, keyHash: string): boolean {
  return cred.kind === "key" && cred.hash.toLowerCase() === keyHash.toLowerCase();
}

function isParty(datum: StreamDatum, keyHash: string): boolean {
  return (
    matchesCred(datum.schedule.locker, keyHash) ||
    matchesCred(datum.schedule.beneficiary, keyHash)
  );
}

function isPartyByStoredAddress(row: SettlementRow, keyHash: string): boolean {
  return (
    addressPaymentKeyHash(row.locker_address) === keyHash.toLowerCase() ||
    addressPaymentKeyHash(row.beneficiary_address) === keyHash.toLowerCase()
  );
}

function isLiquiVestScriptUtxo(utxo: ChainUtxo, netConfig: NetworkConfig): boolean {
  try {
    const { payment } = extractAddressCredentials(utxo.output.address);
    return (
      payment.kind === "script" &&
      payment.hash.toLowerCase() === netConfig.scriptHash.toLowerCase()
    );
  } catch {
    return false;
  }
}

function hasNetworkAddressPrefix(address: string, network: NetworkName): boolean {
  return network === "mainnet" ? address.startsWith("addr1") : address.startsWith("addr_test1");
}

function serializeSettlement(row: SettlementRow) {
  const ref = parseStreamRefKey(row.stream_ref);
  return {
    id: row.id,
    network: row.network,
    streamRef: ref,
    lockerAddress: row.locker_address,
    beneficiaryAddress: row.beneficiary_address,
    settleAmount: String(row.amount),
    status: row.status,
    txCbor: row.tx_cbor ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function decodeDatumOrError(
  utxo: ChainUtxo,
): { ok: true; datum: StreamDatum } | { ok: false; error: string } {
  const cbor = utxo.output.plutusData;
  if (!cbor) return { ok: false, error: "Stream UTxO has no inline datum" };
  try {
    return { ok: true, datum: decodeStreamDatum(cbor) };
  } catch (err) {
    return {
      ok: false,
      error: `Stream datum is invalid: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function resolveStreamUtxo(
  chain: ChainAdapter,
  network: NetworkName,
  ref: OutRef,
): Promise<ChainUtxo | null> {
  const resolved = await chain.resolveUtxos(network, [ref]);
  const wanted = streamRefKey(ref);
  return (
    resolved.find((u) => streamRefKey(u.input) === wanted) ?? null
  );
}

function chainErrorResponse(c: Context, err: unknown): Response {
  if (err instanceof ChainUnavailableError) {
    return c.json({ error: err.message }, err.status);
  }
  return c.json(
    { error: err instanceof Error ? err.message : "Chain request failed" },
    502,
  );
}

function verifiedToStrings(verified: VerifiedSettlement) {
  return {
    txHash: verified.txHash,
    settleAmount: verified.settleAmount.toString(),
    sellerNet: verified.sellerNet.toString(),
    fee: verified.fee.toString(),
    lockerSavings: verified.lockerSavings.toString(),
    beneficiaryAddress: verified.beneficiaryAddress,
    feeCollectorAddress: verified.feeCollectorAddress,
    assetUnit: verified.assetUnit,
  };
}

export function registerSettlementRoutes(
  app: Hono,
  deps: SettlementRouteDeps,
): void {
  const { config, db, chain } = deps;
  const verifier = deps.verifySettlement ?? verifySettlementTx;

  // Create a settlement request (requested).
  app.post("/api/settlements/:network", async (c) => {
    const resolvedNetwork = networkOf(c, config);
    if (!resolvedNetwork) return c.json({ error: "Unknown network" }, 404);
    const { network, netConfig } = resolvedNetwork;

    const parsed = await readJsonBody(c);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const body = parsed.body;

    const auth = await authenticateSignedRequest({
      headers: c.req.raw.headers,
      network,
      networkId: netConfig.networkId,
      allowedAction: "settlement:request",
      body,
      db,
    });
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);

    const ref = parseStreamRef(body.streamRef);
    if (!ref) {
      return c.json(
        { error: "streamRef must include a 64-hex txHash and a non-negative integer outputIndex" },
        400,
      );
    }
    if (typeof body.settleAmount !== "string" || !/^\d+$/.test(body.settleAmount)) {
      return c.json({ error: "settleAmount must be a positive integer string" }, 400);
    }
    let settleAmount: bigint;
    try {
      settleAmount = BigInt(body.settleAmount);
    } catch {
      return c.json({ error: "settleAmount must be a positive integer string" }, 400);
    }
    if (settleAmount <= 0n || settleAmount > BigInt(Number.MAX_SAFE_INTEGER)) {
      return c.json({ error: "settleAmount is out of range" }, 400);
    }
    const lockerAddress = body.lockerAddress;
    if (typeof lockerAddress !== "string" || !lockerAddress) {
      return c.json({ error: "lockerAddress is required" }, 400);
    }
    if (!hasNetworkAddressPrefix(lockerAddress, network)) {
      return c.json({ error: `lockerAddress is not a ${network} address` }, 400);
    }

    let streamUtxo: ChainUtxo | null;
    try {
      streamUtxo = await resolveStreamUtxo(chain, network, ref);
    } catch (err) {
      return chainErrorResponse(c, err);
    }
    if (!streamUtxo) return c.json({ error: "Stream UTxO was not found on chain" }, 404);
    // VF-17: only real LiquiVest script UTxOs can be settled through this API.
    if (!isLiquiVestScriptUtxo(streamUtxo, netConfig)) {
      return c.json({ error: "UTxO is not a LiquiVest stream" }, 400);
    }
    const decoded = decodeDatumOrError(streamUtxo);
    if (!decoded.ok) return c.json({ error: decoded.error }, 400);
    const datum = decoded.datum;

    if (!isParty(datum, auth.auth.signerKeyHash)) {
      return c.json(
        { error: "Signer is not the locker or beneficiary of this stream" },
        403,
      );
    }
    if (!addressBelongsToCred(lockerAddress, datum.schedule.locker)) {
      return c.json({ error: "lockerAddress does not belong to the stream locker" }, 400);
    }

    const beneficiaryAddress = buildAddressFromCredentials(
      datum.schedule.beneficiary,
      datum.beneficiaryStake,
      netConfig.networkId,
    );
    const rowKey = streamRefKey(ref);
    const open = db.listOpenSettlements(network);
    const walletOpen = open.filter((s) => isPartyByStoredAddress(s, auth.auth.signerKeyHash)).length;
    if (walletOpen >= MAX_OPEN_SETTLEMENTS_PER_WALLET) {
      return c.json({ error: "Too many open settlements for this wallet" }, 429);
    }
    const streamOpen = open.filter((s) => s.stream_ref === rowKey).length;
    if (streamOpen >= MAX_OPEN_SETTLEMENTS_PER_STREAM) {
      return c.json({ error: "Too many open settlements for this stream" }, 429);
    }

    const nowMs = Date.now();
    const id = randomUUID();
    db.createSettlement({
      id,
      network,
      streamRef: rowKey,
      lockerAddress,
      beneficiaryAddress,
      amount: Number(settleAmount),
      requestedBy: auth.auth.signerKeyHash,
      nowMs,
    });
    const row = db.getSettlement(id)!;
    return c.json({ settlement: serializeSettlement(row) }, 201);
  });

  // Attach a partially signed CBOR (requested -> offered).
  app.post("/api/settlements/:network/:id/offer", async (c) => {
    const resolvedNetwork = networkOf(c, config);
    if (!resolvedNetwork) return c.json({ error: "Unknown network" }, 404);
    const { network, netConfig } = resolvedNetwork;

    const parsed = await readJsonBody(c);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const body = parsed.body;
    const id = c.req.param("id");
    const idError = settlementIdError(body, id);
    if (idError) return c.json({ error: idError }, 400);

    const row = db.getSettlement(id);
    if (!row || row.network !== network) {
      return c.json({ error: "Settlement not found" }, 404);
    }
    if (row.status !== "requested") {
      return c.json({ error: `Settlement is ${row.status}, expected requested` }, 409);
    }

    const auth = await authenticateSignedRequest({
      headers: c.req.raw.headers,
      network,
      networkId: netConfig.networkId,
      allowedAction: "settlement:offer",
      body,
      db,
    });
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);

    const txCbor = parseHexCbor(body.txCbor);
    if (!txCbor.ok) return c.json({ error: txCbor.error }, txCbor.status);
    const lockerAddress = body.lockerAddress;
    if (typeof lockerAddress !== "string" || !lockerAddress) {
      return c.json({ error: "lockerAddress is required" }, 400);
    }
    if (!hasNetworkAddressPrefix(lockerAddress, network)) {
      return c.json({ error: `lockerAddress is not a ${network} address` }, 400);
    }

    const ref = parseStreamRefKey(row.stream_ref);
    if (!ref) return c.json({ error: "Stored settlement stream reference is invalid" }, 500);

    let streamUtxo: ChainUtxo | null;
    let settings;
    try {
      streamUtxo = await resolveStreamUtxo(chain, network, ref);
      if (!streamUtxo) return c.json({ error: "Stream UTxO was not found on chain" }, 404);
      // VF-17: reject decoy UTxOs before any signer/settlement work.
      if (!isLiquiVestScriptUtxo(streamUtxo, netConfig)) {
        return c.json({ error: "UTxO is not a LiquiVest stream" }, 400);
      }
      settings = await chain.fetchSettings(network);
    } catch (err) {
      return chainErrorResponse(c, err);
    }
    // VF-20: the flow must not run while the protocol is paused.
    if (settings.paused) {
      return c.json({ error: "Protocol is paused" }, 409);
    }

    const decoded = decodeDatumOrError(streamUtxo);
    if (!decoded.ok) return c.json({ error: decoded.error }, 400);
    const datum = decoded.datum;

    const isLocker = matchesCred(datum.schedule.locker, auth.auth.signerKeyHash);
    const isBeneficiary = matchesCred(datum.schedule.beneficiary, auth.auth.signerKeyHash);
    if (!isLocker && !isBeneficiary) {
      return c.json(
        { error: "Signer is not the locker or beneficiary of this stream" },
        403,
      );
    }
    if (!addressBelongsToCred(lockerAddress, datum.schedule.locker)) {
      return c.json({ error: "lockerAddress does not belong to the stream locker" }, 400);
    }
    // The proposer signs the offer; the counterparty is the role that co-signs.
    const cosignerRole = isLocker ? "beneficiary" : "locker";

    let verified: VerifiedSettlement;
    try {
      verified = await verifier({
        txCbor: txCbor.hex,
        streamUtxo: streamUtxo as ResolvedUtxo,
        settleAmount: BigInt(row.amount),
        feeCollectorAddress: settings.feeCollectorAddress,
        buyoutFeeBps: settings.buyoutFeeBps,
        cosignerRole,
        networkId: netConfig.networkId,
        lockerAddress,
        resolve: (refs) => chain.resolveUtxos(network, refs),
      });
    } catch (err) {
      if (err instanceof SettlementVerificationError) {
        return c.json({ error: err.message }, err.unavailable ? 503 : 400);
      }
      return c.json(
        { error: err instanceof Error ? err.message : "Settlement verification failed" },
        400,
      );
    }

    const updated = db.transitionSettlement({
      id: row.id,
      network,
      from: ["requested"],
      to: "offered",
      txCbor: txCbor.hex,
      offeredBy: auth.auth.signerKeyHash,
      nowMs: Date.now(),
    });
    if (!updated) {
      return c.json({ error: "Settlement state changed concurrently" }, 409);
    }
    const fresh = db.getSettlement(row.id)!;
    return c.json({
      settlement: serializeSettlement(fresh),
      verification: verifiedToStrings(verified),
    });
  });

  // Counterparty completes the hand-off (offered -> completed).
  app.post("/api/settlements/:network/:id/complete", async (c) => {
    const resolvedNetwork = networkOf(c, config);
    if (!resolvedNetwork) return c.json({ error: "Unknown network" }, 404);
    const { network, netConfig } = resolvedNetwork;

    const parsed = await readJsonBody(c);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const body = parsed.body;
    const id = c.req.param("id");
    const idError = settlementIdError(body, id);
    if (idError) return c.json({ error: idError }, 400);

    const row = db.getSettlement(id);
    if (!row || row.network !== network) {
      return c.json({ error: "Settlement not found" }, 404);
    }
    if (row.status !== "offered") {
      return c.json({ error: `Settlement is ${row.status}, expected offered` }, 409);
    }

    const auth = await authenticateSignedRequest({
      headers: c.req.raw.headers,
      network,
      networkId: netConfig.networkId,
      allowedAction: "settlement:complete",
      body,
      db,
    });
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);

    if (!isPartyByStoredAddress(row, auth.auth.signerKeyHash)) {
      return c.json(
        { error: "Signer is not the locker or beneficiary of this stream" },
        403,
      );
    }
    if (row.offered_by && row.offered_by.toLowerCase() === auth.auth.signerKeyHash) {
      return c.json({ error: "Offer must be completed by the counterparty" }, 403);
    }

    let txCbor: string | undefined;
    if (body.txCbor !== undefined) {
      const parsedCbor = parseHexCbor(body.txCbor);
      if (!parsedCbor.ok) return c.json({ error: parsedCbor.error }, parsedCbor.status);
      txCbor = parsedCbor.hex;
      // VF-20: the completed transaction must be the offered one. Only the
      // witnesses may change, which keeps the transaction id.
      const offeredId = row.tx_cbor ? transactionId(row.tx_cbor) : null;
      const completedId = transactionId(txCbor);
      if (!offeredId || !completedId || offeredId !== completedId) {
        return c.json(
          { error: "txCbor does not match the offered transaction" },
          400,
        );
      }
    }

    const updated = db.transitionSettlement({
      id: row.id,
      network,
      from: ["offered"],
      to: "completed",
      txCbor: txCbor ?? null,
      nowMs: Date.now(),
    });
    if (!updated) {
      return c.json({ error: "Settlement state changed concurrently" }, 409);
    }
    return c.json({ settlement: serializeSettlement(db.getSettlement(row.id)!) });
  });

  // Either party cancels an open settlement (requested|offered -> cancelled).
  app.post("/api/settlements/:network/:id/cancel", async (c) => {
    const resolvedNetwork = networkOf(c, config);
    if (!resolvedNetwork) return c.json({ error: "Unknown network" }, 404);
    const { network, netConfig } = resolvedNetwork;

    const parsed = await readJsonBody(c);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const body = parsed.body;
    const id = c.req.param("id");
    const idError = settlementIdError(body, id);
    if (idError) return c.json({ error: idError }, 400);

    const row = db.getSettlement(id);
    if (!row || row.network !== network) {
      return c.json({ error: "Settlement not found" }, 404);
    }
    if (row.status !== "requested" && row.status !== "offered") {
      return c.json({ error: `Settlement is ${row.status} and cannot be cancelled` }, 409);
    }

    const auth = await authenticateSignedRequest({
      headers: c.req.raw.headers,
      network,
      networkId: netConfig.networkId,
      allowedAction: "settlement:cancel",
      body,
      db,
    });
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);

    if (!isPartyByStoredAddress(row, auth.auth.signerKeyHash)) {
      return c.json(
        { error: "Signer is not the locker or beneficiary of this stream" },
        403,
      );
    }

    const from: SettlementStatus[] = ["requested", "offered"];
    const updated = db.transitionSettlement({
      id: row.id,
      network,
      from,
      to: "cancelled",
      nowMs: Date.now(),
    });
    if (!updated) {
      return c.json({ error: "Settlement state changed concurrently" }, 409);
    }
    return c.json({ settlement: serializeSettlement(db.getSettlement(row.id)!) });
  });

  // Public hand-off read (the counterparty needs the offer CBOR to co-sign).
  app.get("/api/settlements/:network/:id", (c) => {
    const resolvedNetwork = networkOf(c, config);
    if (!resolvedNetwork) return c.json({ error: "Unknown network" }, 404);
    const row = db.getSettlement(c.req.param("id"));
    if (!row || row.network !== resolvedNetwork.network) {
      return c.json({ error: "Settlement not found" }, 404);
    }
    return c.json({ settlement: serializeSettlement(row) });
  });
}
