import { describe, expect, it } from "vitest";
import {
  cst,
  mConStr,
  mOutputReference,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
  serializeData,
  serializeRewardAddress,
} from "@meshsdk/core";

import {
  computeFeeSplit,
  type StreamDatum,
  streamDatumToData,
} from "./contract.js";
import {
  type OutRef,
  type ResolvedUtxo,
  SettlementVerificationError,
  verifySettlementTx,
} from "./verify-settlement.js";

const LOCKER_PKH = "11".repeat(28);
const LOCKER_STAKE = "22".repeat(28);
const BENEFICIARY_PKH = "33".repeat(28);
const BENEFICIARY_STAKE = "44".repeat(28);
const FEE_PKH = "55".repeat(28);
const ATTACKER_PKH = "66".repeat(28);
const STREAM_SCRIPT_HASH = "77".repeat(28);
const OTHER_SCRIPT_HASH = "88".repeat(28);
const TUSDM_POLICY = "99".repeat(28);
const TUSDM_NAME = "745553444d"; // "tUSDM"
const TUSDM_UNIT = `${TUSDM_POLICY}${TUSDM_NAME}`;

const LOCKER_ADDR = serializeAddressObj(pubKeyAddress(LOCKER_PKH, LOCKER_STAKE), 0);
const BENEFICIARY_ADDR = serializeAddressObj(
  pubKeyAddress(BENEFICIARY_PKH, BENEFICIARY_STAKE),
  0,
);
const FEE_ADDR = serializeAddressObj(pubKeyAddress(FEE_PKH), 0);
const ATTACKER_ADDR = serializeAddressObj(pubKeyAddress(ATTACKER_PKH), 0);
const STREAM_ADDR = serializeAddressObj(
  scriptAddress(STREAM_SCRIPT_HASH, LOCKER_STAKE),
  0,
);
const OTHER_SCRIPT_ADDR = serializeAddressObj(scriptAddress(OTHER_SCRIPT_HASH), 0);

const STREAM_REF: OutRef = { txHash: "aa".repeat(32), outputIndex: 0 };
const LOCKER_FEE_REF: OutRef = { txHash: "bb".repeat(32), outputIndex: 1 };
const LOCKER_COLLAT_REF: OutRef = { txHash: "bb".repeat(32), outputIndex: 2 };
const BENEFICIARY_UTXO_REF: OutRef = { txHash: "cc".repeat(32), outputIndex: 0 };
const BENEFICIARY_COLLAT_REF: OutRef = { txHash: "cc".repeat(32), outputIndex: 1 };
const OTHER_SCRIPT_REF: OutRef = { txHash: "dd".repeat(32), outputIndex: 0 };
const EARLY_KEY_REF: OutRef = { txHash: "00".repeat(32), outputIndex: 0 };

const OWN_REF_CBOR = serializeData(
  mOutputReference(STREAM_REF.txHash, STREAM_REF.outputIndex),
);
const OTHER_OWN_REF_CBOR = serializeData(
  mOutputReference(LOCKER_FEE_REF.txHash, LOCKER_FEE_REF.outputIndex),
);

function makeStreamUtxo(opts: {
  isAda: boolean;
  total: bigint;
}): ResolvedUtxo {
  const datum: StreamDatum = {
    schedule: {
      beneficiary: { kind: "key", hash: BENEFICIARY_PKH },
      locker: { kind: "key", hash: LOCKER_PKH },
      vesting: [
        {
          policyId: opts.isAda ? "" : TUSDM_POLICY,
          assetName: opts.isAda ? "" : TUSDM_NAME,
          total: opts.total,
        },
      ],
      startTime: 1_700_000_000_000,
      endTime: 1_800_000_000_000,
      recoveryTime: 1_900_000_000_000,
    },
    beneficiaryStake: { kind: "key", hash: BENEFICIARY_STAKE },
    revocable: false,
    buyout: null,
  };

  return {
    input: STREAM_REF,
    output: {
      address: STREAM_ADDR,
      amount: opts.isAda
        ? [{ unit: "lovelace", quantity: opts.total.toString() }]
        : [
            { unit: "lovelace", quantity: "2000000" },
            { unit: TUSDM_UNIT, quantity: opts.total.toString() },
          ],
      plutusData: serializeData(streamDatumToData(datum)),
    },
  };
}

