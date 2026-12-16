/**
 * CIP-8 (`COSE_Sign1`) signature verification and authenticated signed-request
 * handling for the LiquiVest backend.
 *
 * A CIP-30 wallet `signData(address, payload)` returns `{ signature, key }`:
 * - `signature` is a CBOR `COSE_Sign1` over the payload bytes.
 * - `key` is a CBOR `COSE_Key` holding the Ed25519 public key (OKP, EdDSA).
 * The protected header binds the signature to the signer's raw address bytes.
 */
import { createPublicKey, verify as verifyEd25519 } from "node:crypto";

import { blake2b } from "@noble/hashes/blake2.js";
import cbor from "cbor";

import {
  DEFAULT_SIGNED_REQUEST_MAX_AGE_MS,
  parseSignedRequestMessage,
  verifySignedRequestPayload,
  type SignedRequestPayload,
} from "liquivest-off-chain";

import type { NetworkName } from "../config.js";
import type { LiquiVestDb } from "../db.js";

const { decodeFirstSync, encodeCanonical } = cbor;

export class Cip8Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Cip8Error";
  }
}

const ED25519_SPKI_PREFIX = Buffer.from(
  "302a300506032b6570032100",
  "hex",
);

const NONCE_PATTERN = /^[0-9a-f]{16,64}$/i;
const ALLOWED_ACTIONS = new Set([
  "settlement:request",
  "settlement:offer",
  "settlement:complete",
  "settlement:cancel",
  "demo:fund",
  "demo:stream",
  "demo:settle",
]);

export type VerifiedCip8 = {
  /** Blake2b-224 hash of the Ed25519 public key (hex, 56 chars). */
  signerKeyHash: string;
  /** Raw signer address bytes (hex). */
  addressHex: string;
  /** Raw signed payload bytes (hex). */
  payloadHex: string;
};

function hexToBytes(value: string, field: string): Buffer {
  const clean = value.trim().replace(/^0x/i, "");
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(clean)) {
    throw new Cip8Error(`${field} must be a non-empty even-length hex string`);
  }
  return Buffer.from(clean, "hex");
}

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function mapGet(map: unknown, key: number | string): unknown {
  if (map instanceof Map) return map.get(key);
  if (map && typeof map === "object") {
    return (map as Record<string, unknown>)[String(key)];
  }
  return undefined;
}

function isMapLike(value: unknown): boolean {
  return value instanceof Map || (!!value && typeof value === "object");
}

function decodeCoseKey(keyHex: string): Buffer {
  let decoded: unknown;
  try {
    decoded = decodeFirstSync(hexToBytes(keyHex, "key"));
  } catch (err) {
    if (err instanceof Cip8Error) throw err;
    throw new Cip8Error("COSE_Key could not be decoded");
  }
  if (!isMapLike(decoded)) throw new Cip8Error("COSE_Key is not a CBOR map");
  const kty = mapGet(decoded, 1);
  const alg = mapGet(decoded, 3);
  const crv = mapGet(decoded, -1);
  const x = mapGet(decoded, -2);
  if (Number(kty) !== 1 || Number(alg) !== -8 || Number(crv) !== 6) {
    throw new Cip8Error("COSE_Key is not an Ed25519/OKP key");
  }
  if (!Buffer.isBuffer(x) || x.length !== 32) {
    throw new Cip8Error("COSE_Key has an invalid public key");
  }
  return x;
}

/**
 * Verify a CIP-8 `COSE_Sign1` signature over a UTF-8 message.
 *
 * Rejects: wrong algorithm, missing address binding, address whose payment
 * credential does not match the public key, wrong network, payload mismatch
 * (including hashed payload mismatch), and invalid Ed25519 signatures.
 */
