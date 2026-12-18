import { cst, deserializeAddress, deserializeDatum } from "@meshsdk/core";

import {
  buildAddressFromCredentials,
  computeFeeSplit,
  decodeStreamDatum,
  isAdaAsset,
  unitOf,
} from "./contract.js";

export type OutRef = {
  txHash: string;
  outputIndex: number;
};

export type ResolvedUtxo = {
  input: OutRef;
  output: {
    address: string;
    amount: { unit: string; quantity: string }[];
    plutusData?: string;
  };
};

export type ResolveUtxos = (refs: OutRef[]) => Promise<ResolvedUtxo[]>;

export class SettlementVerificationError extends Error {
  constructor(
    message: string,
    /** True when the chain provider was unreachable rather than the tx being malicious. */
    readonly unavailable = false,
  ) {
    super(message);
    this.name = "SettlementVerificationError";
  }
}

export type VerifySettlementParams = {
  /** Unsigned or partially-signed transaction CBOR hex. */
  txCbor: string;
  /** The agreed LiquiVest stream UTxO being settled. */
  streamUtxo: ResolvedUtxo;
  /** Agreed settlement amount in the stream's vesting asset (lovelace or token units). */
  settleAmount: bigint;
  /** Expected protocol fee collector bech32 address (from on-chain ProtocolSettings). */
  feeCollectorAddress: string;
  /** Protocol buyout/settlement fee in basis points (from on-chain ProtocolSettings). */
  buyoutFeeBps: number;
  /**
   * Role of the counterparty about to co-sign. Any input or collateral
   * belonging to this role's credential is strictly forbidden (anti-drain).
   */
  cosignerRole: "locker" | "beneficiary";
  /** Network ID (0 = testnet/preprod, 1 = mainnet) for reconstructing beneficiary address. */
  networkId: 0 | 1;
  /**
   * Full bech32 locker return address; exact-match required for locker savings.
   * The co-signing client must pass its own locker address. The server must
   * derive it from the on-chain datum (never trust the request body); this
   * verifier also rejects any lockerAddress whose payment credential does not
   * match `datum.schedule.locker`.
   */
  lockerAddress: string;
  /**
   * Optional script hashes allowed as 0-lovelace `withdraw-0` entries for
   * Native Script Multisig authorization. Any other withdrawal is rejected.
   */
  allowAuthorizedScriptWithdrawals?: string[];
  /** Chain resolver for all transaction inputs and collaterals. */
  resolve: ResolveUtxos;
};

export type VerifiedSettlement = {
  txHash: string;
  settleAmount: bigint;
  sellerNet: bigint;
  fee: bigint;
  lockerSavings: bigint;
  beneficiaryAddress: string;
  feeCollectorAddress: string;
  assetUnit: string;
};

const refKey = (r: OutRef) => `${r.txHash}#${r.outputIndex}`;

type PlutusOutRefJson = {
  constructor?: number | bigint;
  fields?: Array<{ bytes?: string; int?: number | bigint }>;
};

function matchesOwnRefDatum(datumCbor: string | undefined, expected: OutRef): boolean {
  if (!datumCbor) return false;
  try {
    const json = deserializeDatum<PlutusOutRefJson>(datumCbor);
    const idx =
      typeof json?.constructor === "number" || typeof json?.constructor === "bigint"
        ? Number(json.constructor)
        : -1;
    if (idx !== 0 || !json.fields || json.fields.length < 2) return false;
    const txHash = json.fields[0]?.bytes;
    const outputIndex =
      json.fields[1]?.int !== undefined ? Number(json.fields[1].int) : -1;
    return txHash === expected.txHash && outputIndex === expected.outputIndex;
  } catch {
    return false;
  }
}

function addressCreds(address: string): { key: string; script: string } {
  try {
    const info = deserializeAddress(address);
    return { key: info.pubKeyHash || "", script: info.scriptHash || "" };
  } catch {
    return { key: "", script: "" };
  }
}

function matchesCred(
  creds: { key: string; script: string },
  target: { kind: "key" | "script"; hash: string },
): boolean {
  return target.kind === "key"
    ? creds.key === target.hash
    : creds.script === target.hash;
}