type TxOutputSpec = {
  address: string;
  coin: bigint;
  assets?: Map<string, bigint>;
  inlineDatumCbor?: string;
  referenceScript?: unknown;
};

function plutusV3ReferenceScript(): unknown {
  return cst.Script.newPlutusV3Script(
    new cst.PlutusV3Script(cst.HexBlob("00")),
  ).toCore();
}

function buildRawTxCbor(spec: {
  inputs: OutRef[];
  collaterals?: OutRef[];
  outputs: TxOutputSpec[];
  fee?: bigint;
  certificates?: unknown[];
  withdrawals?: Array<{ stakeAddress: string; quantity: bigint }>;
  mint?: Map<string, bigint>;
  votingProcedures?: unknown[];
  redeemers?: Array<{
    purpose: string;
    index: number;
    settleAmount: bigint;
    constr?: number;
  }>;
  defaultRedeemerAmount?: bigint;
}): string {
  const bodyCore: Record<string, unknown> = {
    inputs: spec.inputs.map((r) => ({ txId: r.txHash, index: r.outputIndex })),
    outputs: spec.outputs.map((o) => {
      const out: Record<string, unknown> = {
        address: o.address,
        value: {
          coins: o.coin,
          ...(o.assets && o.assets.size > 0 ? { assets: o.assets } : {}),
        },
      };
      if (o.inlineDatumCbor) {
        out.datum = cst.PlutusData.fromCbor(cst.HexBlob(o.inlineDatumCbor)).toCore();
      }
      if (o.referenceScript !== undefined) {
        out.scriptReference = o.referenceScript;
      }
      return out;
    }),
    fee: spec.fee ?? 500_000n,
  };

  if (spec.collaterals && spec.collaterals.length > 0) {
    bodyCore.collaterals = spec.collaterals.map((r) => ({
      txId: r.txHash,
      index: r.outputIndex,
    }));
  }
  if (spec.certificates) bodyCore.certificates = spec.certificates;
  if (spec.withdrawals) bodyCore.withdrawals = spec.withdrawals;
  if (spec.mint) bodyCore.mint = spec.mint;
  if (spec.votingProcedures) bodyCore.votingProcedures = spec.votingProcedures;

  const witnessCore: Record<string, unknown> = { signatures: new Map() };
  const redeemers =
    spec.redeemers && spec.redeemers.length > 0
      ? spec.redeemers
      : spec.defaultRedeemerAmount !== undefined
        ? [{ purpose: "spend", index: 0, settleAmount: spec.defaultRedeemerAmount }]
        : [];
  if (redeemers.length > 0) {
    witnessCore.redeemers = redeemers.map((r) => ({
      purpose: r.purpose,
      index: BigInt(r.index),
      data: cst.PlutusData.fromCbor(
        cst.HexBlob(
          serializeData(
            mConStr(r.constr ?? (r.purpose === "spend" ? 9 : 8), [r.settleAmount]),
          ),
        ),
      ).toCore(),
      executionUnits: { memory: 1n, steps: 1n },
    }));
  }

  const tx = cst.Transaction.fromCore({
    body: bodyCore as never,
    witness: witnessCore as never,
    isValid: true,
  } as never);
  return tx.toCbor();
}

function makeResolver(utxos: ResolvedUtxo[]) {
  const byKey = new Map(
    utxos.map((u) => [`${u.input.txHash}#${u.input.outputIndex}`, u]),
  );
  return async (refs: OutRef[]) =>
    refs
      .map((r) => byKey.get(`${r.txHash}#${r.outputIndex}`))
      .filter((u): u is ResolvedUtxo => u !== undefined);
}