export function verifyCip8Signature(params: {
  signatureHex: string;
  keyHex: string;
  message: string;
  expectedNetworkId?: 0 | 1;
}): VerifiedCip8 {
  const publicKeyRaw = decodeCoseKey(params.keyHex);

  let cose: unknown;
  try {
    cose = decodeFirstSync(hexToBytes(params.signatureHex, "signature"));
  } catch (err) {
    if (err instanceof Cip8Error) throw err;
    throw new Cip8Error("COSE_Sign1 could not be decoded");
  }
  if (!Array.isArray(cose) || cose.length !== 4) {
    throw new Cip8Error("COSE_Sign1 must be a 4-element CBOR array");
  }
  const [protectedBytes, unprotected, payload, signature] = cose as [
    unknown,
    unknown,
    unknown,
    unknown,
  ];
  if (!Buffer.isBuffer(protectedBytes)) {
    throw new Cip8Error("COSE_Sign1 protected headers are not a byte string");
  }
  if (!isMapLike(unprotected)) {
    throw new Cip8Error("COSE_Sign1 unprotected headers are not a map");
  }
  if (!Buffer.isBuffer(payload)) {
    throw new Cip8Error("COSE_Sign1 payload is missing");
  }
  if (!Buffer.isBuffer(signature) || signature.length !== 64) {
    throw new Cip8Error("COSE_Sign1 signature is not 64 bytes");
  }

  let protectedHeaders: unknown;
  try {
    protectedHeaders = decodeFirstSync(protectedBytes);
  } catch {
    throw new Cip8Error("COSE_Sign1 protected headers could not be decoded");
  }
  if (!isMapLike(protectedHeaders)) {
    throw new Cip8Error("COSE_Sign1 protected headers are not a map");
  }
  if (Number(mapGet(protectedHeaders, 1)) !== -8) {
    throw new Cip8Error("COSE_Sign1 algorithm is not EdDSA (-8)");
  }

  const addressBytes = mapGet(protectedHeaders, "address");
  if (!Buffer.isBuffer(addressBytes) || addressBytes.length < 29) {
    throw new Cip8Error("COSE_Sign1 protected header has no valid address");
  }

  const messageBytes = Buffer.from(params.message, "utf8");
  const hashed = mapGet(unprotected, "hashed");
  if (hashed === true) {
    const digest = Buffer.from(blake2b(messageBytes, { dkLen: 28 }));
    if (!digest.equals(payload)) {
      throw new Cip8Error("COSE_Sign1 hashed payload does not match the message");
    }
  } else if (!messageBytes.equals(payload)) {
    throw new Cip8Error("COSE_Sign1 payload does not match the signed message");
  }

  const sigStructure = encodeCanonical([
    "Signature1",
    protectedBytes,
    Buffer.alloc(0),
    payload,
  ]) as Buffer;
  let valid = false;
  try {
    const publicKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, publicKeyRaw]),
      format: "der",
      type: "spki",
    });
    valid = verifyEd25519(null, sigStructure, publicKey, signature);
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new Cip8Error("COSE_Sign1 signature is invalid");
  }

  const pubKeyHash = Buffer.from(blake2b(publicKeyRaw, { dkLen: 28 }));
  const header = addressBytes[0]!;
  const addressType = header >> 4;
  const networkId = header & 0x0f;
  // Key-payment Shelley address types: base (0, 2), pointer (4), enterprise (6).
  if (addressType !== 0 && addressType !== 2 && addressType !== 4 && addressType !== 6) {
    throw new Cip8Error("COSE_Sign1 address is not a key-payment address");
  }
  const addressKeyHash = addressBytes.subarray(1, 29);
  if (!addressKeyHash.equals(pubKeyHash)) {
    throw new Cip8Error("COSE_Sign1 address does not match the signing key");
  }
  if (
    params.expectedNetworkId !== undefined &&
    networkId !== params.expectedNetworkId
  ) {
    throw new Cip8Error("COSE_Sign1 address is for another network");
  }

  return {
    signerKeyHash: bytesToHex(pubKeyHash),
    addressHex: bytesToHex(addressBytes),
    payloadHex: bytesToHex(payload),
  };
}