function assetQuantityOfUtxo(utxo: ResolvedUtxo, unit: string): bigint {
  return utxo.output.amount
    .filter((a) => a.unit === unit)
    .reduce((sum, a) => sum + BigInt(a.quantity), 0n);
}

/**
 * Cryptographically inspects a `MutualEarlySettle` transaction CBOR against
 * chain-resolved UTxOs before the counterparty co-signs (or before the server
 * stores it).
 *
 * Refuses:
 * - Any certificates, mints/burns, governance votes, governance proposals, or
 *   unauthorized withdrawals.
 * - Spending any script input other than the agreed `streamUtxo`.
 * - Spending or pledging as collateral ANY UTxO belonging to the co-signing
 *   counterparty (anti-drain).
 * - Underpaying `sellerNet` to the full `beneficiary_address` (tagged with
 *   `InlineDatum(own_ref)`), underpaying `fee` to `feeCollectorAddress` (tagged
 *   with `InlineDatum(own_ref)`), or diverting the discount savings away from
 *   `locker`.
 */
export async function verifySettlementTx(
  params: VerifySettlementParams,
): Promise<VerifiedSettlement> {
  if (!params.streamUtxo.output.plutusData) {
    throw new SettlementVerificationError("Stream UTxO has no inline datum");
  }
  const datum = decodeStreamDatum(params.streamUtxo.output.plutusData);
  const vestingAsset = datum.schedule.vesting[0];
  if (!vestingAsset) {
    throw new SettlementVerificationError("StreamDatum has no vesting asset");
  }

  // The locker return address must belong to the locker credential in the
  // on-chain datum; otherwise savings could be routed to an attacker address.
  const lockerAddressCreds = addressCreds(params.lockerAddress);
  if (
    (!lockerAddressCreds.key && !lockerAddressCreds.script) ||
    !matchesCred(lockerAddressCreds, datum.schedule.locker)
  ) {
    throw new SettlementVerificationError(
      "lockerAddress does not belong to the stream locker",
    );
  }

  const isAda = isAdaAsset(vestingAsset.policyId, vestingAsset.assetName);
  const assetUnit = unitOf(vestingAsset.policyId, vestingAsset.assetName);
  const lockedQty = assetQuantityOfUtxo(params.streamUtxo, assetUnit);

  if (params.settleAmount <= 0n || params.settleAmount > lockedQty) {
    throw new SettlementVerificationError(
      `Invalid settleAmount (${params.settleAmount}) for locked quantity (${lockedQty})`,
    );
  }

  let parsedTx: cst.Transaction;
  try {
    parsedTx = cst.Transaction.fromCbor(cst.TxCBOR(params.txCbor));
  } catch {
    throw new SettlementVerificationError("Transaction CBOR could not be decoded");
  }

  const txHash = String(parsedTx.getId());
  const body = parsedTx.body();
  const core = body.toCore() as unknown as Record<string, unknown>;

  const hasField = (key: string): boolean => {
    const v = core[key];
    if (v === undefined || v === null) return false;
    if (Array.isArray(v)) return v.length > 0;
    if (v instanceof Map) return v.size > 0;
    return true;
  };

  if (hasField("certificates")) {
    throw new SettlementVerificationError(
      "Transaction contains certificates (forbidden: could deregister or redelegate stake)",
    );
  }
  if (hasField("mint")) {
    throw new SettlementVerificationError(
      "Transaction mints or burns tokens (forbidden in MutualEarlySettle)",
    );
  }
  if (hasField("votingProcedures")) {
    throw new SettlementVerificationError(
      "Transaction contains governance votes (forbidden in MutualEarlySettle)",
    );
  }
  if (hasField("proposalProcedures") || hasField("update")) {
    throw new SettlementVerificationError(
      "Transaction contains governance proposals (forbidden in MutualEarlySettle)",
    );
  }

  // Withdrawals: forbidden unless explicitly whitelisted 0-lovelace script withdraw-0.
  const withdrawals = core.withdrawals as
    | Array<{ stakeAddress: string; quantity: bigint }>
    | Map<string, bigint>
    | undefined;
  const allowedWithdrawScripts = new Set(params.allowAuthorizedScriptWithdrawals ?? []);
  if (withdrawals) {
    const entries: Array<[string, bigint]> =
      withdrawals instanceof Map
        ? [...withdrawals.entries()]
        : Array.isArray(withdrawals)
          ? withdrawals.map((w) => [String(w.stakeAddress), BigInt(w.quantity)])
          : [];
    for (const [rewardAddr, qty] of entries) {
      if (qty !== 0n) {
        throw new SettlementVerificationError(
          "Transaction contains a non-zero reward withdrawal (forbidden)",
        );
      }
      const creds = addressCreds(rewardAddr);
      if (!creds.script || !allowedWithdrawScripts.has(creds.script)) {
        throw new SettlementVerificationError(
          `Transaction contains an unauthorized withdrawal for ${rewardAddr}`,
        );
      }
    }
  }

  const rawInputs = (core.inputs ?? []) as Array<{ txId: string; index: number }>;
  const rawCollaterals = (core.collaterals ?? []) as Array<{ txId: string; index: number }>;
  const toRef = (i: { txId: string; index: number }): OutRef => ({
    txHash: String(i.txId),
    outputIndex: Number(i.index),
  });
  const inputs = rawInputs.map(toRef);
  const collaterals = rawCollaterals.map(toRef);

  const wanted = [
    ...new Map([...inputs, ...collaterals].map((r) => [refKey(r), r])).values(),
  ];

  let resolvedList: ResolvedUtxo[];
  try {
    resolvedList = await params.resolve(wanted);
  } catch (err) {
    throw new SettlementVerificationError(
      `Failed to resolve transaction inputs from chain: ${err instanceof Error ? err.message : String(err)}`,
      true,
    );
  }
  const byRef = new Map(resolvedList.map((u) => [refKey(u.input), u]));
  const getResolved = (r: OutRef): ResolvedUtxo => {
    const u = byRef.get(refKey(r));
    if (!u) {
      throw new SettlementVerificationError(
        `Transaction references UTxO ${refKey(r)} which could not be resolved on chain`,
      );
    }
    return u;
  };

  const cosignerCred =
    params.cosignerRole === "locker"
      ? datum.schedule.locker
      : datum.schedule.beneficiary;
  const expectedStreamKey = refKey(params.streamUtxo.input);
  let spendsAgreedStream = false;

  for (const ref of inputs) {
    const u = getResolved(ref);
    if (refKey(ref) === expectedStreamKey) {
      spendsAgreedStream = true;
      continue;
    }
    const creds = addressCreds(u.output.address);
    if (creds.script !== "") {
      throw new SettlementVerificationError(
        `Transaction spends an unexpected script input (${refKey(ref)})`,
      );
    }
    if (matchesCred(creds, cosignerCred)) {
      throw new SettlementVerificationError(
        `Transaction attempts to spend a UTxO (${refKey(ref)}) belonging to the co-signer (${params.cosignerRole})`,
      );
    }
  }

  if (!spendsAgreedStream) {
    throw new SettlementVerificationError(
      `Transaction does not spend the agreed stream UTxO (${expectedStreamKey})`,
    );
  }

  for (const ref of collaterals) {
    const u = getResolved(ref);
    const creds = addressCreds(u.output.address);
    if (matchesCred(creds, cosignerCred)) {
      throw new SettlementVerificationError(
        `Transaction pledges a UTxO (${refKey(ref)}) belonging to the co-signer (${params.cosignerRole}) as collateral`,
      );
    }
  }

  // Output accounting checks
  const { fee, sellerNet } = computeFeeSplit(
    params.settleAmount,
    isAda,
    params.buyoutFeeBps,
  );
  const lockerSavings = lockedQty - params.settleAmount;
  const STREAM_SCRIPT_HASH_FROM_DATUM =
    addressCreds(params.streamUtxo.output.address).script || "";
  const beneficiaryAddress = buildAddressFromCredentials(
    datum.schedule.beneficiary,
    datum.beneficiaryStake,
    params.networkId,
  );

  // Redeemer: the stream input must be spent with exactly Constr 9 [settleAmount].
  let witnessSet: cst.TransactionWitnessSet;
  try {
    witnessSet = parsedTx.witnessSet();
  } catch {
    throw new SettlementVerificationError("Transaction redeemers could not be decoded");
  }
  let redeemers: Array<{
    purpose?: unknown;
    index?: number | bigint;
    data?: { constructor?: number | bigint | string; fields?: { items?: unknown[] } };
  }>;
  try {
    redeemers = (witnessSet.redeemers()?.toCore() ?? []) as typeof redeemers;
  } catch {
    throw new SettlementVerificationError("Transaction redeemers could not be decoded");
  }
  // Redeemer indices follow the ledger's lexicographic order of inputs
  // (txId bytes, then output index), not the raw transaction CBOR order.
  const sortedInputs = [...inputs].sort((a, b) => {
    const ha = a.txHash.toLowerCase();
    const hb = b.txHash.toLowerCase();
    if (ha < hb) return -1;
    if (ha > hb) return 1;
    return a.outputIndex - b.outputIndex;
  });
  const expectedStreamKeyLower = expectedStreamKey.toLowerCase();
  const streamInputIndex = sortedInputs.findIndex(
    (r) => refKey(r).toLowerCase() === expectedStreamKeyLower,
  );
  if (streamInputIndex < 0) {
    throw new SettlementVerificationError(
      "Stream UTxO was not found in the sorted transaction inputs",
    );
  }
  // Only spend redeemers count; a withdrawal/mint redeemer at the same index
  // must never be accepted as the stream redeemer.
  const streamRedeemers = redeemers.filter(
    (r) =>
      String(r.purpose ?? "").toLowerCase() === "spend" &&
      Number(r.index ?? -1) === streamInputIndex,
  );
  if (streamRedeemers.length !== 1) {
    throw new SettlementVerificationError(
      "Transaction must have exactly one spend redeemer for the stream input",
    );
  }
  const streamRedeemer = streamRedeemers[0];
  if (String(streamRedeemer?.data?.constructor) !== "9") {
    throw new SettlementVerificationError(
      "Transaction redeemer is not Constr 9 with the agreed settleAmount",
    );
  }
  const streamRedeemerData = streamRedeemer?.data;
  const redeemerField = streamRedeemerData?.fields?.items?.[0] as
    | bigint
    | number
    | { cbor?: string; int?: number | bigint }
    | undefined;
  let redeemerAmount: bigint | undefined;
  if (typeof redeemerField === "bigint" || typeof redeemerField === "number") {
    redeemerAmount = BigInt(redeemerField);
  } else if (redeemerField) {
    try {
      const core = cst.PlutusData.fromCbor(cst.HexBlob(redeemerField.cbor ?? "")).toCore() as unknown as {
        int?: number | bigint;
      };
      if (core.int !== undefined) redeemerAmount = BigInt(core.int);
    } catch {
      redeemerAmount = undefined;
    }
  }
  if (
    !streamRedeemer ||
    redeemerAmount === undefined ||
    redeemerAmount !== params.settleAmount
  ) {
    throw new SettlementVerificationError(
      "Transaction redeemer is not Constr 9 with the agreed settleAmount",
    );
  }

  const outputs = body.outputs().map((o) => {
    const val = o.amount().toCore();
    const assets = new Map<string, bigint>();
    for (const [u, q] of val.assets ?? []) {
      assets.set(String(u), q);
    }
    const address = o.address().toBech32();
    const creds = addressCreds(address);
    let hasReferenceScript = false;
    try {
      hasReferenceScript = o.scriptRef() !== undefined;
    } catch {
      hasReferenceScript = false;
    }
    return {
      address,
      paymentScriptHash: creds.script,
      coin: val.coins,
      assets,
      inlineDatum: o.datum()?.asInlineData()?.toCbor(),
      hasReferenceScript,
    };
  });

  const outputAssetQty = (o: (typeof outputs)[number]) =>
    isAda ? o.coin : (o.assets.get(assetUnit) ?? 0n);

  for (const o of outputs) {
    if (o.paymentScriptHash === STREAM_SCRIPT_HASH_FROM_DATUM) {
      throw new SettlementVerificationError(
        "Transaction sends a continuation output back to the stream script",
      );
    }
  }

  if (beneficiaryAddress === params.feeCollectorAddress) {
    const combinedPaid = outputs
      .filter(
        (o) =>
          o.address === beneficiaryAddress &&
          matchesOwnRefDatum(o.inlineDatum, params.streamUtxo.input),
      )
      .reduce((sum, o) => sum + outputAssetQty(o), 0n);
    if (combinedPaid < sellerNet + fee) {
      throw new SettlementVerificationError(
        `Beneficiary/fee output underpays: expected >= ${sellerNet + fee}, got ${combinedPaid}`,
      );
    }
  } else {
    const sellerPaid = outputs
      .filter(
        (o) =>
          o.address === beneficiaryAddress &&
          matchesOwnRefDatum(o.inlineDatum, params.streamUtxo.input),
      )
      .reduce((sum, o) => sum + outputAssetQty(o), 0n);
    if (sellerPaid < sellerNet) {
      throw new SettlementVerificationError(
        `Beneficiary payout underpays sellerNet: expected >= ${sellerNet}, got ${sellerPaid}`,
      );
    }

    if (fee > 0n) {
      const feePaid = outputs
        .filter(
          (o) =>
            o.address === params.feeCollectorAddress &&
            matchesOwnRefDatum(o.inlineDatum, params.streamUtxo.input),
        )
        .reduce((sum, o) => sum + outputAssetQty(o), 0n);
      if (feePaid < fee) {
        throw new SettlementVerificationError(
          `Protocol fee output underpays fee: expected >= ${fee}, got ${feePaid}`,
        );
      }
    }
  }

  if (lockerSavings > 0n) {
    if (params.cosignerRole === "locker") {
      // Full-address exact match: paying locker's payment key with an attacker's
      // stake credential is not acceptable.
      const mismatched = outputs.filter(
        (o) =>
          o.address !== params.lockerAddress &&
          matchesCred(addressCreds(o.address), datum.schedule.locker) &&
          outputAssetQty(o) > 0n,
      );
      if (mismatched.length > 0) {
        throw new SettlementVerificationError(
          "Rejected locker savings address: does not exactly match lockerAddress",
        );
      }
    } else {
      // Beneficiary is building; any locker-credential output that is not the
      // explicit lockerAddress is a diversion, even if amount is small.
      const mismatched = outputs.filter(
        (o) =>
          o.address !== params.lockerAddress &&
          matchesCred(addressCreds(o.address), datum.schedule.locker),
      );
      if (mismatched.length > 0) {
        throw new SettlementVerificationError(
          "Rejected locker savings address: expected lockerAddress",
        );
      }
    }

    // Savings count only when the output is tagged with the stream OutputReference
    // and carries no reference script, matching on-chain `expect_locker_savings`.
    const lockerReceived = outputs
      .filter(
        (o) =>
          o.address === params.lockerAddress &&
          matchesOwnRefDatum(o.inlineDatum, params.streamUtxo.input) &&
          !o.hasReferenceScript,
      )
      .reduce((sum, o) => sum + outputAssetQty(o), 0n);

    // Mirror on-chain overlap: when fee collector shares the locker payment credential,
    // the tagged fee payout is not counted as savings.
    const feeCollectorCreds = addressCreds(params.feeCollectorAddress);
    const overlap = matchesCred(feeCollectorCreds, datum.schedule.locker) ? fee : 0n;
    const effectiveLockerSavings = lockerReceived - overlap;

    // When the locker is the tx builder (cosignerRole === "beneficiary") and the
    // stream is in ADA, network fee is legitimately deducted from the locker's change.
    // This allowance only applies to outputs that already satisfy the on-chain tag rule.
    const txFee = BigInt(body.fee());
    const adjustedLockerSavings =
      isAda && params.cosignerRole === "beneficiary"
        ? effectiveLockerSavings + txFee
        : effectiveLockerSavings;

    if (adjustedLockerSavings < lockerSavings) {
      throw new SettlementVerificationError(
        `Rejected locker savings: expected >= ${lockerSavings}, got ${adjustedLockerSavings}`,
      );
    }
  }

  return {
    txHash,
    settleAmount: params.settleAmount,
    sellerNet,
    fee,
    lockerSavings,
    beneficiaryAddress,
    feeCollectorAddress: params.feeCollectorAddress,
    assetUnit,
  };
}