describe("verifySettlementTx (LV-11)", () => {
  const BUYOUT_FEE_BPS = 30;
  const ADA_TOTAL = 100_000_000n;
  const ADA_SETTLE = 80_000_000n;
  const { fee: ADA_FEE, sellerNet: ADA_SELLER_NET } = computeFeeSplit(
    ADA_SETTLE,
    true,
    BUYOUT_FEE_BPS,
  );
  const ADA_SAVINGS = ADA_TOTAL - ADA_SETTLE; // 20 ADA

  const adaStream = makeStreamUtxo({ isAda: true, total: ADA_TOTAL });
  const lockerFeeUtxo: ResolvedUtxo = {
    input: LOCKER_FEE_REF,
    output: {
      address: LOCKER_ADDR,
      amount: [{ unit: "lovelace", quantity: "10000000" }],
    },
  };
  const lockerCollatUtxo: ResolvedUtxo = {
    input: LOCKER_COLLAT_REF,
    output: {
      address: LOCKER_ADDR,
      amount: [{ unit: "lovelace", quantity: "5000000" }],
    },
  };
  const beneficiaryUtxo: ResolvedUtxo = {
    input: BENEFICIARY_UTXO_REF,
    output: {
      address: BENEFICIARY_ADDR,
      amount: [{ unit: "lovelace", quantity: "50000000" }],
    },
  };
  const beneficiaryCollatUtxo: ResolvedUtxo = {
    input: BENEFICIARY_COLLAT_REF,
    output: {
      address: BENEFICIARY_ADDR,
      amount: [{ unit: "lovelace", quantity: "5000000" }],
    },
  };
  const otherScriptUtxo: ResolvedUtxo = {
    input: OTHER_SCRIPT_REF,
    output: {
      address: OTHER_SCRIPT_ADDR,
      amount: [{ unit: "lovelace", quantity: "10000000" }],
    },
  };
  const earlyKeyUtxo: ResolvedUtxo = {
    input: EARLY_KEY_REF,
    output: {
      address: FEE_ADDR,
      amount: [{ unit: "lovelace", quantity: "2000000" }],
    },
  };

  const resolveAll = makeResolver([
    adaStream,
    lockerFeeUtxo,
    lockerCollatUtxo,
    beneficiaryUtxo,
    beneficiaryCollatUtxo,
    otherScriptUtxo,
    earlyKeyUtxo,
  ]);

  const honestAdaOutputs = (): TxOutputSpec[] => [
    {
      address: BENEFICIARY_ADDR,
      coin: ADA_SELLER_NET,
      inlineDatumCbor: OWN_REF_CBOR,
    },
    {
      address: FEE_ADDR,
      coin: ADA_FEE,
      inlineDatumCbor: OWN_REF_CBOR,
    },
    {
      address: LOCKER_ADDR,
      coin: ADA_SAVINGS + 9_500_000n,
      inlineDatumCbor: OWN_REF_CBOR,
    },
  ];

  it("accepts an honest ADA MutualEarlySettle transaction", async () => {
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs: honestAdaOutputs(),
      fee: 500_000n,
      defaultRedeemerAmount: ADA_SETTLE,
    });

    const verified = await verifySettlementTx({
      txCbor,
      streamUtxo: adaStream,
      settleAmount: ADA_SETTLE,
      feeCollectorAddress: FEE_ADDR,
      buyoutFeeBps: BUYOUT_FEE_BPS,
      cosignerRole: "beneficiary",
      lockerAddress: LOCKER_ADDR,
      networkId: 0,
      resolve: resolveAll,
    });

    expect(verified.sellerNet).toBe(ADA_SELLER_NET);
    expect(verified.fee).toBe(ADA_FEE);
    expect(verified.lockerSavings).toBe(ADA_SAVINGS);
    expect(verified.beneficiaryAddress).toBe(BENEFICIARY_ADDR);
    expect(verified.assetUnit).toBe("lovelace");
  });

  it("accepts an honest native-token (tUSDM) MutualEarlySettle transaction", async () => {
    const total = 10_000n;
    const settle = 8_000n;
    const { fee, sellerNet } = computeFeeSplit(settle, false, BUYOUT_FEE_BPS);
    const tokenStream = makeStreamUtxo({ isAda: false, total });

    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs: [
        {
          address: BENEFICIARY_ADDR,
          coin: 1_500_000n,
          assets: new Map([[TUSDM_UNIT, sellerNet]]),
          inlineDatumCbor: OWN_REF_CBOR,
        },
        {
          address: FEE_ADDR,
          coin: 1_500_000n,
          assets: new Map([[TUSDM_UNIT, fee]]),
          inlineDatumCbor: OWN_REF_CBOR,
        },
        {
          address: LOCKER_ADDR,
          coin: 8_500_000n,
          assets: new Map([[TUSDM_UNIT, total - settle]]),
          inlineDatumCbor: OWN_REF_CBOR,
        },
      ],
      defaultRedeemerAmount: settle,
    });

    const verified = await verifySettlementTx({
      txCbor,
      streamUtxo: tokenStream,
      settleAmount: settle,
      feeCollectorAddress: FEE_ADDR,
      buyoutFeeBps: BUYOUT_FEE_BPS,
      cosignerRole: "beneficiary",
      lockerAddress: LOCKER_ADDR,
      networkId: 0,
      resolve: makeResolver([tokenStream, lockerFeeUtxo, lockerCollatUtxo]),
    });

    expect(verified.sellerNet).toBe(sellerNet);
    expect(verified.fee).toBe(fee);
    expect(verified.lockerSavings).toBe(2_000n);
    expect(verified.assetUnit).toBe(TUSDM_UNIT);
  });

  it("Mutation 1: rejects draining a UTxO belonging to the co-signer (beneficiary)", async () => {
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF, BENEFICIARY_UTXO_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs: honestAdaOutputs(),
      defaultRedeemerAmount: ADA_SETTLE,
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/belonging to the co-signer/i);
  });

  it("Mutation 2: rejects pledging the co-signer's UTxO as collateral", async () => {
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [BENEFICIARY_COLLAT_REF],
      outputs: honestAdaOutputs(),
      defaultRedeemerAmount: ADA_SETTLE,
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/as collateral/i);
  });

  it("Mutation 3: rejects hidden stake certificate (deregistration/delegation)", async () => {
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs: honestAdaOutputs(),
      certificates: [
        {
          __typename: "StakeRegistrationCertificate",
          stakeCredential: { type: 0, hash: BENEFICIARY_STAKE },
        },
      ],
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/certificates/i);
  });

  it("Mutation 4: rejects unauthorized reward withdrawal", async () => {
    const rewardAddr = serializeRewardAddress(BENEFICIARY_STAKE, false, 0);
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs: honestAdaOutputs(),
      withdrawals: [{ stakeAddress: rewardAddr, quantity: 1_000_000n }],
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/withdrawal/i);
  });

  it("Mutation 5: rejects hidden token mint/burn", async () => {
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs: honestAdaOutputs(),
      mint: new Map([[TUSDM_UNIT, 1n]]),
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/mints or burns/i);
  });

  it("Mutation 6: rejects extra script input in the transaction", async () => {
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, OTHER_SCRIPT_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs: honestAdaOutputs(),
      defaultRedeemerAmount: ADA_SETTLE,
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/unexpected script input/i);
  });

  it("Mutation 7: rejects underpaying sellerNet by 1 lovelace", async () => {
    const outputs = honestAdaOutputs();
    outputs[0]!.coin = ADA_SELLER_NET - 1n;
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs,
      defaultRedeemerAmount: ADA_SETTLE,
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/underpays sellerNet/i);
  });

  it("Mutation 8: rejects underpaying protocol fee by 1 lovelace", async () => {
    const outputs = honestAdaOutputs();
    outputs[1]!.coin = ADA_FEE - 1n;
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs,
      defaultRedeemerAmount: ADA_SETTLE,
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/underpays fee/i);
  });

  it("Mutation 9: rejects diverting locker discount savings to an attacker address", async () => {
    const outputs = honestAdaOutputs();
    outputs[2]!.address = ATTACKER_ADDR;
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs,
      defaultRedeemerAmount: ADA_SETTLE,
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/locker savings/i);
  });

  it("Mutation 10: rejects unresolvable / forged input UTxO", async () => {
    const fakeRef: OutRef = { txHash: "ff".repeat(32), outputIndex: 9 };
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, fakeRef],
      collaterals: [LOCKER_COLLAT_REF],
      outputs: honestAdaOutputs(),
      defaultRedeemerAmount: ADA_SETTLE,
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(SettlementVerificationError);
  });


  it("accepts an honest transaction with locker co-signer and explicit lockerAddress", async () => {
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, BENEFICIARY_UTXO_REF],
      collaterals: [BENEFICIARY_COLLAT_REF],
      outputs: honestAdaOutputs(),
      fee: 500_000n,
      defaultRedeemerAmount: ADA_SETTLE,
      redeemers: [{ purpose: "spend", index: 0, settleAmount: ADA_SETTLE }],
    });

    const verified = await verifySettlementTx({
      txCbor,
      streamUtxo: adaStream,
      settleAmount: ADA_SETTLE,
      feeCollectorAddress: FEE_ADDR,
      buyoutFeeBps: BUYOUT_FEE_BPS,
      cosignerRole: "locker",
      lockerAddress: LOCKER_ADDR,
      networkId: 0,
      resolve: resolveAll,
    });
    expect(verified.lockerSavings).toBe(ADA_SAVINGS);
  });

  it("accepts an honest native-token transaction with locker co-signer", async () => {
    const total = 10_000n;
    const settle = 8_000n;
    const { fee, sellerNet } = computeFeeSplit(settle, false, BUYOUT_FEE_BPS);
    const tokenStream = makeStreamUtxo({ isAda: false, total });
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, BENEFICIARY_UTXO_REF],
      collaterals: [BENEFICIARY_COLLAT_REF],
      outputs: [
        {
          address: BENEFICIARY_ADDR,
          coin: 1_500_000n,
          assets: new Map([[TUSDM_UNIT, sellerNet]]),
          inlineDatumCbor: OWN_REF_CBOR,
        },
        {
          address: FEE_ADDR,
          coin: 1_500_000n,
          assets: new Map([[TUSDM_UNIT, fee]]),
          inlineDatumCbor: OWN_REF_CBOR,
        },
        {
          address: LOCKER_ADDR,
          coin: 8_500_000n,
          assets: new Map([[TUSDM_UNIT, total - settle]]),
          inlineDatumCbor: OWN_REF_CBOR,
        },
      ],
      defaultRedeemerAmount: settle,
    });

    const verified = await verifySettlementTx({
      txCbor,
      streamUtxo: tokenStream,
      settleAmount: settle,
      feeCollectorAddress: FEE_ADDR,
      buyoutFeeBps: BUYOUT_FEE_BPS,
      cosignerRole: "locker",
      lockerAddress: LOCKER_ADDR,
      networkId: 0,
      resolve: makeResolver([tokenStream, beneficiaryUtxo, beneficiaryCollatUtxo]),
    });
    expect(verified.lockerSavings).toBe(total - settle);
  });

  it("Mutation 11: rejects savings paid to locker payment key with attacker stake when locker co-signs", async () => {
    const attackerStakeLockerAddr = serializeAddressObj(
      pubKeyAddress(LOCKER_PKH, ATTACKER_PKH),
      0,
    );
    const outputs = honestAdaOutputs();
    outputs[2]!.address = attackerStakeLockerAddr;
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, BENEFICIARY_UTXO_REF],
      collaterals: [BENEFICIARY_COLLAT_REF],
      outputs,
      defaultRedeemerAmount: ADA_SETTLE,
      redeemers: [{ purpose: "spend", index: 0, settleAmount: ADA_SETTLE }],
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "locker",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/lockerAddress/i);
  });

  it("Mutation 12: rejects a non-Constr-9 redeemer", async () => {
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs: honestAdaOutputs(),
      defaultRedeemerAmount: ADA_SETTLE,
      redeemers: [{ purpose: "spend", index: 0, settleAmount: ADA_SETTLE }],
    });
    // Force a different constructor in the witness CBOR.
    const tx = cst.Transaction.fromCbor(cst.TxCBOR(txCbor));
    const ws = tx.witnessSet();
    const rs = ws.redeemers()!.toCore() as Array<Record<string, any>>;
    rs[0]!.data = cst.PlutusData.fromCbor(
      cst.HexBlob(serializeData(mConStr(8, [ADA_SETTLE]))),
    ).toCore();
    ws.setRedeemers(cst.Redeemers.fromCore(rs as never));
    tx.setWitnessSet(ws);

    await expect(
      verifySettlementTx({
        txCbor: tx.toCbor(),
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/redeemer/i);
  });

  it("Mutation 13: rejects a Constr-9 redeemer with a different settleAmount", async () => {
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs: honestAdaOutputs(),
      defaultRedeemerAmount: ADA_SETTLE,
      redeemers: [{ purpose: "spend", index: 0, settleAmount: ADA_SETTLE - 1n }],
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/redeemer/i);
  });

  it("VF-11: rejects a lockerAddress that does not belong to the stream locker", async () => {
    const outputs = honestAdaOutputs();
    outputs[2]!.address = ATTACKER_ADDR;
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs,
      defaultRedeemerAmount: ADA_SETTLE,
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: ATTACKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/lockerAddress does not belong/i);
  });

  it("VF-11: accepts a lockerAddress with the locker key and a different stake key when savings go there", async () => {
    const altStakeAddr = serializeAddressObj(
      pubKeyAddress(LOCKER_PKH, ATTACKER_PKH),
      0,
    );
    const outputs = honestAdaOutputs();
    outputs[2]!.address = altStakeAddr;
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs,
      defaultRedeemerAmount: ADA_SETTLE,
    });

    const verified = await verifySettlementTx({
      txCbor,
      streamUtxo: adaStream,
      settleAmount: ADA_SETTLE,
      feeCollectorAddress: FEE_ADDR,
      buyoutFeeBps: BUYOUT_FEE_BPS,
      cosignerRole: "beneficiary",
      lockerAddress: altStakeAddr,
      networkId: 0,
      resolve: resolveAll,
    });
    expect(verified.lockerSavings).toBe(ADA_SAVINGS);
  });

  it("VF-11: rejects a malformed lockerAddress", async () => {
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs: honestAdaOutputs(),
      defaultRedeemerAmount: ADA_SETTLE,
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: "not-a-bech32-address",
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/lockerAddress/i);
  });

  it("VF-12: rejects a withdrawal Constr-9 redeemer masquerading as the stream redeemer", async () => {
    const rewardAddr = serializeRewardAddress(OTHER_SCRIPT_HASH, true, 0);
    // Sorted inputs are [EARLY_KEY_REF, STREAM_REF, LOCKER_FEE_REF], so the
    // stream spend redeemer index is 1. The withdrawal redeemer at index 1
    // carries Constr 9 with the correct amount; only the purpose filter can
    // tell it apart from the stream spend redeemer (index 0 has Constr 8).
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF, EARLY_KEY_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs: honestAdaOutputs(),
      withdrawals: [{ stakeAddress: rewardAddr, quantity: 0n }],
      redeemers: [
        { purpose: "withdrawal", index: 1, settleAmount: ADA_SETTLE, constr: 9 },
        { purpose: "spend", index: 0, settleAmount: ADA_SETTLE, constr: 8 },
      ],
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        allowAuthorizedScriptWithdrawals: [OTHER_SCRIPT_HASH],
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/redeemer/i);
  });

  it("VF-12: accepts an honest tx whose inputs are not in lexicographic order", async () => {
    const txCbor = buildRawTxCbor({
      inputs: [LOCKER_FEE_REF, STREAM_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs: honestAdaOutputs(),
      defaultRedeemerAmount: ADA_SETTLE,
    });

    const verified = await verifySettlementTx({
      txCbor,
      streamUtxo: adaStream,
      settleAmount: ADA_SETTLE,
      feeCollectorAddress: FEE_ADDR,
      buyoutFeeBps: BUYOUT_FEE_BPS,
      cosignerRole: "beneficiary",
      lockerAddress: LOCKER_ADDR,
      networkId: 0,
      resolve: resolveAll,
    });
    expect(verified.lockerSavings).toBe(ADA_SAVINGS);
  });

  it("Mutation 14: rejects a continuation output back to the stream script", async () => {
    const outputs = honestAdaOutputs();
    outputs.push({ address: STREAM_ADDR, coin: 2_000_000n });
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs,
      defaultRedeemerAmount: ADA_SETTLE,
      redeemers: [{ purpose: "spend", index: 0, settleAmount: ADA_SETTLE }],
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/stream script/i);
  });

  it("VF-29: rejects locker savings without the stream OutputReference datum", async () => {
    const outputs = honestAdaOutputs();
    delete outputs[2]!.inlineDatumCbor;
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs,
      defaultRedeemerAmount: ADA_SETTLE,
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/locker savings/i);
  });

  it("VF-29: rejects locker savings tagged with another OutputReference", async () => {
    const outputs = honestAdaOutputs();
    outputs[2]!.inlineDatumCbor = OTHER_OWN_REF_CBOR;
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs,
      defaultRedeemerAmount: ADA_SETTLE,
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/locker savings/i);
  });

  it("VF-29: rejects locker savings carrying a reference script", async () => {
    const outputs = honestAdaOutputs();
    outputs[2]!.referenceScript = plutusV3ReferenceScript();
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs,
      defaultRedeemerAmount: ADA_SETTLE,
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: FEE_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/locker savings/i);
  });

  it("VF-29: accepts locker savings split across two tagged outputs", async () => {
    const outputs = honestAdaOutputs();
    outputs[2]!.coin = ADA_SAVINGS / 2n + 9_500_000n;
    outputs.push({ address: LOCKER_ADDR, coin: ADA_SAVINGS / 2n, inlineDatumCbor: OWN_REF_CBOR });
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs,
      defaultRedeemerAmount: ADA_SETTLE,
    });

    const verified = await verifySettlementTx({
      txCbor,
      streamUtxo: adaStream,
      settleAmount: ADA_SETTLE,
      feeCollectorAddress: FEE_ADDR,
      buyoutFeeBps: BUYOUT_FEE_BPS,
      cosignerRole: "beneficiary",
      lockerAddress: LOCKER_ADDR,
      networkId: 0,
      resolve: resolveAll,
    });
    expect(verified.lockerSavings).toBe(ADA_SAVINGS);
  });

  it("VF-29: rejects locker-as-fee-collector when only the fee output exists", async () => {
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs: [
        {
          address: BENEFICIARY_ADDR,
          coin: ADA_SELLER_NET,
          inlineDatumCbor: OWN_REF_CBOR,
        },
        { address: LOCKER_ADDR, coin: ADA_FEE, inlineDatumCbor: OWN_REF_CBOR },
      ],
      defaultRedeemerAmount: ADA_SETTLE,
    });

    await expect(
      verifySettlementTx({
        txCbor,
        streamUtxo: adaStream,
        settleAmount: ADA_SETTLE,
        feeCollectorAddress: LOCKER_ADDR,
        buyoutFeeBps: BUYOUT_FEE_BPS,
        cosignerRole: "beneficiary",
        lockerAddress: LOCKER_ADDR,
        networkId: 0,
        resolve: resolveAll,
      }),
    ).rejects.toThrow(/locker savings/i);
  });

  it("VF-29: accepts locker-as-fee-collector with fee plus tagged savings", async () => {
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs: [
        {
          address: BENEFICIARY_ADDR,
          coin: ADA_SELLER_NET,
          inlineDatumCbor: OWN_REF_CBOR,
        },
        { address: LOCKER_ADDR, coin: ADA_FEE, inlineDatumCbor: OWN_REF_CBOR },
        {
          address: LOCKER_ADDR,
          coin: ADA_SAVINGS,
          inlineDatumCbor: OWN_REF_CBOR,
        },
      ],
      defaultRedeemerAmount: ADA_SETTLE,
    });

    const verified = await verifySettlementTx({
      txCbor,
      streamUtxo: adaStream,
      settleAmount: ADA_SETTLE,
      feeCollectorAddress: LOCKER_ADDR,
      buyoutFeeBps: BUYOUT_FEE_BPS,
      cosignerRole: "beneficiary",
      lockerAddress: LOCKER_ADDR,
      networkId: 0,
      resolve: resolveAll,
    });
    expect(verified.lockerSavings).toBe(ADA_SAVINGS);
  });

  it("VF-29: accepts zero savings with no locker output", async () => {
    const { fee, sellerNet } = computeFeeSplit(ADA_TOTAL, true, BUYOUT_FEE_BPS);
    const txCbor = buildRawTxCbor({
      inputs: [STREAM_REF, LOCKER_FEE_REF],
      collaterals: [LOCKER_COLLAT_REF],
      outputs: [
        {
          address: BENEFICIARY_ADDR,
          coin: sellerNet,
          inlineDatumCbor: OWN_REF_CBOR,
        },
        { address: FEE_ADDR, coin: fee, inlineDatumCbor: OWN_REF_CBOR },
      ],
      defaultRedeemerAmount: ADA_TOTAL,
    });

    const verified = await verifySettlementTx({
      txCbor,
      streamUtxo: adaStream,
      settleAmount: ADA_TOTAL,
      feeCollectorAddress: FEE_ADDR,
      buyoutFeeBps: BUYOUT_FEE_BPS,
      cosignerRole: "beneficiary",
      lockerAddress: LOCKER_ADDR,
      networkId: 0,
      resolve: resolveAll,
    });
    expect(verified.lockerSavings).toBe(0n);
  });
});