export type AuthenticatedRequest = {
  signerKeyHash: string;
  addressHex: string;
  payload: SignedRequestPayload;
};

export type AuthResult =
  | { ok: true; auth: AuthenticatedRequest }
  | { ok: false; status: 401 | 403; error: string };

/**
 * Verify the signed-request headers of a settlement call.
 *
 * Required headers (all hex):
 * - `x-liquivest-signature`: CIP-8 COSE_Sign1
 * - `x-liquivest-key`: CIP-8 COSE_Key
 * - `x-liquivest-message-hex`: UTF-8 signed-request message, hex encoded
 *
 * Checks action allow-list, route network, nonce shape, 5-minute freshness,
 * canonical body hash, CIP-8 signature/address binding, and single-use nonce
 * consumption in SQLite. Returns 401 for any authentication failure.
 */
export async function authenticateSignedRequest(params: {
  headers: Headers;
  network: NetworkName;
  networkId: 0 | 1;
  allowedAction: string;
  body: unknown;
  db: LiquiVestDb;
  nowMs?: number;
}): Promise<AuthResult> {
  const { headers, network, networkId, allowedAction, body, db } = params;
  const signatureHex = headers.get("x-liquivest-signature")?.trim() ?? "";
  const keyHex = headers.get("x-liquivest-key")?.trim() ?? "";
  const messageHex = headers.get("x-liquivest-message-hex")?.trim() ?? "";
  if (!signatureHex || !keyHex || !messageHex) {
    return { ok: false, status: 401, error: "Missing signed request headers" };
  }
  let message: string;
  try {
    message = hexToBytes(messageHex, "message").toString("utf8");
  } catch {
    return { ok: false, status: 401, error: "Invalid signed request message" };
  }

  let payload: SignedRequestPayload;
  try {
    payload = parseSignedRequestMessage(message);
  } catch (err) {
    return {
      ok: false,
      status: 401,
      error: err instanceof Error ? err.message : "Invalid signed request message",
    };
  }
  if (!ALLOWED_ACTIONS.has(allowedAction) || payload.action !== allowedAction) {
    return { ok: false, status: 401, error: "Signed request action is not allowed" };
  }
  if (payload.network !== network) {
    return { ok: false, status: 401, error: "Signed request network mismatch" };
  }
  if (!NONCE_PATTERN.test(payload.nonce)) {
    return { ok: false, status: 401, error: "Signed request nonce is malformed" };
  }

  const nowMs = params.nowMs ?? Date.now();
  try {
    await verifySignedRequestPayload({
      message,
      expectedAction: allowedAction,
      expectedNetwork: network,
      body,
      nowMs,
      maxAgeMs: DEFAULT_SIGNED_REQUEST_MAX_AGE_MS,
    });
  } catch (err) {
    return {
      ok: false,
      status: 401,
      error: err instanceof Error ? err.message : "Signed request is invalid",
    };
  }

  let verified: VerifiedCip8;
  try {
    verified = verifyCip8Signature({
      signatureHex,
      keyHex,
      message,
      expectedNetworkId: networkId,
    });
  } catch (err) {
    return {
      ok: false,
      status: 401,
      error: err instanceof Error ? err.message : "Invalid CIP-8 signature",
    };
  }

  const expiresAt =
    payload.timestamp + DEFAULT_SIGNED_REQUEST_MAX_AGE_MS + 60_000;
  const fresh = db.consumeNonce({
    network,
    signer: verified.signerKeyHash,
    nonce: payload.nonce,
    expiresAt,
    nowMs,
  });
  if (!fresh) {
    return { ok: false, status: 401, error: "Signed request nonce was already used" };
  }

  return {
    ok: true,
    auth: {
      signerKeyHash: verified.signerKeyHash,
      addressHex: verified.addressHex,
      payload,
    },
  };
}
