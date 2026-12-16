import { describe, expect, it } from "vitest";

import {
  buildSignedRequest,
  canonicalJson,
  generateNonce,
  parseSignedRequestMessage,
  sha256Hex,
  SignedRequestError,
  verifySignedRequestPayload,
} from "./signed-request.js";

describe("signed-request (LV-10)", () => {
  it("computes standard SHA-256 hex digest using Web Crypto", async () => {
    const hash = await sha256Hex("hello");
    expect(hash).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
  });

  it("serializes JSON deterministically regardless of key order", () => {
    const a = canonicalJson({ z: 1, a: { d: 4, c: 3 }, b: [2, 1] });
    const b = canonicalJson({ b: [2, 1], a: { c: 3, d: 4 }, z: 1 });
    expect(a).toBe(b);
  });

  it("builds, parses, and verifies a valid signed request envelope", async () => {
    const now = 1_700_000_000_000;
    const body = { streamRef: "aa".repeat(32) + "#0", settleAmount: "80000000" };
    const env = await buildSignedRequest({
      action: "settlement:offer",
      network: "preprod",
      body,
      timestamp: now,
      nonce: generateNonce(16),
    });

    expect(env.messageHex).toMatch(/^[0-9a-f]+$/);
    const parsed = parseSignedRequestMessage(env.message);
    expect(parsed).toEqual(env.payload);

    const verified = await verifySignedRequestPayload({
      message: env.message,
      expectedAction: "settlement:offer",
      expectedNetwork: "preprod",
      body: { settleAmount: "80000000", streamRef: "aa".repeat(32) + "#0" },
      nowMs: now + 30_000,
    });
    expect(verified.nonce).toBe(env.payload.nonce);
  });

  it("rejects tampered body payload", async () => {
    const now = 1_700_000_000_000;
    const env = await buildSignedRequest({
      action: "settlement:offer",
      network: "mainnet",
      body: { settleAmount: "80000000" },
      timestamp: now,
    });

    await expect(
      verifySignedRequestPayload({
        message: env.message,
        expectedAction: "settlement:offer",
        expectedNetwork: "mainnet",
        body: { settleAmount: "10000000" },
        nowMs: now + 1_000,
      }),
    ).rejects.toThrow(SignedRequestError);
  });

  it("rejects action mismatch, network mismatch, and expired timestamps", async () => {
    const now = 1_700_000_000_000;
    const env = await buildSignedRequest({
      action: "settlement:request",
      network: "preprod",
      body: { ok: true },
      timestamp: now,
    });

    await expect(
      verifySignedRequestPayload({
        message: env.message,
        expectedAction: "settlement:offer",
        expectedNetwork: "preprod",
        body: { ok: true },
        nowMs: now,
      }),
    ).rejects.toThrow(/action mismatch/i);

    await expect(
      verifySignedRequestPayload({
        message: env.message,
        expectedAction: "settlement:request",
        expectedNetwork: "mainnet",
        body: { ok: true },
        nowMs: now,
      }),
    ).rejects.toThrow(/network mismatch/i);

    await expect(
      verifySignedRequestPayload({
        message: env.message,
        expectedAction: "settlement:request",
        expectedNetwork: "preprod",
        body: { ok: true },
        nowMs: now + 6 * 60 * 1000,
      }),
    ).rejects.toThrow(/expired/i);
  });
});
