/**
 * Browser-safe and Node 22+ safe canonical CIP-8 signed request utilities.
 * Uses only Web Crypto (`globalThis.crypto.subtle` and `getRandomValues`) so it
 * can be imported from both browser frontends and Node backends.
 */

export const DEFAULT_SIGNED_REQUEST_MAX_AGE_MS = 5 * 60 * 1000; // 5 minutes

export class SignedRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignedRequestError";
  }
}

export type SignedRequestPayload = {
  action: string;
  network: string;
  timestamp: number;
  nonce: string;
  bodyHash: string;
};

export type SignedRequestEnvelope = {
  payload: SignedRequestPayload;
  /** Canonical UTF-8 message string to be signed. */
  message: string;
  /** UTF-8 hex encoding of `message`, ready for CIP-30 `wallet.signData`. */
  messageHex: string;
};

const HEADER_LINE = "LiquiVest Signed Request";

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

/** Encode a UTF-8 string to lowercase hex (browser + Node safe). */
export function utf8ToHex(text: string): string {
  return bytesToHex(new TextEncoder().encode(text));
}

/**
 * Deterministic JSON serialization with recursively sorted object keys so that
 * client and server always hash identical byte sequences.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** Compute lowercase hex SHA-256 digest using Web Crypto `crypto.subtle`. */
export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes =
    typeof data === "string" ? new TextEncoder().encode(data) : data;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new SignedRequestError("Web Crypto API (crypto.subtle) is unavailable");
  }
  const digest = await subtle.digest(
    "SHA-256",
    bytes as unknown as ArrayBuffer,
  );
  return bytesToHex(new Uint8Array(digest));
}

/** Generate a cryptographically random hex nonce using Web Crypto. */
export function generateNonce(byteLength = 16): string {
  if (!Number.isInteger(byteLength) || byteLength < 8 || byteLength > 64) {
    throw new SignedRequestError("Nonce byteLength must be an integer between 8 and 64");
  }
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

/** Format a `SignedRequestPayload` into its canonical multi-line message. */
export function formatSignedRequestMessage(payload: SignedRequestPayload): string {
  return [
    HEADER_LINE,
    `action:${payload.action}`,
    `network:${payload.network}`,
    `timestamp:${payload.timestamp}`,
    `nonce:${payload.nonce}`,
    `body_sha256:${payload.bodyHash}`,
  ].join("\n");
}

/** Parse a canonical signed-request message back into its structured fields. */
export function parseSignedRequestMessage(message: string): SignedRequestPayload {
  const lines = message.split("\n");
  if (lines.length !== 6 || lines[0] !== HEADER_LINE) {
    throw new SignedRequestError("Invalid signed request message format");
  }
  const fields = new Map<string, string>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const sep = line.indexOf(":");
    if (sep <= 0) {
      throw new SignedRequestError(`Malformed signed request line: ${line}`);
    }
    fields.set(line.slice(0, sep), line.slice(sep + 1));
  }

  const action = fields.get("action") ?? "";
  const network = fields.get("network") ?? "";
  const timestampRaw = fields.get("timestamp") ?? "";
  const nonce = fields.get("nonce") ?? "";
  const bodyHash = fields.get("body_sha256") ?? "";

  if (!action || !network || !nonce || !/^[0-9a-f]{64}$/.test(bodyHash)) {
    throw new SignedRequestError("Signed request message is missing required fields");
  }
  if (!/^\d+$/.test(timestampRaw)) {
    throw new SignedRequestError("Signed request timestamp must be an integer");
  }
  const timestamp = Number(timestampRaw);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new SignedRequestError("Signed request timestamp is out of range");
  }

  return { action, network, timestamp, nonce, bodyHash };
}

/**
 * Build a canonical CIP-8 signed request envelope binding `action`, `network`,
 * `timestamp`, `nonce`, and `sha256(body)`.
 */
export async function buildSignedRequest(params: {
  action: string;
  network: string;
  body?: unknown;
  timestamp?: number;
  nonce?: string;
}): Promise<SignedRequestEnvelope> {
  const action = params.action.trim();
  const network = params.network.trim();
  if (!action || action.includes("\n")) {
    throw new SignedRequestError("action must be a non-empty single-line string");
  }
  if (!network || network.includes("\n")) {
    throw new SignedRequestError("network must be a non-empty single-line string");
  }
  const timestamp = params.timestamp ?? Date.now();
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new SignedRequestError("timestamp must be a positive integer (ms)");
  }
  const nonce = (params.nonce ?? generateNonce()).trim();
  if (!nonce || nonce.includes("\n")) {
    throw new SignedRequestError("nonce must be a non-empty single-line string");
  }

  const serializedBody =
    typeof params.body === "string"
      ? params.body
      : canonicalJson(params.body ?? {});
  const bodyHash = await sha256Hex(serializedBody);

  const payload: SignedRequestPayload = {
    action,
    network,
    timestamp,
    nonce,
    bodyHash,
  };
  const message = formatSignedRequestMessage(payload);
  return {
    payload,
    message,
    messageHex: utf8ToHex(message),
  };
}

/**
 * Verify a canonical signed request message against the expected `action`,
 * `network`, `body` hash, and freshness window (`maxAgeMs`, default 5 min).
 */
export async function verifySignedRequestPayload(params: {
  message: string;
  expectedAction: string;
  expectedNetwork: string;
  body?: unknown;
  nowMs?: number;
  maxAgeMs?: number;
}): Promise<SignedRequestPayload> {
  const payload = parseSignedRequestMessage(params.message);
  if (payload.action !== params.expectedAction) {
    throw new SignedRequestError(
      `Signed request action mismatch: expected "${params.expectedAction}", got "${payload.action}"`,
    );
  }
  if (payload.network !== params.expectedNetwork) {
    throw new SignedRequestError(
      `Signed request network mismatch: expected "${params.expectedNetwork}", got "${payload.network}"`,
    );
  }
  const nowMs = params.nowMs ?? Date.now();
  const maxAgeMs = params.maxAgeMs ?? DEFAULT_SIGNED_REQUEST_MAX_AGE_MS;
  if (Math.abs(nowMs - payload.timestamp) > maxAgeMs) {
    throw new SignedRequestError(
      `Signed request expired or clock skewed beyond ${maxAgeMs}ms`,
    );
  }
  const serializedBody =
    typeof params.body === "string"
      ? params.body
      : canonicalJson(params.body ?? {});
  const expectedHash = await sha256Hex(serializedBody);
  if (payload.bodyHash !== expectedHash) {
    throw new SignedRequestError("Signed request body hash does not match payload");
  }
  return payload;
}
