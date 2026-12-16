import { describe, expect, it } from "vitest";

import { openDatabase } from "../db.js";
import {
  makeIdentity,
  signCoseMessage,
  signedRequestHeaders,
  type TestIdentity,
} from "../test-support/cip8.js";
import { Cip8Error, authenticateSignedRequest, verifyCip8Signature } from "./cip8.js";

function headersRecord(record: Record<string, string>): Headers {
  const headers = new Headers();
  for (const [k, v] of Object.entries(record)) headers.set(k, v);
  return headers;
}

describe("verifyCip8Signature", () => {
  it("verifies a valid COSE_Sign1 signature and returns the signer key hash", () => {
    const identity = makeIdentity(0);
    const message = "LiquiVest Signed Request\nhello";
    const signatureHex = signCoseMessage(identity, message);
    const result = verifyCip8Signature({
      signatureHex,
      keyHex: identity.keyHex,
      message,
      expectedNetworkId: 0,
    });
    expect(result.signerKeyHash).toBe(identity.pubKeyHashHex);
    expect(result.addressHex).toBe(identity.addressBytes.toString("hex"));
  });

  it("rejects a tampered message", () => {
    const identity = makeIdentity(0);
    const signatureHex = signCoseMessage(identity, "message-a");
    expect(() =>
      verifyCip8Signature({
        signatureHex,
        keyHex: identity.keyHex,
        message: "message-b",
      }),
    ).toThrow(Cip8Error);
  });

  it("rejects a signature checked with another key", () => {
    const signer = makeIdentity(0);
    const other = makeIdentity(0);
    const signatureHex = signCoseMessage(signer, "hello");
    expect(() =>
      verifyCip8Signature({
        signatureHex,
        keyHex: other.keyHex,
        message: "hello",
      }),
    ).toThrow(/signature|address/i);
  });

  it("rejects a protected address that does not match the signing key", () => {
    const signer = makeIdentity(0);
    const other = makeIdentity(0);
    const signatureHex = signCoseMessage(signer, "hello", other.addressBytes);
    expect(() =>
      verifyCip8Signature({
        signatureHex,
        keyHex: signer.keyHex,
        message: "hello",
      }),
    ).toThrow(/address does not match/);
  });

  it("rejects an address from another network", () => {
    const signer = makeIdentity(1);
    const signatureHex = signCoseMessage(signer, "hello");
    expect(() =>
      verifyCip8Signature({
        signatureHex,
        keyHex: signer.keyHex,
        message: "hello",
        expectedNetworkId: 0,
      }),
    ).toThrow(/network/);
  });

  it("rejects malformed hex", () => {
    expect(() =>
      verifyCip8Signature({ signatureHex: "zz", keyHex: "00", message: "x" }),
    ).toThrow(Cip8Error);
  });
});

describe("authenticateSignedRequest", () => {
  it("accepts a fresh request and consumes the nonce once", async () => {
    const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    try {
      const identity = makeIdentity(0);
      const body = { streamRef: { txHash: "a".repeat(64), outputIndex: 0 } };
      const { headers } = await signedRequestHeaders({
        identity,
        action: "settlement:request",
        network: "preprod",
        body,
      });
      const first = await authenticateSignedRequest({
        headers: headersRecord(headers),
        network: "preprod",
        networkId: 0,
        allowedAction: "settlement:request",
        body,
        db,
      });
      expect(first.ok).toBe(true);
      if (first.ok) expect(first.auth.signerKeyHash).toBe(identity.pubKeyHashHex);

      const replay = await authenticateSignedRequest({
        headers: headersRecord(headers),
        network: "preprod",
        networkId: 0,
        allowedAction: "settlement:request",
        body,
        db,
      });
      expect(replay).toEqual({
        ok: false,
        status: 401,
        error: "Signed request nonce was already used",
      });
    } finally {
      db.close();
    }
  });

  it("rejects a tampered body", async () => {
    const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    try {
      const identity = makeIdentity(0);
      const body = { settleAmount: "1000000" };
      const { headers } = await signedRequestHeaders({
        identity,
        action: "settlement:request",
        network: "preprod",
        body,
      });
      const result = await authenticateSignedRequest({
        headers: headersRecord(headers),
        network: "preprod",
        networkId: 0,
        allowedAction: "settlement:request",
        body: { settleAmount: "9000000" },
        db,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.status).toBe(401);
    } finally {
      db.close();
    }
  });

  it("rejects an expired timestamp", async () => {
    const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    try {
      const identity = makeIdentity(0);
      const body = {};
      const { headers } = await signedRequestHeaders({
        identity,
        action: "settlement:cancel",
        network: "preprod",
        body,
        timestamp: Date.now() - 6 * 60 * 1000,
      });
      const result = await authenticateSignedRequest({
        headers: headersRecord(headers),
        network: "preprod",
        networkId: 0,
        allowedAction: "settlement:cancel",
        body,
        db,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.status).toBe(401);
    } finally {
      db.close();
    }
  });

  it("rejects a wrong network, wrong action and missing headers", async () => {
    const db = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    try {
      const identity: TestIdentity = makeIdentity(0);
      const body = {};
      const { headers } = await signedRequestHeaders({
        identity,
        action: "settlement:request",
        network: "mainnet",
        body,
      });
      const wrongNetwork = await authenticateSignedRequest({
        headers: headersRecord(headers),
        network: "preprod",
        networkId: 0,
        allowedAction: "settlement:request",
        body,
        db,
      });
      expect(wrongNetwork.ok).toBe(false);
      if (!wrongNetwork.ok) expect(wrongNetwork.status).toBe(401);

      const wrongAction = await authenticateSignedRequest({
        headers: headersRecord(headers),
        network: "mainnet",
        networkId: 1,
        allowedAction: "settlement:offer",
        body,
        db,
      });
      expect(wrongAction.ok).toBe(false);
      if (!wrongAction.ok) expect(wrongAction.status).toBe(401);

      const missing = await authenticateSignedRequest({
        headers: new Headers(),
        network: "preprod",
        networkId: 0,
        allowedAction: "settlement:request",
        body,
        db,
      });
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.status).toBe(401);
    } finally {
      db.close();
    }
  });
});
