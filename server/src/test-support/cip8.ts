/**
 * Test fixtures for CIP-8 request signing and stream datum construction.
 * Excluded from the production build (see tsconfig.json).
 */
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";

import { blake2b } from "@noble/hashes/blake2.js";
import cbor from "cbor";
import { serializeData } from "@meshsdk/core";
import {
  buildAddressFromCredentials,
  buildSignedRequest,
  streamDatumToData,
  utf8ToHex,
  type StreamDatum,
} from "liquivest-off-chain";

import type { ChainAdapter, ChainSettings, ChainUtxo, OutRef } from "../chain.js";

const { encodeCanonical } = cbor;

export type TestIdentity = {
  privateKey: KeyObject;
  publicKeyRaw: Buffer;
  pubKeyHashHex: string;
  addressBytes: Buffer;
  address: string;
  keyHex: string;
};

export function keyAddress(keyHashHex: string, networkId: 0 | 1 = 0): string {
  return buildAddressFromCredentials(
    { kind: "key", hash: keyHashHex },
    null,
    networkId,
  );
}

export function scriptAddress(scriptHashHex: string, networkId: 0 | 1 = 0): string {
  return buildAddressFromCredentials(
    { kind: "script", hash: scriptHashHex },
    null,
    networkId,
  );
}

export function makeIdentity(networkId: 0 | 1 = 0): TestIdentity {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const publicKeyRaw = der.subarray(-32);
  const pubKeyHash = Buffer.from(blake2b(publicKeyRaw, { dkLen: 28 }));
  const pubKeyHashHex = pubKeyHash.toString("hex");
  const addressBytes = Buffer.concat([
    Buffer.from([0x60 | networkId]),
    pubKeyHash,
  ]);
  const keyMap = new Map<number, unknown>([
    [1, 1],
    [3, -8],
    [-1, 6],
    [-2, publicKeyRaw],
  ]);
  const keyHex = (encodeCanonical(keyMap) as Buffer).toString("hex");
  return {
    privateKey,
    publicKeyRaw,
    pubKeyHashHex,
    addressBytes,
    address: keyAddress(pubKeyHashHex, networkId),
    keyHex,
  };
}

export function signCoseMessage(
  identity: TestIdentity,
  message: string,
  addressBytes: Buffer = identity.addressBytes,
): string {
  const protectedMap = new Map<unknown, unknown>([
    [1, -8],
    ["address", addressBytes],
  ]);
  const protectedBytes = encodeCanonical(protectedMap) as Buffer;
  const payload = Buffer.from(message, "utf8");
  const sigStructure = encodeCanonical([
    "Signature1",
    protectedBytes,
    Buffer.alloc(0),
    payload,
  ]) as Buffer;
  const signature = cryptoSign(null, sigStructure, identity.privateKey);
  const cose = [protectedBytes, new Map(), payload, signature];
  return (encodeCanonical(cose) as Buffer).toString("hex");
}

export async function signedRequestHeaders(params: {
  identity: TestIdentity;
  action: string;
  network: string;
  body: unknown;
  timestamp?: number;
  nonce?: string;
}): Promise<{
  headers: Record<string, string>;
  envelope: Awaited<ReturnType<typeof buildSignedRequest>>;
}> {
  const envelope = await buildSignedRequest({
    action: params.action,
    network: params.network,
    body: params.body,
    timestamp: params.timestamp,
    nonce: params.nonce,
  });
  const signatureHex = signCoseMessage(params.identity, envelope.message);
  return {
    envelope,
    headers: {
      "content-type": "application/json",
      "x-liquivest-signature": signatureHex,
      "x-liquivest-key": params.identity.keyHex,
      "x-liquivest-message-hex": utf8ToHex(envelope.message),
    },
  };
}

export function makeStreamDatum(params: {
  locker: TestIdentity;
  beneficiary: TestIdentity;
  total?: bigint;
}): StreamDatum {
  const total = params.total ?? 10_000_000n;
  return {
    schedule: {
      beneficiary: { kind: "key", hash: params.beneficiary.pubKeyHashHex },
      locker: { kind: "key", hash: params.locker.pubKeyHashHex },
      vesting: [{ policyId: "", assetName: "", total }],
      startTime: 1_700_000_000_000,
      endTime: 1_800_000_000_000,
      recoveryTime: 1_800_000_000_000,
    },
    beneficiaryStake: null,
    revocable: true,
    buyout: null,
  };
}

export function streamDatumCbor(datum: StreamDatum): string {
  return serializeData(streamDatumToData(datum));
}

export function makeStreamUtxo(params: {
  txHash: string;
  outputIndex?: number;
  scriptHash: string;
  networkId?: 0 | 1;
  totalLovelace?: bigint;
  datum: StreamDatum;
}): ChainUtxo {
  return {
    input: {
      txHash: params.txHash,
      outputIndex: params.outputIndex ?? 0,
    },
    output: {
      address: scriptAddress(params.scriptHash, params.networkId ?? 0),
      amount: [
        {
          unit: "lovelace",
          quantity: String(params.totalLovelace ?? 10_000_000n),
        },
      ],
      plutusData: streamDatumCbor(params.datum),
    },
  };
}

export function makeFakeChain(params: {
  streams?: ChainUtxo[];
  settings: ChainSettings;
}): ChainAdapter & {
  calls: { resolve: OutRef[][]; streams: number; settings: number };
} {
  const calls = { resolve: [] as OutRef[][], streams: 0, settings: 0 };
  const streams = params.streams ?? [];
  return {
    calls,
    async resolveUtxos(_network, refs) {
      calls.resolve.push(refs);
      const wanted = new Set(
        refs.map((r) => `${r.txHash.toLowerCase()}#${r.outputIndex}`),
      );
      return streams.filter((u) =>
        wanted.has(`${u.input.txHash.toLowerCase()}#${u.input.outputIndex}`),
      );
    },
    async fetchStreams() {
      calls.streams += 1;
      return streams;
    },
    async fetchSettings() {
      calls.settings += 1;
      return params.settings;
    },
  };
}
